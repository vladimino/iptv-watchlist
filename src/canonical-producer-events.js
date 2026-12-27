// AIR-594 / ADR 0208 (Accepted, option B). Canonical Producer outcome reports in the user Events Log (`type: canonical_producer`, «Обогащение каталога»).
// Its only import is the fence's proof-gated code (AIR-698); the Worker bundle scopes this file as `CanonicalProducerEvents` in front of the chain, the store and the Workflow, which take from it
//   - the outcome INSERT statements that the terminal batches append LAST, after the run and chain updates and their compare-and-swap assertions, each followed by an
//     asserted `changes()=1` (a missing or conflicting row fails the whole batch, never commits the transition without its outcome);
//   - the schema probe: only a PROVEN absent schema (version below 38 and no table) means "write no outcome"; an unreadable or inconsistent schema is a storage fault;
//   - the fenced `held` row, the bounded fair drain to R2 `events/items/` (create-only, from the frozen row) and the read-only Monitor delivery fact.
// One row per outcome, kept indefinitely (no delete anywhere; the migration refuses it). Outcomes:
//   passed      a completed pass P:g (chain `complete`, the same batch as the run's `passed` claim)          id ...-g<g>-passed
//   stopped     a recorded stop of owner epoch e                                                               id ...-e<e>-stopped
//   superseded  an in-flight chain (pending, active, released) the hourly reconcile superseded               id ...-e<e>-superseded
//   held        an eligible stop whose automatic recovery the reconcile held at a fenced current revision      id ...-e<e>-held
import {PROOF_GATED_CODE,IDENTITY_RESTART_CAP} from './canonical-producer-fence.js';
import {lineageProvenanceSql} from './canonical-receipt-measure.js';
import {publishEvent} from './event-record-store.js';
import {readEventAuthority,eventRoute,withLegacyEventWrite} from './event-authority.js';
export const PRODUCER_EVENT_TYPE='canonical_producer';
export const OUTCOME_TABLE='canonical_producer_outcome';
export const OUTCOME_SCHEMA_VERSION=38;
export const OUTCOME_DRAIN_MAX=8;
export const OUTCOME_RETRY_MS=3600000;
export const OUTCOME_PUT_TRIES=2;
export const PRODUCER_EVENT_OUTCOMES=Object.freeze(['passed','stopped','superseded','held']);
// The recovery classes `recoverChain` restarts by itself.
export const PRODUCER_AUTOMATIC_RECOVERY=Object.freeze(['transient','receipt','authority']);
// AIR-698 (ADR 0226): the one fail_closed code that is automatically restartable, and only after a proof (see recoverIdentityChain).
export const IN_FLIGHT_STATES=Object.freeze(['pending','active','released']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE=/^[a-z][a-z_0-9]{0,79}$/;
const isTime=value=>typeof value==='string'&&value.length>=20&&value.length<=40&&Number.isFinite(Date.parse(value));
const count=value=>{const n=Number(value);return value!==null&&value!==undefined&&value!==''&&Number.isInteger(n)&&n>=0?n:null;};
const iso=ms=>new Date(ms).toISOString();
function fnv(text){
 let h=2166136261>>>0;
 for(let i=0;i<text.length;i++)h=Math.imul(h^text.charCodeAt(i),16777619)>>>0;
 return h.toString(16).padStart(8,'0');
}
function outcomeError(code){const error=new Error(code);error.code=code;return error;}

// ---- identity -----------------------------------------------------------------------------------------------------------------
// The programme run part of an id: a canonical UUID without its dashes (lossless), anything else a bounded slug plus a hash of the exact value.
export function programmeToken(programmeRunId){
 const raw=String(programmeRunId||'');
 const lower=raw.toLowerCase();
 if(UUID.test(lower))return lower.replace(/-/g,'');
 return (lower.replace(/[^a-z0-9]/g,'').slice(0,24)||'p')+'-'+fnv(raw);
}
// `n` is the input generation for `passed` and the owner epoch otherwise.
export function outcomeId(programmeRunId,outcome,n){
 if((!PRODUCER_EVENT_OUTCOMES.includes(outcome)&&outcome!=='repaired')||!Number.isInteger(n)||n<0)return null;
 return 'canonical_producer-'+programmeToken(programmeRunId)+(outcome==='passed'?'-g'+n+'-passed':'-e'+n+'-'+outcome);
}
export function producerEventKey(event){if(Number(event?.pub)===2&&event?.id)return 'events/pub/'+event.id+'.json';return 'events/items/'+String(9999999999999-Date.parse(event.at)).padStart(13,'0')+'-'+event.id+'.json';}

// Eligibility for an automatic restart AT THE STOP (ADR 0208 decision 3): the class `recoverChain` restarts, within its attempt cap and its streak window as they
// stand at the stop. It is a property of the stop, never a promise: when the reconcile later holds it, a separate `held` outcome says so.
export function stopRecovery({recoveryClass,stoppedBy=null,attempts=0,streakStartedAt=null,at,epoch=null,caps={},ledger='old',identityRestarts=null}={}){
 if(typeof recoveryClass!=='string'||!recoveryClass)return null;
 const gated=recoveryClass==='fail_closed'&&stoppedBy===PROOF_GATED_CODE;
 if(!gated&&!PRODUCER_AUTOMATIC_RECOVERY.includes(recoveryClass))return 'owner';
 // Every restart opens the next epoch; a stop in the last epoch the cap allows can never be restarted (`restart` answers producer_chain_epoch_cap).
 // ADR 0238 decisions 4 and 10 (stage 3, proven new schema): the epoch is a fencing identity and a transient or receipt stop is eligible whatever its attempts, window or epoch (the due function paces it); the proof-gated and
 // owner classes keep their own rules below. Old and invalid schemas keep today's cap.
 // Authority stops keep their hourly gate (no fast retry) but are no longer bounded by the epoch either: the actual restart (`epochAdmitted`) admits them past 64 on a proven new schema, so the stop outcome must say the same.
 const unbounded=ledger==='new'&&(recoveryClass==='transient'||recoveryClass==='receipt'||recoveryClass==='authority');
 if(unbounded)return 'eligible';
 if(ledger==='new'&&gated){/* the ledger alone bounds the proof-gated restart: no epoch cap here */}
 else if(Number.isInteger(caps.epochCap)&&Number.isInteger(epoch)&&epoch+1>caps.epochCap)return 'owner';
 if(recoveryClass==='authority')return 'eligible';
 // The proof-gated stop is bounded by the epoch and attempt caps only: its restart needs fresh evidence, so the elapsed-time streak window does not apply.
 // ADR 0238 decision 7 (stage 3): under the proven new schema the identity ledger is the only bound of the proof-gated stop (a missing or malformed count is not eligible); an invalid schema never is.
 if(gated&&ledger==='invalid')return 'owner';
 if(gated&&ledger==='new'&&!(Number.isInteger(identityRestarts)&&identityRestarts>=0&&identityRestarts<IDENTITY_RESTART_CAP))return 'owner';
 if(gated)return ledger==='new'?'eligible':(Number.isInteger(caps.attempts)&&(count(attempts)??0)>=caps.attempts?'owner':'eligible');
 if(Number.isInteger(caps.attempts)&&(count(attempts)??0)>=caps.attempts)return 'owner';
 const streak=isTime(streakStartedAt)?streakStartedAt:at;
 if(Number.isFinite(caps.windowMs)&&isTime(streak)&&isTime(at)&&Date.parse(at)-Date.parse(streak)>=caps.windowMs)return 'owner';
 return 'eligible';
}

// ---- the outcome INSERT (appended LAST to a terminal batch, then `changes()=1`) ---------------------------------------------------
const COLUMNS='id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,pass_no,unit_count,n_applied,n_noop,n_kept,n_failed,open_at_completion,run_created_at,stopped_by,recovery_class,recovery,prior_state,handoff_count,takeover_count,relaunch_count,reopen_count,rebase_count,recovery_attempts,state,attempts,next_attempt_at,created_at';
// The run of the chain's own (P, g), chosen as `epgRunForGeneration` chooses it (passed, passing, stopped, superseded; then the higher revision; then the run key).
// A LEFT JOIN: a stop before any run row keeps a row with NULL counters, never zeros.
const RUN_OF_CHAIN="LEFT JOIN canonical_producer_run r ON r.rowid=(SELECT x.rowid FROM canonical_producer_run x WHERE x.origin='epg' AND x.source_generation=c.programme_run_id||':'||c.input_generation ORDER BY CASE x.pass_state WHEN 'passed' THEN 3 WHEN 'passing' THEN 2 WHEN 'stopped' THEN 1 ELSE 0 END DESC,x.revision DESC,x.run_key ASC LIMIT 1)";
// `at` of a pass is the run's own completion (`completed_at` of the passed run, written by commitPassComplete); every other outcome is the batch time. The batch time
// is also the enqueue time (`created_at`) and the first delivery time (`next_attempt_at`) of every row.
const SELECT_PART="SELECT ?,c.programme_run_id,c.input_generation,?,c.owner_epoch,CASE WHEN ?='passed' THEN r.completed_at ELSE ? END,CASE WHEN r.run_key IS NULL THEN 0 ELSE 1 END,r.pass_no,r.unit_count,r.n_applied,r.n_noop,r.n_kept,r.n_failed,"
 +"CASE WHEN ?='passed' THEN r.open_at_completion ELSE NULL END,r.created_at,"
 +"CASE WHEN ? IN ('stopped','held') THEN c.stopped_by ELSE NULL END,CASE WHEN ? IN ('stopped','held') THEN c.recovery_class ELSE NULL END,?,?,"
 +"c.handoff_count,c.takeover_count,c.relaunch_count,c.reopen_count,c.rebase_count,c.recovery_attempts,'pending',0,?,? FROM canonical_producer_chain c "+RUN_OF_CHAIN;
// `where` names the chain row the outcome is read from, AFTER the batch's own update of it: its state (and, for supersede and held, its exact revision).
// `extra` is an optional SQL condition and its parameters (the held guard).
// A `passed` row also REQUIRES the passed run of that (P, g) (pass state `passed`, its applied claim equal to its source generation, a completion time): without
// it the insert selects no row and the batch's `changes()=1` fails it. The LEFT JOIN with NULL counters is for stops, never a proof of a pass.
const PASSED_RUN="r.pass_state='passed' AND r.applied_generation=r.source_generation AND r.completed_at IS NOT NULL";
export function outcomeInsert({id,outcome,at,recovery=null,priorState=null,programmeRunId,epoch,state,revision=null,extra=null,pubMode=null,provenanceLineage=null}){
 if(!id||!PRODUCER_EVENT_OUTCOMES.includes(outcome)||!isTime(at))throw outcomeError('film_person_invalid');
 const where=' WHERE c.programme_run_id=? AND c.owner_epoch=? AND c.owner_state=?'+(revision===null?'':' AND c.revision=?')+(outcome==='passed'?' AND '+PASSED_RUN:'')+(extra?' AND '+extra.sql:'');
 // ADR 0244 decision 20 (AIR-727 review P1.1): with `provenanceLineage` the INSERT also stores the lineage's cumulative measured freeze, computed by
 // SQL inside THIS batch over the receipts committed before it (never by caller timestamp) — see lineageProvenanceSql. Without it the statement is
 // byte-for-byte the pre-D3 insert, and the row's payload stays NULL (unknown coverage, never a guess).
 const provenance=provenanceLineage?lineageProvenanceSql(provenanceLineage):null;
 const columns=COLUMNS+(provenance?',provenance_json':'')+(pubMode===2?',pub_mode':'');
 let select=SELECT_PART;
 if(provenance)select=select.replace(',?,? FROM canonical_producer_chain',',?,?, '+provenance.expr+' FROM canonical_producer_chain');
 if(pubMode===2)select=select.replace(' FROM canonical_producer_chain',' ,2 FROM canonical_producer_chain');
 return ['INSERT INTO canonical_producer_outcome ('+columns+') '+select+where,
  [id,outcome,outcome,at,outcome,outcome,outcome,recovery,priorState,at,at,...(provenance?provenance.binds:[]),programmeRunId,epoch,state,...(revision===null?[]:[revision]),...(extra?extra.params:[])]];
}

// ---- the schema probe ---------------------------------------------------------------------------------------------------------
// ONE statement. The schema contract version must be a real integer (a missing contract row, a NULL or a non-integer is never read as an old version).
// `absent`: version below 38 and no object of the outbox at all, proven. `active`: version 38 or later and the whole outbox as 0038 creates it: the STRICT table with
// every column, the pending index and the six triggers (marker fences, birth shape, no delete, immutable payload, one-way delivery). Anything else throws
// `producer_outcome_schema_invalid` (inconsistent or malformed); a failed read throws `producer_outcome_schema_unreadable`. Neither is ever read as "absent".
export const OUTCOME_TRIGGERS=Object.freeze(['canonical_producer_outcome_insert_open','canonical_producer_outcome_update_open','canonical_producer_outcome_insert_shape',
 'canonical_producer_outcome_no_delete','canonical_producer_outcome_immutable','canonical_producer_outcome_delivery']);
export const OUTCOME_COLUMNS=Object.freeze([...'id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,pass_no,unit_count,n_applied,n_noop,n_kept,n_failed,open_at_completion,run_created_at,stopped_by,recovery_class,recovery,prior_state,handoff_count,takeover_count,relaunch_count,reopen_count,rebase_count,recovery_attempts,state,attempts,next_attempt_at,delivered_at,created_at'.split(',')]);
const PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +" (SELECT COUNT(*) FROM pragma_table_info('canonical_producer_outcome') WHERE name='provenance_json') AS payload,"
 +" (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='canonical_producer_outcome_lineage' AND tbl_name='canonical_producer_outcome') AS lineage_index,"
 +" (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='canonical_producer_outcome_provenance_immutable') AS provenance_triggers,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'canonical_producer_outcome%') AS objects,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='canonical_producer_outcome') AS table_sql,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='canonical_producer_outcome_pending' AND tbl_name='canonical_producer_outcome') AS indexes,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='canonical_producer_outcome' AND name IN ("+OUTCOME_TRIGGERS.map(name=>"'"+name+"'").join(',')+")) AS triggers";
export function outcomeSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(row.version_type!=='integer'||!Number.isInteger(Number(row.version))||row.version===null)return 'invalid';
 const version=Number(row.version),objects=Number(row.objects);
 if(!Number.isInteger(objects))return 'invalid';
 if(version<OUTCOME_SCHEMA_VERSION)return objects===0?'absent':'invalid';
 const sql=typeof row.table_sql==='string'?row.table_sql:'';
 const whole=/\)\s*STRICT\s*$/i.test(sql)&&OUTCOME_COLUMNS.every(column=>new RegExp('(^|[\\s,(])'+column+'\\s+(TEXT|INTEGER)\\b').test(sql));
 // ADR 0244 decision 20 (AIR-727 review P1.1): the staged payload variant adds exactly three objects — the nullable
 // `provenance_json` column, its lineage index and its immutability trigger (objects 8 → 11, triggers 6 → 7). A partial
 // payload shape (column without its index/trigger, or objects from nowhere else) is `invalid`, never silently `active`.
 const payload=Number(row.payload)===1,lineageIndex=Number(row.lineage_index)===1,provenanceTrigger=Number(row.provenance_triggers)===1;
 const legacyShape=!payload&&objects===1+1+OUTCOME_TRIGGERS.length&&Number(row.triggers)===OUTCOME_TRIGGERS.length&&!lineageIndex&&!provenanceTrigger;
 const payloadShape=payload&&lineageIndex&&provenanceTrigger&&objects===1+2+OUTCOME_TRIGGERS.length+1&&Number(row.triggers)===OUTCOME_TRIGGERS.length;
 return whole&&Number(row.indexes)===1&&(legacyShape||payloadShape)?'active':'invalid';
}
// Whether a PROVEN active outcome schema also carries the staged measured-freeze payload (AIR-727). Only meaningful
// alongside an `active` verdict from the same probe row; on any other row it is false, never a guess.
export function outcomePayloadPresent(row){return Number(row?.payload)===1;}
export async function readOutcomeSchemaDetail(env){
 let row;
 try{row=await env.DB.prepare(PROBE_SQL).first();}catch{throw outcomeError('producer_outcome_schema_unreadable');}
 const verdict=outcomeSchemaVerdict(row);
 if(verdict==='invalid')throw outcomeError('producer_outcome_schema_invalid');
 return {verdict,payload:verdict==='active'&&outcomePayloadPresent(row)};
}
export async function readOutcomeSchema(env){
 let row;
 try{row=await env.DB.prepare(PROBE_SQL).first();}catch{throw outcomeError('producer_outcome_schema_unreadable');}
 const verdict=outcomeSchemaVerdict(row);
 if(verdict==='invalid')throw outcomeError('producer_outcome_schema_invalid');
 return verdict;
}

// ---- the event of one row (frozen: built only from the immutable columns) ------------------------------------------------------
// `resumed` (the drain's answer: this pass ends a recorded stop) adds the optional `resumed:true`; absent otherwise, never `false`.
export function outcomeEvent(row,{resumed=false}={}){
 if(!row||typeof row!=='object'||typeof row.id!=='string'||!isTime(row.at))return null;
 if(!PRODUCER_EVENT_OUTCOMES.includes(row.outcome)&&row.outcome!=='repaired'){
  return {id:row.id,type:PRODUCER_EVENT_TYPE,at:iso(Date.parse(row.at)),outcome:'unknown',hold:'unknown_outcome',rawOutcome:String(row.outcome??'').slice(0,40)};
 }
 const recorded=Number(row.run_recorded)===1;
 const applied=recorded?count(row.n_applied):null,noop=recorded?count(row.n_noop):null,kept=recorded?count(row.n_kept):null,failed=recorded?count(row.n_failed):null;
 const parts=[applied,noop,kept,failed];
 const processed=parts.every(value=>value!==null)?parts.reduce((a,b)=>a+b,0):null;
 const unitCount=recorded?count(row.unit_count):null,passNo=recorded?count(row.pass_no):null;
 // All units have a durable outcome only when the pass claimed its generation; otherwise the remainder is known only in pass 1, whose counters advance with the
 // cursor exactly (a replayed pass restarts the cursor and keeps the counters).
 let remaining=null;
 if(row.outcome==='passed'&&recorded)remaining=0;
 else if(recorded&&passNo===1&&unitCount!==null&&processed!==null&&processed<=unitCount)remaining=unitCount-processed;
 const startedAt=recorded&&isTime(row.run_created_at)?iso(Date.parse(row.run_created_at)):null;
 const at=iso(Date.parse(row.at));
 const durationMs=startedAt&&Date.parse(at)>=Date.parse(startedAt)?Date.parse(at)-Date.parse(startedAt):null;
 const stopCode=CODE.test(String(row.stopped_by||''))?row.stopped_by:null;
 return {
  id:row.id,type:PRODUCER_EVENT_TYPE,at,outcome:row.outcome,
  programme:programmeToken(row.programme_run_id).slice(0,8),inputGeneration:count(row.input_generation),
  runRecorded:recorded,passNo,unitCount,processed,applied,noop,kept,failed,remaining,openResults:row.outcome==='passed'&&recorded?count(row.open_at_completion):null,startedAt,durationMs,
  reason:row.outcome==='superseded'?'newer_publication':stopCode,
  recoveryClass:CODE.test(String(row.recovery_class||''))?row.recovery_class:null,
  recovery:['eligible','owner','none'].includes(row.recovery)?row.recovery:null,
  ...(row.outcome==='superseded'&&IN_FLIGHT_STATES.includes(row.prior_state)?{priorState:row.prior_state}:{}),
  chain:{epoch:count(row.owner_epoch),handoffs:count(row.handoff_count),takeovers:count(row.takeover_count),relaunches:count(row.relaunch_count),
   reopens:count(row.reopen_count),rebases:count(row.rebase_count),recoveryAttempts:count(row.recovery_attempts)},
  ...(row.outcome==='repaired'?{recoveredSources:count(row.n_recovered_sources),recoveredFilms:count(row.n_recovered_films),remainingSources:count(row.n_remaining_sources),remainingChildBlocked:count(row.n_remaining_child_blocked),coverageOpen:count(row.n_coverage_open)}:{}),
  ...(row.outcome==='passed'&&resumed===true?{resumed:true}:{}),
  ...(Number(row.pub_mode)===2?{pub:2}:{}),
 };
}

// ---- delivery (the hourly reconcile only) --------------------------------------------------------------------------------------
// AIR-801: the transport ack columns (`state`, `attempts`, `next_attempt_at`, `delivered_at`) stay. They are the indexed pending
// marker and the one-hour backoff of this drain, not a duplicate of `event_record`. Absence of an Event row is never owed
// (ADR 0240 decision 2: no history anti-join). Outcome facts and terminal dispositions stay on this table. No cadence change.
// At most OUTCOME_DRAIN_MAX due pending rows a tick, oldest retry first (indexed). Each is put create-only under the key of its frozen id and `at` (a put that finds
// the key counts as delivered), then marked `delivered` by a compare-and-swap on `attempts`. A failed put moves the row one hour back (attempts + 1), so a row that
// keeps failing cannot starve the others. A pending row is never evicted; no row is ever deleted. R2 never blocks the Producer: nothing here is on a Producer path.
// `guard` (AIR-785) is the fresh authority precheck of the legacy route. It runs immediately before EVERY effect attempt (each R2 put try, the `pub:2` payload commit and its index write), outside the
// retry `catch`, so a refusal is never swallowed as a failed delivery and a switch that lands between two tries stops the second one: it propagates as `{guardRefusal}` to the drain, which leaves the row untouched.
// It is not atomic with R2 (the quiescence proof of the switch is); the awaited reads inside `commitPublishedPayload` (legacy publication) are not guarded and stay covered by that proof.
const refused=error=>Object.assign(new Error('event_authority_guard'),{guardRefusal:error});
// The legacy effect runs inside the in-flight bracket (`withLegacyEventWrite`: precheck, atomic registration, effect, release after a KNOWN settlement). A refusal raised BEFORE the effect started is the guard refusal below;
// an error of the effect itself is the caller's failed delivery (and leaves its registration unresolved, by design).
async function bracketed(run,effect){let started=false;try{return await run(async()=>{started=true;return effect();});}catch(error){if(!started)throw refused(error);throw error;}}
async function putEvent(env,event,run=effect=>effect()){
 if(Number(event?.pub)===2){if(typeof commitPublishedPayload!=='function')return false;try{await bracketed(run,()=>commitPublishedPayload(env,event));return true;}catch(error){if(error?.guardRefusal)throw error;return false;}}
 for(let attempt=0;attempt<OUTCOME_PUT_TRIES;attempt++){
  try{
   await bracketed(run,()=>env.BUCKET.put(producerEventKey(event),JSON.stringify(event),{httpMetadata:{contentType:'application/json'},onlyIf:{etagDoesNotMatch:'*'}}));
  }catch(error){if(error?.guardRefusal)throw error;continue;}
  if(Number(event?.pub)===2&&typeof indexPublishedEvent==='function'){try{await bracketed(run,()=>indexPublishedEvent(env,event));}catch(error){if(error?.guardRefusal)throw error;continue;}}
  return true;
 }
 return false;
}
// AIR-785 / ADR 0240 decision 5 (class (b)): the D1 form of the delivery. Used ONLY when the Events authority proves `d1`; on `r2` (or no marker) the legacy R2 put above is unchanged. The Event is the same frozen
// `outcomeEvent` of the immutable columns; `pub` is the retired legacy transport marker and is not part of it. The Event insert and the marker flip are ONE D1 batch (the publisher's witness): the flip is the exact
// compare-and-swap of the legacy path (`state='pending'` at the `attempts` the row was read with) and must change exactly one row, or change none only while the marker already reads `delivered` (a replay by another
// tick or after a lost reply). A zero-row flip over a still pending, moved or missing marker aborts the whole batch, Event included: visibility and `delivered_at` can never disagree, and a wrong witness is never success.
export const producerEventInput=event=>{
 const {id,type,at,pub,...details}=event;
 void pub;
 return {id,type,occurredAt:at,details,refs:[],sources:[]};
};
const OUTCOME_DELIVERED="SELECT state='delivered' FROM canonical_producer_outcome WHERE id=?";
// Everything is inside ONE `try` per row (prepare and bind included), so a refusal of any kind is that row's failure and backoff, never the end of the drain. Whether a row is delivered is decided ONLY by the
// shared publisher's own verification: an ambiguous result (a lost reply, a contended or unread commit) is settled by ONE exact replay of the same Event under the same checked witness (a definitive refusal, such as a foreign body under the id, fails the replay the same way and is never read as delivered), which re-verifies the
// complete Event and its admission digest and accepts a zero-row flip only against a `delivered` marker. A bare marker read is never success: a peer's marker over a missing or different Event stays a failure.
async function publishOutcomeD1(env,row,event,now){
 try{
  const input=producerEventInput(event);
  const witness=()=>[{statement:env.DB.prepare("UPDATE canonical_producer_outcome SET state='delivered',delivered_at=?,attempts=attempts+1 WHERE id=? AND state='pending' AND attempts=?").bind(now,row.id,row.attempts),settled:{sql:OUTCOME_DELIVERED,binds:[row.id]}}];
  try{await publishEvent(env,input,{witness:witness()});return true;}
  catch{
   await publishEvent(env,input,{witness:witness()});
   return true;
  }
 }catch{return false;}
}
// AIR-1108: a recorded pass that applied nothing, failed nothing and left nothing open is not news. Unknown counts or an unknown open flag (null) are news.
export function outcomeHasNews(row){
 return !(row.outcome==='passed'&&Number(row.run_recorded)===1&&row.n_applied===0&&row.n_failed===0&&row.open_at_completion===0);
}
// A stop says the run may resume and that its result will be reported (ADR 0208, amendment of 2026-12-26), so the first pass after a stop of the same programme run is news even when it changed nothing.
const ENDS_A_STOP="SELECT 1 AS n FROM canonical_producer_outcome s WHERE s.programme_run_id=? AND s.outcome='stopped' AND s.at<=? AND NOT EXISTS (SELECT 1 FROM canonical_producer_outcome p WHERE p.programme_run_id=s.programme_run_id AND p.outcome='passed' AND p.at>s.at AND p.at<?) LIMIT 1";
// `fresh` is the delivery at the transition (ADR 0208, amendment of 2026-12-26): only rows never tried, and a failure leaves the row untouched, so the next hourly drain takes it without a backoff.
export async function drainOutcomes(env,{nowMs=Date.now(),limit=OUTCOME_DRAIN_MAX,fresh=false}={}){
 const stats={taken:0,delivered:0,failed:0,conflicts:0};
 const hasBucket=typeof env?.BUCKET?.put==='function';
 let route;
 try{route=eventRoute(await readEventAuthority(env));}catch{return {...stats,skipped:hasBucket?'authority_unavailable':'bucket_unavailable'};}
 if(route==='legacy'&&!hasBucket)return {...stats,skipped:'bucket_unavailable'};
 const now=iso(nowMs),cap=Math.max(1,Math.min(OUTCOME_DRAIN_MAX,Number(limit)||OUTCOME_DRAIN_MAX));
 const due=(await env.DB.prepare("SELECT * FROM canonical_producer_outcome WHERE state='pending' AND "+(fresh?'attempts=0':'next_attempt_at<=?')+" ORDER BY next_attempt_at,at,id LIMIT ?").bind(...(fresh?[]:[now]),cap).all())?.results||[];
 for(const row of due){
  stats.taken++;
  let news=outcomeHasNews(row),resumed=false;
  if(row.outcome==='passed'){
   // An unreadable answer is news (a promised result is never dropped) but not a proven resumption, so the Event claims none.
   try{resumed=!!(await env.DB.prepare(ENDS_A_STOP).bind(row.programme_run_id,row.at,row.at).first());news=news||resumed;}catch{news=true;}
  }
  const event=news?outcomeEvent(row,{resumed}):null;
  let ok=!news; // no news: the row is acknowledged by the flip below and nothing is published
  if(news&&route==='d1'){
   ok=event?await publishOutcomeD1(env,row,event,now):false;
   if(ok){stats.delivered++;continue;}
   if(fresh){stats.failed++;continue;}
  }else if(event){
   // The legacy effect is an R2 put: a FRESH precheck before EVERY attempt (see putEvent), so a switch that landed during this pass stops it before the next write.
   // A refused guard is not a failed delivery: the pass ends, the row stays pending and untouched.
   try{ok=await putEvent(env,event,effect=>withLegacyEventWrite(env,'producer',effect));}
   catch(error){
    if(!error?.guardRefusal)throw error;
    stats.failed++;return {...stats,skipped:error.guardRefusal?.code==='event_authority_unavailable'?'authority_unavailable':error.guardRefusal?.code==='event_write_closed'?'write_closed':'authority_d1'};
   }
  }
  if(fresh&&!ok){stats.failed++;continue;}
  const update=ok
   ?["UPDATE canonical_producer_outcome SET state='delivered',delivered_at=?,attempts=attempts+1 WHERE id=? AND state='pending' AND attempts=? RETURNING id",[now,row.id,row.attempts]]
   :["UPDATE canonical_producer_outcome SET attempts=attempts+1,next_attempt_at=? WHERE id=? AND state='pending' AND attempts=? RETURNING id",[iso(nowMs+OUTCOME_RETRY_MS),row.id,row.attempts]];
  // The compare-and-swap on `attempts`: the row it moved comes back (RETURNING); none back means another tick moved it first (or the marker is not open).
  let changed=0;
  try{changed=(await env.DB.prepare(update[0]).bind(...update[1]).first())?1:0;}catch{changed=0;}
  if(!news)stats.suppressed=(stats.suppressed||0)+1;else if(ok)stats.delivered++;else stats.failed++;
  if(changed!==1)stats.conflicts++;
 }
 return stats;
}

// ---- the read-only Monitor fact (ADR 0208 decision 7: visibility only, no health input, no alert) -------------------------------
export async function readOutcomeDelivery(env){
 let schema;
 try{schema=await readOutcomeSchema(env);}catch(error){return {active:null,readable:false,reason:error?.code||'producer_outcome_schema_unreadable'};}
 if(schema==='absent')return {active:false,readable:true,pending:null,oldestPendingAt:null};
 try{
  const row=await env.DB.prepare("SELECT COUNT(*) AS pending,MIN(at) AS oldest FROM canonical_producer_outcome WHERE state='pending'").first();
  return {active:true,readable:true,pending:count(row?.pending)??0,oldestPendingAt:isTime(row?.oldest)?iso(Date.parse(row.oldest)):null};
 }catch{return {active:true,readable:false,reason:'producer_outcome_unreadable'};}
}
