// AIR-497 / ADR 0141. Typed producer fences: chain GATE, retry exclusion, dictionary marker-only.
// Pure. A missing or unknown kind is refused before any statement. No imports: the Worker bundle scopes this first.
export const FENCE_KINDS=Object.freeze(['chain','retry','dictionary','letterboxd']);
export const CHAIN_LEASE_MS=5*60000;
export const CHAIN_BOUNDARY_MARGIN_MS=15000;
export const CHAIN_CLAIM_WINDOW_MS=5*60000;
export const CHAIN_REBASE_CAP=8;
export const CHAIN_EPOCH_CAP=64;
export const CHAIN_REPLAY_CAP=8;
export const CHAIN_QUIET_MS=60*60000;
export const CHAIN_RECOVERY_ATTEMPT_CAP=5;
export const CHAIN_RECOVERY_WINDOW_MS=24*3600000;
export const CHAIN_PROGRESS_RELAUNCH_CAP=8;
// AIR-698 (ADR 0226): the ONE definition of the proof-gated restart bound, shared by the reconcile, the operator and switch-gate predicates and the Monitor facts.
export const PROOF_GATED_CODE='producer_identity_unresolved';
// AIR-772 stage 2 compatibility (ADR 0238 decisions 1 and 7): the proof-restart LEDGER. `identity_restarts` (schema 67) counts the admitted proof-gated restarts; its bound is the SAME literal as the attempt cap (5) and the
// schema trigger enforces it for every writer. Three schema states, consistent in every SQL and JS consumer: `old` (the four columns and the trigger absent: today's rules, unchanged), `new` (all four columns AND the trigger:
// the ledger is the single proof budget and the epoch is a fencing identity, not a cap) and `invalid` (anything partial or malformed: FAIL CLOSED, no proof-gated restart, typed `progress_schema_invalid`).
export const IDENTITY_RESTART_CAP=5;
export const LEDGER_TRIGGER='canonical_producer_chain_identity_ledger';
export const LEDGER_STATES=Object.freeze(['old','new','invalid']);
// The stored text of the four columns exactly as migration 0067 adds them, and of the trigger exactly as it is created (SQLite stores the statement without its final `;`). `new` requires every one of them verbatim,
// so a same-name trigger with another body, a comment that merely mentions a token, or a column of another type, nullability, default or CHECK is NOT new. tests/canonical-producer-ledger.mjs asserts these
// constants against the real migration file and the stored schema text.
export const LEDGER_COLUMN_DEFS=Object.freeze([
 'progress_generation INTEGER CHECK (progress_generation IS NULL OR progress_generation >= 0)',
 'progress_pass INTEGER CHECK (progress_pass IS NULL OR progress_pass >= 0)',
 'progress_mark INTEGER CHECK (progress_mark IS NULL OR progress_mark >= 0)',
 'identity_restarts INTEGER NOT NULL DEFAULT 0 CHECK (identity_restarts >= 0)']);
export const LEDGER_TRIGGER_SQL="CREATE TRIGGER canonical_producer_chain_identity_ledger\nBEFORE UPDATE ON canonical_producer_chain\nFOR EACH ROW\nWHEN NEW.identity_restarts < OLD.identity_restarts\n OR (\n  OLD.owner_state = 'stopped' AND OLD.stopped_by = 'producer_identity_unresolved'\n  AND NEW.owner_state = 'pending' AND NEW.stopped_by IS NULL\n  AND NOT (OLD.identity_restarts < 5 AND NEW.identity_restarts = OLD.identity_restarts + 1)\n )\n OR (\n  NEW.identity_restarts > OLD.identity_restarts\n  AND NOT (\n   OLD.owner_state = 'stopped' AND OLD.stopped_by = 'producer_identity_unresolved'\n   AND NEW.owner_state = 'pending' AND NEW.stopped_by IS NULL\n  )\n )\nBEGIN\n SELECT RAISE(ABORT, 'producer_identity_ledger_refused');\nEND";
const sqlLiteral=text=>"'"+String(text).replace(/'/g,"''")+"'";
// One scalar subquery of an EXISTING chain read (no extra D1 call). `new` needs, together: (1) the REAL column metadata (`pragma_table_info`, names compared case-insensitively) shows exactly the four approved columns, each with its
// exact name, type, nullability and default; (2) the stored table text holds the four approved definitions exactly once, contiguous and in order, right before the table constraints, exactly as `ALTER TABLE ... ADD COLUMN` leaves them, so the CHECK constraints are the approved ones and a comment
// or a look-alike elsewhere cannot stand in for them; (3) the exact trigger bound to the chain table. `old` needs none of the four names in any letter case among the real columns, no look-alike token in the table text and no
// object of the trigger's name. Everything else (partial, malformed, other case, a same-name object of another shape, a missing table giving NULL) is `invalid`.
const LEDGER_TAIL=', '+LEDGER_COLUMN_DEFS.join(', ')+',\n PRIMARY KEY (programme_run_id)';
const LEDGER_NAMES=['progress_generation','progress_pass','progress_mark','identity_restarts'];
export const LEDGER_PROBE_SQL="(SELECT CASE WHEN c.exact_cols=4 AND c.named=4 AND c.tail=1 AND c.trigger_exact=1 THEN 'new' WHEN c.named=0 AND c.token=0 AND c.trigger_any=0 THEN 'old' ELSE 'invalid' END FROM (SELECT "
 +"(SELECT COUNT(*) FROM pragma_table_info('canonical_producer_chain') p WHERE "
 +"(p.name='progress_generation' AND p.type='INTEGER' AND p.\"notnull\"=0 AND p.dflt_value IS NULL) OR (p.name='progress_pass' AND p.type='INTEGER' AND p.\"notnull\"=0 AND p.dflt_value IS NULL) "
 +"OR (p.name='progress_mark' AND p.type='INTEGER' AND p.\"notnull\"=0 AND p.dflt_value IS NULL) OR (p.name='identity_restarts' AND p.type='INTEGER' AND p.\"notnull\"=1 AND p.dflt_value='0')) AS exact_cols,"
 +"(SELECT COUNT(*) FROM pragma_table_info('canonical_producer_chain') p WHERE lower(p.name) IN ("+LEDGER_NAMES.map(name=>"'"+name+"'").join(',')+")) AS named,"
 +"((length(m.sql)-length(replace(m.sql,"+sqlLiteral(LEDGER_TAIL)+",'')))="+LEDGER_TAIL.length+") AS tail,"
 +'('+LEDGER_NAMES.map(name=>"(instr(lower(m.sql),'"+name+"')>0)").join('+')+") AS token,"
 +"(SELECT COUNT(*) FROM sqlite_master g WHERE g.type='trigger' AND g.name='"+LEDGER_TRIGGER+"' AND g.tbl_name='canonical_producer_chain' AND g.sql="+sqlLiteral(LEDGER_TRIGGER_SQL)+") AS trigger_exact,"
 +"(SELECT COUNT(*) FROM sqlite_master g WHERE lower(g.name)='"+LEDGER_TRIGGER+"') AS trigger_any "
 +"FROM sqlite_master m WHERE m.type='table' AND m.name='canonical_producer_chain') c)";
// The state of a stored chain row (snake_case). ONLY the exact probe values count: a missing probe field, a null, `{}`, or any other value is `invalid` (fail closed), never `old`.
export function ledgerStateOf(chain){
 const value=chain?.ledger_schema;
 return LEDGER_STATES.includes(value)?value:'invalid';
}
// The ledger veto of one chain row: `old` adds nothing, `invalid` refuses, `new` also requires `identity_restarts < 5` (a missing or malformed value is refused).
export function ledgerAllowsProofRestart(chain){
 const state=ledgerStateOf(chain);
 if(state==='old')return true;
 if(state==='invalid')return false;
 const n=chain.identity_restarts;
 return Number.isInteger(n)&&n>=0&&n<IDENTITY_RESTART_CAP;
}
// The proof-gated open predicate for ONE schema state: `old` is today's text, `new` adds the veto, `invalid` is closed (no proof-gated restart is possible, so such a chain cannot write).
export function proofGatedOpenSql(state){
 const stopped="owner_state='stopped' AND recovery_class='fail_closed' AND stopped_by='"+PROOF_GATED_CODE+"'";
 // ADR 0238 decisions 4 and 7 (stage 3): under a PROVEN new schema the ledger is the ONLY bound of the proof-gated restart (neither the epoch cap nor the shared streak counter applies); `old` is today's text.
 if(state==='new')return "("+stopped+" AND identity_restarts<"+IDENTITY_RESTART_CAP+")";
 if(state==='old')return "("+stopped+" AND recovery_attempts<"+CHAIN_RECOVERY_ATTEMPT_CAP+" AND owner_epoch<"+CHAIN_EPOCH_CAP+")";
 return "(0)";
}
export const PROOF_GATED_OPEN_SQL=proofGatedOpenSql('old');
// One bounded probe read for the consumers that count or list chains (operator, switch gate, Monitor): `readRow(sql)` resolves the first row or null. An unreadable or malformed probe is `invalid` (closed).
export async function readLedgerState(readRow){
 try{
  const row=await readRow('SELECT '+LEDGER_PROBE_SQL+' AS ledger_schema');
  if(!row||typeof row!=='object')return 'invalid';
  return ledgerStateOf(row);
 }catch{return 'invalid';}
}
// `chain` is a stored row (snake_case); `generation` is the published input generation when the caller knows it (omit it only for the generation-independent open predicate).
export function proofGatedRecoverable(chain,generation){
 if(chain?.owner_state!=='stopped'||chain.stopped_by!==PROOF_GATED_CODE||chain.recovery_class!=='fail_closed')return false;
 if(!ledgerAllowsProofRestart(chain))return false;
 // Old schema only: today's shared attempt counter and epoch cap. The proven new schema reads the ledger alone (ledgerAllowsProofRestart above).
 if(ledgerStateOf(chain)==='old'&&(!(Number(chain.recovery_attempts)<CHAIN_RECOVERY_ATTEMPT_CAP)||!(Number(chain.owner_epoch)<CHAIN_EPOCH_CAP)))return false;
 return generation===undefined||Number(chain.input_generation)===Number(generation);
}
export const CHAIN_SUBREQUEST_LIMIT=10000;
export const CHAIN_HEADROOM=0.5;
export const CHAIN_FLOOR_D1_CALLS=40;
export const CHAIN_FLOOR_D1_STATEMENTS=200;
export const CHAIN_HANDOFF_RESERVE_CALLS=4;
export const CHAIN_SLICE_SIZE=50;
export const CHAIN_MAX_SLICES=20;
export const CHAIN_SLICE_DEADLINE_MS=270000;
export const CHAIN_CREATE_ATTEMPTS=3;

const assertSql=(condition)=>'INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ('+condition+') THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
function missing(){const error=new Error('producer_fence_missing');error.code='producer_fence_missing';throw error;}

export function requireFence(fence,kinds=FENCE_KINDS){
 if(!plain(fence)||typeof fence.kind!=='string'||!kinds.includes(fence.kind))missing();
 if(fence.kind==='chain'){
  if(typeof fence.programmeRunId!=='string'||!fence.programmeRunId||!Number.isInteger(fence.inputGeneration)||fence.inputGeneration<0
   ||!Number.isInteger(fence.epoch)||fence.epoch<1||typeof fence.nonce!=='string'||!fence.nonce)missing();
 }
 // AIR-570 / ADR 0186: the Letterboxd Sync's own mode epoch. Every canonical commit of a Letterboxd step asserts, inside its fenced batch, that the executor mode is still `cloudflare` at this epoch.
 if(fence.kind==='letterboxd'){
  if(!Number.isInteger(fence.epoch)||fence.epoch<0)missing();
 }
 if(fence.kind==='retry'){
  if(typeof fence.programmeRunId!=='string'||!fence.programmeRunId||!Number.isInteger(fence.inputGeneration)||fence.inputGeneration<0)missing();
 }
 return fence;
}

export function producerInstanceId(programmeRunId,epoch){
 let h=2166136261>>>0;
 const s=String(programmeRunId);
 for(let i=0;i<s.length;i++)h=Math.imul(h^s.charCodeAt(i),16777619)>>>0;
 return 'pw_'+h.toString(16).padStart(8,'0')+'_'+epoch;
}

export function snapshotLabel(programmeRunId,generation){
 return String(programmeRunId)+':'+String(generation);
}

export function generationOrder(earlier,later){
 const a=Number(String(earlier).includes(':')?String(earlier).slice(String(earlier).lastIndexOf(':')+1):earlier);
 const b=Number(String(later).includes(':')?String(later).slice(String(later).lastIndexOf(':')+1):later);
 if(!Number.isInteger(a)||!Number.isInteger(b)||a===b)return 0;
 return a<b?-1:1;
}

export function chainGateSql(){
 return assertSql("EXISTS (SELECT 1 FROM published_epg_authority a JOIN canonical_producer_chain c ON c.programme_run_id=a.programme_run_id WHERE a.id=1 AND a.mode='d1' AND a.cutover='open' AND a.programme_run_id=? AND a.generation=? AND c.input_generation=? AND c.owner_epoch=? AND c.claim_nonce=? AND c.owner_state='active')");
}
export function chainGateParams(fence){
 return [fence.programmeRunId,fence.inputGeneration,fence.inputGeneration,fence.epoch,fence.nonce];
}

export function letterboxdEpochSql(){
 return assertSql("EXISTS (SELECT 1 FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=?)");
}

export function retryGateSql(){
 return assertSql("EXISTS (SELECT 1 FROM published_epg_authority a WHERE a.id=1 AND a.mode='d1' AND a.cutover='open' AND a.programme_run_id=? AND a.generation=?) AND NOT EXISTS (SELECT 1 FROM canonical_producer_chain WHERE programme_run_id=? AND owner_state IN ('pending','active'))");
}
export function retryGateParams(fence){
 return [fence.programmeRunId,fence.inputGeneration,fence.programmeRunId];
}

export function ownerAssertSql(){
 return assertSql("EXISTS (SELECT 1 FROM canonical_producer_chain WHERE programme_run_id=? AND owner_epoch=? AND claim_nonce=? AND owner_state='active' AND input_generation=?)");
}
export function ownerAssertParams(fence){
 return [fence.programmeRunId,fence.epoch,fence.nonce,fence.inputGeneration];
}

export function fenceStatements(fence,{ownerOnly=false}={}){
 requireFence(fence);
 if(fence.kind==='dictionary')return [];
 if(fence.kind==='letterboxd')return [[letterboxdEpochSql(),[fence.epoch]]];
 if(fence.kind==='retry')return [[retryGateSql(),retryGateParams(fence)]];
 if(ownerOnly)return [[ownerAssertSql(),ownerAssertParams(fence)]];
 return [[chainGateSql(),chainGateParams(fence)]];
}

export function bindProducerFence(env,gate){
 if(env&&env.producerFence)gate.producerFence=env.producerFence;
 return gate;
}

// ADR 0141 D5 inside one instance (AIR-572): every Producer operation is ADMITTED before it runs at an a-priori ceiling of its metered D1 cost (binding calls, which are at least the
// statements). A unit's ceiling follows from its kind and its input (credits are bounded by CREDITS_PER_UNIT_MAX at plan time) and covers the replan retry of `evaluate` (two applies)
// plus the slice commit that may follow it. The end path (stop, hand-off or completion of the chain) is reserved on every admission, so an admitted operation can never leave the
// instance without room to end. The ceilings are measured upper bounds at the input caps with margin; `tests/canonical-producer-chain.mjs` asserts the real cost of each kind below them.
export const CHAIN_COST={
 unit:{film_facts:50,person_mutation:35,film_credits:45,refusal:30,other:200,perCredit:3,applies:2},
 flush:100,
 sweepRead:10,
 sweepSettle:30,
 complete:60,
 receipt:330,
 invocation:150,
 entry:20,
 // ADR 0238 2.3: the end path of an epoch is reserved UP FRONT over every attempt, not per execution. Per-operation ceilings are derived from the measured cost with margin
 // (tests/canonical-producer-budget.mjs, canonical-producer-epoch-budget.mjs and canonical-producer-stop-readback.mjs assert the real cost below each one): the worst fresh-memory re-entry execution (its callback with the reduced table AND the body finalizer, the stop failing by a lost revision CAS) measured 38 calls / 36 statements, the full terminal path of an entered attempt (hand-off or stop failing, both stop writes failing, readbacks) 34 / 31, a chain read 1. A Workflow `create` is a platform call (not D1): up to `CREATE_PLATFORM_CALLS` per try.
 replay:50,
 stop:30,
 read:10,
 // ADR 0238 2.5: one revalidation of the successor before a retried create (chain read, published read, marker read); measured 7 calls / 7 statements.
 revalidate:10,
 createPlatformCalls:3,
};
// ADR 0238 2.3 counts. `PRODUCER_STEP_RETRY_LIMIT` is the platform step retry limit of the `work` step and is configured explicitly in the generated entrypoint (build.mjs; a test
// pins the two together): each re-entry is booked at its own ceiling although its meter is lost. `STOP_TRIES` and `READBACK_MAX` are the bounded counts of the stop-with-readback
// table (2.4): a stop is at most STOP_TRIES fenced writes (the first and one retry at the read revision) and the table performs at most READBACK_MAX EXPLICIT chain reads (a verifying read before the first write of a failure path, one after
// each write and the bounded re-reads of an unreadable answer, which never write); the reads that `stopChain` itself makes around its commit belong to `CHAIN_COST.stop`, not to this count.
export const PRODUCER_STEP_RETRY_LIMIT=5;
export const REPLAY_MAX=PRODUCER_STEP_RETRY_LIMIT;
export const STOP_TRIES=2;
export const READBACK_MAX=4;
// The REDUCED table of an execution that did not write its own entry marker (a re-entry, or a failure before the entry): one stop write and one explicit readback.
export const REPLAY_TRIES=1;
export const REPLAY_READS=1;
// The body finalizer of a failed or rejected work step: its verifying read plus one readback after its single stop write. It is booked once per epoch at the replay ceiling.
export const FINALIZER_READS=2;
export const FINALIZERS=1;
export const CREATE_TRIES=CHAIN_CREATE_ATTEMPTS;
// R_end = entry + (REPLAY_MAX + FINALIZERS) x r_replay + STOP_TRIES x r_stop + READBACK_MAX x r_read + CREATE_TRIES x r_revalidate + CREATE_TRIES x r_create. An operation with a lost reply is booked once at its ceiling.
export function endReserve(){
 const c=CHAIN_COST;
 const d1=c.entry+(REPLAY_MAX+FINALIZERS)*c.replay+STOP_TRIES*c.stop+READBACK_MAX*c.read+CREATE_TRIES*c.revalidate;
 return Object.freeze({calls:d1+CREATE_TRIES*c.createPlatformCalls,statements:d1});
}
export const CHAIN_END_RESERVE=endReserve();
// ADR 0238 2.6: the lease left at `nowMs` for an operation that must finish BEFORE the takeover boundary. The lease was set to `renewedAtMs + CHAIN_LEASE_MS` by the last acknowledged renewing write
// and a takeover may start once `CHAIN_BOUNDARY_MARGIN_MS` more have passed, so the usable time is `renewedAtMs + CHAIN_LEASE_MS - CHAIN_BOUNDARY_MARGIN_MS - nowMs`; the margin is never widened. A fence that has
// no acknowledged renewal yet (before the entry marker) imposes no lease bound. `renewedAtMs` is the build time of the renewing statement, so the value is a conservative lower bound of the stored lease.
// Aggregates only (no identifiers): the acknowledged renewal sets the anchor and keeps the exact count and the largest gap between consecutive renewal build times of this epoch's instance.
export function recordLeaseRenewal(f,renewedAtMs){
 if(!f||!Number.isFinite(renewedAtMs))return;
 const prev=f.leaseRenewedAtMs;
 if(Number.isFinite(prev)){const gap=renewedAtMs-prev;if(!(f.leaseGapMaxMs>=gap))f.leaseGapMaxMs=gap;}
 f.leaseRenewals=(f.leaseRenewals||0)+1;
 f.leaseRenewedAtMs=renewedAtMs;
}
export function leaseRemainingMs(renewedAtMs,nowMs){
 return Number.isFinite(renewedAtMs)?renewedAtMs+CHAIN_LEASE_MS-CHAIN_BOUNDARY_MARGIN_MS-nowMs:Infinity;
}
export function operationCost(op,detail={}){
 const c=CHAIN_COST;
 if(op==='unit'){
  if(detail.refusal)return c.unit.refusal+c.flush;
  const base=c.unit[detail.kind]??c.unit.other;
  const credits=Number.isInteger(detail.credits)&&detail.credits>0?detail.credits:0;
  return c.unit.applies*(base+c.unit.perCredit*credits)+c.flush;
 }
 if(op==='sweep_read')return c.sweepRead;
 if(op==='sweep_settle')return c.sweepSettle;
 if(op==='complete')return c.complete;
 if(op==='receipt')return c.receipt;
 if(op==='invocation')return c.invocation;
 if(op==='entry'||op==='renew')return c.entry;
 return Infinity;
}
// Room for `cost` plus the end reserve in the instance headroom, for calls AND statements. An unmeasured spend or an unknown operation is never admitted.
export function admitOperation({spentCalls,spentStatements,cost,reserve=CHAIN_END_RESERVE.calls,reserveStatements=CHAIN_END_RESERVE.statements,limitCalls=CHAIN_SUBREQUEST_LIMIT,headroom=CHAIN_HEADROOM}={}){
 if(![spentCalls,spentStatements,cost,reserve,reserveStatements].every(Number.isFinite))return false;
 const cap=headroom*limitCalls;
 return spentCalls+cost+reserve<=cap&&spentStatements+cost+reserveStatements<=cap;
}

export function recoveryClassOf(code){
 const transient=new Set(['film_person_unavailable','producer_no_progress','producer_transport','producer_timeout','producer_storage','producer_marker_unreadable','producer_run_unreadable','producer_slice_commit_failed','producer_strike_commit_failed','producer_cas_lost','producer_work_replayed']);
 const authority=new Set(['film_person_held','film_person_not_open','film_person_not_projector','film_person_transition','film_person_baseline_not_verified','film_person_fence']);
 const terminal=new Set(['producer_store_missing','producer_source_generation_mismatch','canonical_producer_invalid','receipt_schema_missing','receipt_baseline_missing','receipt_baseline_exists','receipt_atomic_required','receipt_conflict','receipt_exists','receipt_readback_required','baseline_over_capacity','film_person_run_mismatch','producer_replan_unavailable']);
 if(code==='receipt_state_conflict')return 'receipt';
 if(transient.has(code))return 'transient';
 if(authority.has(code))return 'authority';
 if(terminal.has(code))return 'terminal';
 return 'fail_closed';
}

// ---- ADR 0238 decisions 3.2, 4 and 5 (stage 3): pure rules, no I/O. They are evaluated on a chain row read at its `revision` and on one read of its current run, so the CAS that follows revalidates exactly what was decided.
// The ladder: `delay(rung)` is 0 (next tick), 2, 4 and 8 minutes, then the 15-minute plateau. Initial parameters of the ADR, tuned from telemetry; there is NO terminal-by-count for transient or receipt stops.
export const LADDER_STEP_MS=Object.freeze([0,2*60000,4*60000,8*60000]);
export const LADDER_PLATEAU_MS=15*60000;
export function ladderDelayMs(rung){
 // `Number(null)` and `Number('')` are 0: an unknown rung is the conservative plateau, never "next tick".
 const n=typeof rung==='number'?rung:typeof rung==='string'&&/^\d{1,9}$/.test(rung)?Number(rung):NaN;
 if(!Number.isInteger(n)||n<0)return LADDER_PLATEAU_MS;
 return n<LADDER_STEP_MS.length?LADDER_STEP_MS[n]:LADDER_PLATEAU_MS;
}
const timeOf=value=>{const ms=typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(ms)?ms:null;};
// A stored non-negative integer (a number or a digit string), else null: `Number(null)` and `Number('')` are 0 and must never turn an unreadable fact into a known zero.
const whole=value=>{const n=typeof value==='number'?value:typeof value==='string'&&/^\d{1,9}$/.test(value)?Number(value):NaN;return Number.isInteger(n)&&n>=0?n:null;};
// `run` is {pass_no, n_applied, n_noop, n_kept} of the chain's run row `epg:P:g`, or null/undefined when there is none. U = n_applied + n_noop + n_kept; n_failed, revision, renewals and receipts are never progress.
export function usefulProgress(run){
 if(!run||typeof run!=='object')return null;
 const parts=[run.n_applied,run.n_noop,run.n_kept].map(whole);
 return parts.every(n=>n!==null)?parts[0]+parts[1]+parts[2]:null;
}
// 3.2: CREDIT (a streak reset) needs ALL of: a proven new schema, a baseline of the SAME generation as the chain's input generation, the SAME `pass_no` as the run now, and U strictly above the mark. A NULL baseline, another
// generation, another pass (a replan) or no run row is NO credit (and re-seeds). Unknown is never credit.
export function creditOf(chain,run){
 if(ledgerStateOf(chain)!=='new')return false;
 const generation=whole(chain?.input_generation),baseline=whole(chain?.progress_generation),pass=whole(chain?.progress_pass),mark=whole(chain?.progress_mark);
 if(generation===null||baseline===null||baseline!==generation||pass===null||mark===null)return false;
 const u=usefulProgress(run),runPass=whole(run?.pass_no);
 if(u===null||runPass===null||runPass!==pass)return false;
 return u>mark;
}
// 5: `notBefore = max(leaseFloor, ladderFloor, retryFloor)`; the path acts iff `now >= notBefore`, with real execution time. `unknown` (an unreadable fact) is NO decision, never a due time.
//  leaseFloor  `lease_expires_at + margin` for pending and active; none for stopped.
//  ladderFloor `updated_at + delay(rung)`, rung 0 on credit, otherwise `recovery_attempts + 1`. Computed, not stored.
//  retryFloor  `next_attempt_at`, the ONE durable not-before fact, only for a genuine retry constraint (a typed error's Retry-After); an old writer's hour-scale value is honoured once and cleared by the next epoch CAS.
// ADR 0238 decision 5: on a proven new schema the lease floor of the due function is INCLUSIVE (due at lease + margin), so the expiry that every actor uses (hourly takeover, fast takeover, the rule-7 "lease has not elapsed" test) is `lease + margin <= now`. Old and invalid schemas keep the strict test.
export function leaseExpired(chain,nowMs){
 const lease=Date.parse(chain?.lease_expires_at);
 if(!Number.isFinite(lease)||!Number.isFinite(nowMs))return false;
 return ledgerStateOf(chain)==='new'?lease+CHAIN_BOUNDARY_MARGIN_MS<=nowMs:lease+CHAIN_BOUNDARY_MARGIN_MS<nowMs;
}
export function producerNotBefore(chain,run,{marginMs=CHAIN_BOUNDARY_MARGIN_MS}={}){
 if(!chain||typeof chain!=='object')return {known:false,reason:'chain_unreadable'};
 const state=chain.owner_state;
 if(state!=='stopped'&&state!=='pending'&&state!=='active')return {known:false,reason:'state_not_gated'};
 const floors={};
 if(state!=='stopped'){
  const lease=timeOf(chain.lease_expires_at);
  if(lease===null)return {known:false,reason:'lease_unreadable'};
  floors.lease=lease+marginMs;
 }
 const updated=timeOf(chain.updated_at);
 if(updated===null)return {known:false,reason:'updated_unreadable'};
 const attempts=whole(chain.recovery_attempts);
 if(attempts===null)return {known:false,reason:'attempts_unreadable'};
 const credit=creditOf(chain,run);
 const rung=credit?0:attempts+1;
 floors.ladder=updated+ladderDelayMs(rung);
 if(chain.next_attempt_at!=null){
  const retry=timeOf(chain.next_attempt_at);
  if(retry===null)return {known:false,reason:'retry_unreadable'};
  floors.retry=retry;
 }
 return {known:true,notBefore:Math.max(...Object.values(floors)),floors,rung,credit};
}
// The one due decision of the hourly reconcile and the fast path.
export function producerDue(chain,run,nowMs,options){
 const floor=producerNotBefore(chain,run,options);
 if(!floor.known)return {known:false,due:false,reason:floor.reason};
 return {known:true,due:Number.isFinite(nowMs)&&nowMs>=floor.notBefore,notBefore:floor.notBefore,rung:floor.rung,credit:floor.credit,floors:floor.floors};
}
// ADR 0238 3.4 (stage 3, proven new schema): a HANDOFF is admitted only inside the epoch's reference plan: no plan discontinuity (a replan inside the same generation) and consumption within that plan (the counters including n_failed grew, or the
// instance itself acknowledged a receipt settlement). Without admission the instance stops: a discontinuity is always `producer_no_progress` (transient); otherwise `idleCode` (`producer_budget_infeasible` only when the budget provably cannot fit,
// i.e. nothing ambiguous happened; an ambiguous operation (a lost reply, an unreadable readback) is `producer_no_progress` so a lost reply never produces a false "infeasible").
export function handoffAdmission({discontinuity=false,planUnknown=false,consumed=0,receiptAcks=0,ambiguous=false,idleCode='producer_budget_infeasible'}={}){
 // A different pass is a plan discontinuity whatever else was consumed; an UNKNOWN plan (no acknowledged open row, no readable run) is neither a proven infeasible budget nor a proven within-plan handoff: transient, retried by the ladder.
 if(discontinuity===true||planUnknown===true)return {admit:false,code:'producer_no_progress'};
 if(Number(consumed)>0||Number(receiptAcks)>0)return {admit:true};
 if(idleCode==='producer_budget_infeasible'&&ambiguous===true)return {admit:false,code:'producer_no_progress'};
 return {admit:false,code:idleCode};
}
// Decision 4: the epoch cap is a terminal bound only under an OLD or INVALID schema (today's hourly rules: an invalid schema fails the PROOF-GATED restart and the fast path closed, ordinary hourly recovery stays as today). Under a PROVEN
// new schema `owner_epoch` is a fencing identity and no recoverable path is bounded by it.
export function epochAdmitted(ledger,nextEpoch){
 if(!Number.isInteger(nextEpoch)||nextEpoch<1)return false;
 return ledger==='new'?true:nextEpoch<=CHAIN_EPOCH_CAP;
}

export function recoveryBackoffMs(attempts){
 const ticks=[1,2,4,8,8];
 const n=Math.min(Math.max(Number(attempts)||0,0),ticks.length-1);
 return ticks[n]*3600000;
}

// ADR 0141 D5 at an invocation boundary: continue in this instance only while spent + the largest measured invocation + reserve fits; otherwise hand over. The configuration is
// infeasible only when the FLOOR plus the reserve exceeds the headroom (the ADR rule); an instance that cannot admit even its first operation is judged by the workflow.
export function successorDecision({spentCalls=0,spentStatements=0,estimateCalls,estimateStatements,limitCalls=CHAIN_SUBREQUEST_LIMIT,headroom=CHAIN_HEADROOM,floorCalls=CHAIN_FLOOR_D1_CALLS,floorStatements=CHAIN_FLOOR_D1_STATEMENTS,reserveCalls=CHAIN_END_RESERVE.calls,reserveStatements=CHAIN_END_RESERVE.statements}={}){
 const eCalls=Math.max(Number(estimateCalls)||0,floorCalls);
 const eStmt=Math.max(Number(estimateStatements)||0,floorStatements);
 if(!Number.isFinite(spentCalls)||!Number.isFinite(spentStatements))return {continue:false,reason:'unmeasured'};
 const capCalls=headroom*limitCalls;
 if(floorCalls+reserveCalls>capCalls||floorStatements+reserveStatements>capCalls)return {continue:false,reason:'producer_budget_infeasible'};
 if(spentCalls+eCalls+reserveCalls<=capCalls&&spentStatements+eStmt+reserveStatements<=capCalls)return {continue:true};
 return {continue:false,reason:'handoff'};
}
