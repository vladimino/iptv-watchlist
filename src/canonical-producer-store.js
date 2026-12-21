// AIR-374 S4-3 (ADR 0128, Accepted as DESIGN; table of S4-2 / migration 0020, applied in production on 13 Nov 2026). The STORE LAYER of the durable EPG canonical producer pass: the only module that writes `canonical_producer_run` and
// `canonical_producer_unit_result`. DORMANT: nothing in the Worker imports it, it is not bundled (build.mjs is unchanged), `epgSync` does not call it and no route, job, cron or Task does. The decisions live in the pure S4-1 module
// (src/canonical-producer-run.js: `resumeDecision`, `strikeStep`, `failureWrite`, `mintDictionaryVersion`); this module turns each decision into ONE fenced D1 batch and names its failure.
// What is here, by ADR 0128 decision:
//   4  `openEpgRun`, `mintDictionaryRun`   create or resume a run by compare-and-set (insert-or-ignore then read back; parallel planners converge on one row), replay on a changed fingerprint (pass_no + 1, cursor and strike cleared), and the
//                                          guarded dictionary INSERT (seq = latest + 1, reuse on an equal digest, a lost race re-reads and decides again).
//   7  `commitStrike`                      a strike write: ONLY the strike columns, compare-and-set on the run revision.
//   5  `commitSlice`                       ONE batch: marker fence, run revision (compare-and-set), the failure results of the slice (insert, update or supersede, as `failureWrite` decided), the counts and the new cursor.
//   11 `commitPassComplete`                the only writer of `applied_generation`, in the batch that sets `pass_state='passed'` and `open_at_completion`.
//   6  `commitStop`                        a systemic stop: pass_state `stopped` and `stopped_by`, no strike column and no cursor touched.
//   8  `dueResults`, `settleResult`        the due live results the retry pass takes (owner `unit` only, ordered by next_attempt_at then key) and the terminal settle (compare-and-set on state and attempts).
// Dormancy and fences (decision 13): every writer reads the marker ONCE through `writerRoute` and, below `open`, returns `skipped` after that read; `held` and an unreadable marker throw. Every batch starts with the marker fence (`d1`/`open`/the
// generation read) and the SQL triggers of the tables refuse any write outside `open`, so at `prepared` the tables stay empty even against a code defect. A failed batch is classified from the stored state (a moved marker is
// `film_person_fence`, a lost compare-and-set `producer_cas_lost`, a refused slice or strike `producer_slice_commit_failed` / `producer_strike_commit_failed`, a missing table `producer_store_missing`, anything else `producer_transport`) and
// changes nothing. No receipt, no canonical Film or Person row, no R2 and no network is touched here, and nothing here reads a flag.
import {database,failed,many,one,readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {writerRoute} from './canonical-writer-route.js';
import {LIVE_STATES,NO_STRIKE,ORIGINS,PRODUCER_PLAN_VERSION,TERMINAL_STATES,canTransition,keyOfRow,mintDictionaryVersion,resumeDecision} from './canonical-producer-run.js';
import {fenceStatements,recordLeaseRenewal} from './canonical-producer-fence.js';
import {completeChainStatements,leaseRenewStatements,passedOutcomeStatements,readChain} from './canonical-producer-chain.js';

// A selection that already holds a live film_facts unit of the run (alias `a` carries tmdb_id; binds the run key).
export const LIVE_FILM_FACTS_UNIT_CLAUSE=" AND NOT EXISTS (SELECT 1 FROM canonical_producer_unit_result u WHERE u.origin='epg' AND u.run_key=? AND u.kind='film_facts' AND u.unit_id='film:'||'tmdb:'||a.tmdb_id AND u.state IN ('open','refused_permanent','refused_recoverable'))";
// The retirement witness of a transferred owed unit: asserted inside the terminal settle batch of the OLD unit, it proves a successor film_facts unit of the target is durably held by the given (current) run.
export const successorCoverageGuard=(runKey,unitId)=>({sql:"EXISTS (SELECT 1 FROM canonical_producer_unit_result WHERE origin='epg' AND run_key=? AND kind='film_facts' AND unit_id=? AND state IN ('open','refused_permanent','refused_recoverable','settled'))",params:[runKey,unitId]});
export const SLICE_STATEMENT_CAP=48;
export const DUE_LIMIT_MAX=50;
const {assertSql,FENCE}=fenced;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const DIGEST=/^[0-9a-f]{64}$/;
const invalid=()=>failed('film_person_invalid');
const RUN_COLUMNS='origin,run_key,seq,prev_seq,snapshot_digest,source_generation,applied_generation,pass_no,plan_version,fingerprint,unit_count,cursor_kind,cursor_id,pass_state,stopped_by,strike_kind,strike_id,strike_digest,strike_class,strike_count,n_applied,n_noop,n_kept,n_failed,open_at_completion,marker_generation,revision,created_at,updated_at,completed_at';
const RESULT_COLUMNS='origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at';
const casRun=(run)=>[assertSql('EXISTS (SELECT 1 FROM canonical_producer_run WHERE origin=? AND run_key=? AND revision=?)'),[run.origin,run.run_key,run.revision]];
const changesOne=()=>[assertSql('changes()=1'),[]];
const fence=gate=>[FENCE,[gate.generation]];
function producerExtras(env,gate,{at,renew=false,complete=false,ownerOnly=false}={}){
 const f=env?.producerFence||gate?.producerFence;
 if(!f)return [];
 const out=fenceStatements(f,{ownerOnly});
 let bump=0;
 if(renew&&f.kind==='chain'&&Number.isInteger(f.revision)){
  out.push(...leaseRenewStatements(f,at,undefined,f.revision+bump));
  bump+=1;
  f._pendingRenewAtMs=Date.parse(at);
 }else f._pendingRenewAtMs=0;
 if(complete&&f.kind==='chain'&&Number.isInteger(f.revision)){
  out.push(...completeChainStatements(f,at,f.revision+bump));
  bump+=1;
 }
 f._pendingBump=bump;
 return out;
}
function confirmFence(env){
 const f=env?.producerFence;
 const n=Number(f?._pendingBump||0);
 if(f&&n&&Number.isInteger(f.revision))f.revision+=n;
 // ADR 0238 2.6: the acknowledged renewal's build time is the lease anchor (the stored lease is that time plus CHAIN_LEASE_MS).
 if(f&&n&&Number(f._pendingRenewAtMs)>0)recordLeaseRenewal(f,f._pendingRenewAtMs);
 if(f){f._pendingBump=0;f._pendingRenewAtMs=0;}
}
async function restoreFence(env){
 const f=env?.producerFence;
 if(!f)return;
 f._pendingBump=0;
 if(f.kind!=='chain'||typeof f.programmeRunId!=='string')return;
 try{
  const row=await readChain(env,f.programmeRunId);
  if(row&&Number.isInteger(Number(row.revision)))f.revision=Number(row.revision);
 }catch{/* keep the pre-batch revision */}
}

// The marker route, once. Returns {open:false} below `open` (the caller returns `skipped`), otherwise the generation the batches are fenced with.
async function routeOf(env){
 const route=await writerRoute(env);
 return route.writer==='canonical'?{open:true,generation:route.generation}:{open:false};
}
const SKIPPED=Object.freeze({state:'skipped',reason:'film_person_route_not_open'});

// A failed batch, named from what is stored now. `cause` says which write it was.
async function refuse(env,gate,error,cause,run){
 const message=String(error?.message||error);
 if(/no such table: canonical_producer/i.test(message))return failed('producer_store_missing',error);
 if(/canonical_producer_not_open|canonical_producer_stale_generation/i.test(message))return failed('film_person_fence',error);
 if(/CHECK constraint failed|canonical_producer_|UNIQUE constraint failed|FOREIGN KEY constraint failed/i.test(message)){
  let again;
  try{again=await readAuthority(env);}catch{return failed('producer_marker_unreadable',error);}
  if(again.state!=='open'||again.generation!==gate.generation)return failed('film_person_fence',error);
  // The run row this write was built from: when its revision moved (or the row is gone) the compare-and-set was lost, whatever else the batch held.
  if(run){
   let stored;
   try{stored=await one(database(env),'SELECT revision FROM canonical_producer_run WHERE origin=? AND run_key=?',[run.origin,run.run_key]);}catch{return failed('producer_run_unreadable',error);}
   if(!stored||stored.revision!==run.revision)return failed('producer_cas_lost',error);
  }
  return failed({cas:'producer_cas_lost',slice:'producer_slice_commit_failed',strike:'producer_strike_commit_failed'}[cause]||'producer_cas_lost',error);
 }
 return failed('producer_transport',error);
}
async function commit(env,gate,statements,cause,run){
 const db=database(env);
 if(!db||typeof db.batch!=='function')throw failed('producer_transport');
 if(statements.length>SLICE_STATEMENT_CAP)throw failed('film_person_bounded');
 try{
  await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));
  confirmFence(env);
 }catch(error){
  await restoreFence(env);
  throw await refuse(env,gate,error,cause,run);
 }
}

// ---- reads ----
export async function readRun(env,{origin,runKey}={}){
 if(!ORIGINS.includes(origin)||typeof runKey!=='string'||!runKey)throw invalid();
 try{return (await one(database(env),'SELECT '+RUN_COLUMNS+' FROM canonical_producer_run WHERE origin=? AND run_key=?',[origin,runKey]))||null;}
 catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
// The newest dictionary run (highest seq), or null.
export async function latestDictionaryRun(env){
 try{return (await one(database(env),"SELECT run_key,seq,snapshot_digest,pass_state FROM canonical_producer_run WHERE origin='dictionary' ORDER BY seq DESC LIMIT 1"))||null;}
 catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
// The live result of one unit of a run (at most one by the partial unique index), or null.
export async function liveResult(env,{origin,runKey,kind,unitId}){
 return (await one(database(env),'SELECT '+RESULT_COLUMNS+' FROM canonical_producer_unit_result WHERE origin=? AND run_key=? AND kind=? AND unit_id=? AND state IN ('+LIVE_STATES.map(()=>'?').join(',')+')',[origin,runKey,kind,unitId,...LIVE_STATES]))||null;
}
// Any state of one exact unit key, including pass_no. A lost settle reply reads this attempt, not another pass of the same film.
export async function readResult(env,{origin,runKey,passNo,kind,unitId}){
 if(!ORIGINS.includes(origin)||typeof runKey!=='string'||!Number.isInteger(passNo)||typeof kind!=='string'||typeof unitId!=='string')throw invalid();
 return (await one(database(env),'SELECT '+RESULT_COLUMNS+' FROM canonical_producer_unit_result WHERE origin=? AND run_key=? AND pass_no=? AND kind=? AND unit_id=?',[origin,runKey,passNo,kind,unitId]))||null;
}
// The due LIVE results the retry pass may take: owner `unit`, state open or recoverable, next_attempt_at <= now, ordered by next_attempt_at then key. At most DUE_LIMIT_MAX. Read-only.
// `origin` (S4-4, optional) restricts the selection to ONE origin in SQL, BEFORE the limit: a caller that handles one origin never has its bounded budget filled by rows of the other.
export async function dueResults(env,{now,limit=DUE_LIMIT_MAX,origin,after=null}={}){
 if(typeof now!=='string'||!Number.isFinite(Date.parse(now))||(origin!==undefined&&!ORIGINS.includes(origin)))throw invalid();
 if(after!==null&&(!plain(after)||typeof after.next_attempt_at!=='string'||!ORIGINS.includes(after.origin)||typeof after.run_key!=='string'||!Number.isInteger(after.pass_no)||typeof after.kind!=='string'||typeof after.unit_id!=='string'))throw invalid();
 const cap=Math.min(Math.max(Number(limit)||1,1),DUE_LIMIT_MAX);
 try{
  // ADR 0228 D8/D14: film_identity is owned by identity repair, which Stage 0 does not run. The general retry never takes those rows.
  // `after` is the last key of the previous page, in the same order as the ORDER BY, so a full page of rows this caller skips cannot hide the next one.
  return await many(database(env),"SELECT "+RESULT_COLUMNS+" FROM canonical_producer_unit_result WHERE retry_owner='unit'"+(origin?' AND origin=?':'')+" AND kind<>'film_identity' AND state IN ('open','refused_recoverable') AND next_attempt_at<=?"+(after?' AND (next_attempt_at,origin,run_key,pass_no,kind,unit_id)>(?,?,?,?,?,?)':'')+' ORDER BY next_attempt_at,origin,run_key,pass_no,kind,unit_id LIMIT ?',[...(origin?[origin]:[]),now,...(after?[after.next_attempt_at,after.origin,after.run_key,after.pass_no,after.kind,after.unit_id]:[]),cap]);
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}

// S4-4: the run of origin `epg` that answers for ONE published generation, or null. The generation is the authoritative input; nothing here orders generations or runs by time or by name. When several runs exist for the same generation (distinct events that
// published it), the answer is deterministic: the more advanced state first (passed, which is the only state that holds the applied claim, then passing, stopped, superseded), then the higher revision, then the run key as a last, arbitrary but stable tie-break. Read-only; the input of `canonicalFreshness`.
const LIVE_IN=LIVE_STATES.map(()=>'?').join(',');
const COVERAGE_KINDS=["'film_facts'","'film_identity'"];
const IDENTITY_PHASE_A=["'producer_identity_unresolved'","'producer_identity_ambiguous'","'producer_identity_redirect_chain'"];
// ADR 0228 D6: one global count, the scope of liveMembershipCount plus kind film_identity. Stage M columns are probed inside this statement and read only by the conditional follow-up.
const COVERAGE_COUNT="(SELECT COUNT(*) FROM canonical_producer_unit_result WHERE origin='epg' AND kind IN ("+COVERAGE_KINDS.join(',')+") AND state IN ("+LIVE_IN+"))";
const REPAIR_OF="canonical_producer_unit_result u WHERE u.origin='epg' AND u.kind='film_identity' AND EXISTS (SELECT 1 FROM canonical_producer_run p WHERE p.origin=u.origin AND p.run_key=u.run_key AND p.source_generation=?)";
const RUN_RANK="CASE pass_state WHEN 'passed' THEN 3 WHEN 'passing' THEN 2 WHEN 'stopped' THEN 1 ELSE 0 END";
const RUN_RANK_X=RUN_RANK.replaceAll('pass_state','x.pass_state');
export const countOrNull=value=>{
 if(typeof value==='boolean')return null;
 if(typeof value==='string'&&(value.trim()!==value||!/^\d+$/.test(value)))return null;
 const n=typeof value==='number'?value:typeof value==='string'?Number(value):NaN;
 return Number.isInteger(n)&&n>=0?n:null;
};
const COLUMN_PRESENT=name=>"(SELECT instr(IFNULL((SELECT sql FROM sqlite_master WHERE type='table' AND name='canonical_producer_unit_result'),''),'"+name+"')>0)";
export function unitResultColumnProbe(name){
 if(name!=='resolved_target'&&name!=='repair_outcome_id')throw invalid();
 return COLUMN_PRESENT(name);
}
export async function epgRunForGeneration(env,{sourceGeneration,coverage=false,columns=null}={}){
 if(typeof sourceGeneration!=='string'||!sourceGeneration||typeof coverage!=='boolean')throw invalid();
 const target=columns?.target===true,outcome=columns?.outcome===true;
 if(columns!==null&&(typeof columns!=='object'||columns.target!==true&&columns.target!==false||columns.outcome!==true&&columns.outcome!==false))throw invalid();
 // With coverage, the statement always returns one row. Stage M film and unannounced counts are scalar subqueries of THIS statement, and only when the caller already knows those columns exist (ADR 0228 D6: no extra round trip).
 const films=target?"(SELECT COUNT(DISTINCT u.resolved_target) FROM "+REPAIR_OF+" AND u.state='settled' AND u.settled_by='prerequisite_resolved' AND u.resolved_target IS NOT NULL)":'NULL';
 const here=outcome?"(SELECT COUNT(*) FROM "+REPAIR_OF+" AND u.state='settled' AND u.settled_by='prerequisite_resolved' AND u.repair_outcome_id IS NULL)":'NULL';
 const older=outcome?"(SELECT COUNT(*) FROM canonical_producer_unit_result u WHERE u.origin='epg' AND u.kind='film_identity' AND u.state='settled' AND u.settled_by='prerequisite_resolved' AND u.repair_outcome_id IS NULL AND NOT EXISTS (SELECT 1 FROM canonical_producer_run p WHERE p.origin=u.origin AND p.run_key=u.run_key AND p.source_generation=?))":'NULL';
 const sql=coverage
  ?"SELECT r."+RUN_COLUMNS.split(',').join(',r.')+","+COVERAGE_COUNT+" AS live_coverage,(SELECT COUNT(*) FROM "+REPAIR_OF+" AND u.state IN ("+LIVE_IN+")) AS repair_open,(SELECT COUNT(*) FROM "+REPAIR_OF+" AND u.state IN ("+LIVE_IN+") AND u.code IN ("+IDENTITY_PHASE_A.join(',')+")) AS repair_phase_a,(SELECT MIN(u.created_at) FROM "+REPAIR_OF+" AND u.state IN ("+LIVE_IN+")) AS repair_oldest,(SELECT MAX(u.settled_at) FROM "+REPAIR_OF+" AND u.state='settled' AND u.settled_by='prerequisite_resolved') AS repair_settled,(SELECT COUNT(*) FROM "+REPAIR_OF+" AND u.state='settled' AND u.settled_by='prerequisite_resolved') AS recovered_sources,"+films+" AS recovered_films,"+here+" AS unannounced,"+older+" AS unannounced_older FROM (SELECT 1) LEFT JOIN canonical_producer_run r ON r.rowid=(SELECT x.rowid FROM canonical_producer_run x WHERE x.origin='epg' AND x.source_generation=? ORDER BY "+RUN_RANK_X+" DESC,x.revision DESC,x.run_key ASC LIMIT 1)"
  :"SELECT "+RUN_COLUMNS+" FROM canonical_producer_run WHERE origin='epg' AND source_generation=? ORDER BY "+RUN_RANK+" DESC,revision DESC,run_key ASC LIMIT 1";
 const binds=coverage?[...LIVE_STATES,sourceGeneration,...LIVE_STATES,sourceGeneration,...LIVE_STATES,sourceGeneration,...LIVE_STATES,sourceGeneration,sourceGeneration,...(target?[sourceGeneration]:[]),...(outcome?[sourceGeneration,sourceGeneration]:[]),sourceGeneration]:[sourceGeneration];
 try{
  const row=await one(database(env),sql,binds);
  if(!row)return null;
  if(!coverage)return row;
  const facts={liveCoverage:countOrNull(row.live_coverage),repairOpen:countOrNull(row.repair_open),repairPhaseA:countOrNull(row.repair_phase_a),repairOldest:row.repair_oldest??null,repairSettled:row.repair_settled??null,recoveredSources:countOrNull(row.recovered_sources),recoveredFilms:countOrNull(row.recovered_films),unannounced:countOrNull(row.unannounced),unannouncedOlder:countOrNull(row.unannounced_older)};
  if(!row.run_key)return {run:null,...facts};
  const {live_coverage,repair_open,repair_phase_a,repair_oldest,repair_settled,recovered_sources,recovered_films,unannounced,unannounced_older,...run}=row;
  return {run,...facts};
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
// ADR 0228 D17. One extra read, and only when the Stage M columns are present (SQLite rejects a statement that names a missing column).
// Distinct films need resolved_target; settled-but-not-announced needs repair_outcome_id. Absent columns stay unknown (null), never a guessed 0.
export async function repairSettlementFigures(env,{sourceGeneration,hasTarget,hasOutcome}={}){
 if(typeof sourceGeneration!=='string'||!sourceGeneration||hasTarget!==true&&hasOutcome!==true)return {recoveredFilms:null,unannounced:null,unannouncedOlder:null};
 const films=hasTarget?"(SELECT COUNT(DISTINCT u.resolved_target) FROM "+REPAIR_OF+" AND u.state='settled' AND u.settled_by='prerequisite_resolved' AND u.resolved_target IS NOT NULL)":'NULL';
 const here=hasOutcome?"(SELECT COUNT(*) FROM "+REPAIR_OF+" AND u.state='settled' AND u.settled_by='prerequisite_resolved' AND u.repair_outcome_id IS NULL)":'NULL';
 const older=hasOutcome?"(SELECT COUNT(*) FROM canonical_producer_unit_result u WHERE u.origin='epg' AND u.kind='film_identity' AND u.state='settled' AND u.settled_by='prerequisite_resolved' AND u.repair_outcome_id IS NULL AND NOT EXISTS (SELECT 1 FROM canonical_producer_run p WHERE p.origin=u.origin AND p.run_key=u.run_key AND p.source_generation=?))":'NULL';
 const binds=[...(hasTarget?[sourceGeneration]:[]),...(hasOutcome?[sourceGeneration]:[]),...(hasOutcome?[sourceGeneration]:[])];
 try{
  const row=await one(database(env),'SELECT '+films+' AS recovered_films,'+here+' AS unannounced,'+older+' AS unannounced_older',binds);
  return {recoveredFilms:countOrNull(row?.recovered_films),unannounced:countOrNull(row?.unannounced),unannouncedOlder:countOrNull(row?.unannounced_older)};
 }catch(error){
  if(/no such column/i.test(String(error?.message)))return {recoveredFilms:null,unannounced:null,unannouncedOlder:null};
  throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);
 }
}
// S4-4: the LIVE results of origin `epg` that belong to OTHER runs than `runKey` and are owned by the unit (a receipt-owned row settles by evidence), one keyset page at a time in key order: the input of the cross-run supersession a completed pass performs.
// `after` is the key of the last row of the previous page ({run_key, pass_no, kind, unit_id}) or null. Each row carries `run_source_generation`, the published generation of the run it belongs to: the store does NOT say which run is earlier (the order of generations is not
// a property of a string or of a creation time), the caller proves it. Read-only; at most 100 rows.
export async function earlierLiveResults(env,{runKey,after=null,limit=50}={}){
 if(typeof runKey!=='string'||!runKey||!Number.isInteger(limit)||limit<1||limit>100)throw invalid();
 if(after!==null&&(!plain(after)||typeof after.run_key!=='string'||!Number.isInteger(after.pass_no)||typeof after.kind!=='string'||typeof after.unit_id!=='string'))throw invalid();
 try{
  return await many(database(env),"SELECT "+RESULT_COLUMNS+",(SELECT p.source_generation FROM canonical_producer_run p WHERE p.origin=canonical_producer_unit_result.origin AND p.run_key=canonical_producer_unit_result.run_key) AS run_source_generation FROM canonical_producer_unit_result WHERE origin='epg' AND run_key<>? AND retry_owner='unit' AND state IN ("+LIVE_STATES.map(()=>'?').join(',')+')'+(after?' AND (run_key,pass_no,kind,unit_id)>(?,?,?,?)':'')+' ORDER BY run_key,pass_no,kind,unit_id LIMIT ?',
   [runKey,...LIVE_STATES,...(after?[after.run_key,after.pass_no,after.kind,after.unit_id]:[]),limit]);
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
// S4-4: the LIVE results of ONE run (any pass, any owner), one keyset page of at most `limit` rows in key order (`after` is the key {pass_no, kind, unit_id} of the last row of the previous page): what a pass has to settle when it re-observes a unit it already recorded a failure for. Read-only.
export async function liveRunResults(env,{origin,runKey,after=null,limit=200}={}){
 if(!ORIGINS.includes(origin)||typeof runKey!=='string'||!runKey||!Number.isInteger(limit)||limit<1||limit>500)throw invalid();
 if(after!==null&&(!plain(after)||!Number.isInteger(after.pass_no)||typeof after.kind!=='string'||typeof after.unit_id!=='string'))throw invalid();
 try{
  return await many(database(env),"SELECT "+RESULT_COLUMNS+" FROM canonical_producer_unit_result WHERE origin=? AND run_key=? AND state IN ("+LIVE_STATES.map(()=>'?').join(',')+')'+(after?' AND (pass_no,kind,unit_id)>(?,?,?)':'')+' ORDER BY pass_no,kind,unit_id LIMIT ?',[origin,runKey,...LIVE_STATES,...(after?[after.pass_no,after.kind,after.unit_id]:[]),limit]);
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
// S4-4: the number of LIVE membership-affecting results (kind `film_facts`, origin `epg`, any run): the third input of `canonicalFreshness` and the `open_at_completion` of a pass. Read-only.
export async function liveRunFilmFactsCount(env,{runKey}={}){
 if(typeof runKey!=='string'||!runKey)throw invalid();
 try{
  const row=await one(database(env),"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE origin='epg' AND run_key=? AND kind='film_facts' AND state IN ("+LIVE_IN+')',[runKey,...LIVE_STATES]);
  return Number(row?.n??0);
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
export async function liveMembershipCount(env){
 try{
  const row=await one(database(env),"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE origin='epg' AND kind='film_facts' AND state IN ("+LIVE_IN+')',[...LIVE_STATES]);
  return Number(row?.n??0);
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
// ADR 0228 D6 / AIR-708: the one coverage predicate. film_facts keeps its meaning in liveMembershipCount; this count adds live film_identity and is what freshness, the Footer and the Monitor read.
export async function liveCoverageObligations(env){
 try{
  const row=await one(database(env),'SELECT '+COVERAGE_COUNT+' AS n',[...LIVE_STATES]);
  return countOrNull(row?.n);
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}
// ADR 0266: live film_identity rows of one run (the repair-lite owner). Stage 0 dueResults still skip this kind.
export async function liveFilmIdentityResults(env,{runKey,limit=200}={}){
 if(typeof runKey!=='string'||!runKey||!Number.isInteger(limit)||limit<1||limit>500)throw invalid();
 try{
  return await many(database(env),'SELECT '+RESULT_COLUMNS+' FROM canonical_producer_unit_result WHERE origin=? AND run_key=? AND kind=? AND state IN ('+LIVE_IN+') ORDER BY pass_no,unit_id LIMIT ?',['epg',runKey,'film_identity',...LIVE_STATES,limit]);
 }catch(error){throw /no such table/i.test(String(error?.message))?failed('producer_store_missing',error):failed('producer_run_unreadable',error);}
}

// ---- run lifecycle ----
const INSERT_EPG="INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,revision,created_at,updated_at) VALUES ('epg',?,?,1,?,?,?,'passing',?,1,?,?) ON CONFLICT(origin,run_key) DO NOTHING";
// Create or resume the run of one EPG event. input: {runKey (the EPG event id), sourceGeneration (the published generation the plan was built from), planVersion?, fingerprint, units (the ORDERED entries the fingerprint covers), at}.
// Returns {state:'skipped'} below `open`, else {state:'created'|'resume'|'replay', run, startIndex}. A fingerprint that differs from the stored one is ONE compare-and-set (pass_no + 1, the new fingerprint, cursor and strike cleared); a run whose pass
// already completed with an applied claim is never replayed (`producer_cas_lost`: the claim belongs to the plan it was completed for).
export async function openEpgRun(env,{runKey,sourceGeneration,planVersion=PRODUCER_PLAN_VERSION,fingerprint,units,at}={}){
 if(typeof runKey!=='string'||!runKey||runKey.length>160||typeof sourceGeneration!=='string'||!sourceGeneration||sourceGeneration.length>200||!DIGEST.test(fingerprint||'')||!Array.isArray(units)||typeof at!=='string'||!Number.isInteger(planVersion)||planVersion<1)throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 await commit(env,gate,[fence(gate),...producerExtras(env,gate,{at}),[INSERT_EPG,[runKey,sourceGeneration,planVersion,fingerprint,units.length,gate.generation,at,at]]],'cas');
 const stored=await readRun(env,{origin:'epg',runKey});
 if(!stored)throw failed('producer_run_unreadable');
 // The source generation is part of the run identity (ADR 0128): an existing run of this event that was planned for another generation is never resumed or replayed (the claim written at pass completion would name the wrong generation).
 if(stored.source_generation!==sourceGeneration)throw failed('producer_source_generation_mismatch');
 const created=stored.revision===1&&stored.created_at===at&&stored.fingerprint===fingerprint&&stored.pass_no===1&&stored.cursor_id===null;
 const decision=resumeDecision({stored,fingerprint,units});
 if(decision.action==='resume')return {state:created?'created':'resume',run:stored,startIndex:decision.startIndex};
 if(stored.applied_generation!==null)throw failed('producer_cas_lost');
 await commit(env,gate,[
  fence(gate),...producerExtras(env,gate,{at}),casRun(stored),
  ["UPDATE canonical_producer_run SET pass_no=?,fingerprint=?,plan_version=?,unit_count=?,cursor_kind=NULL,cursor_id=NULL,strike_kind=NULL,strike_id=NULL,strike_digest=NULL,strike_class=NULL,strike_count=0,pass_state='passing',stopped_by=NULL,revision=revision+1,updated_at=? WHERE origin='epg' AND run_key=? AND revision=?",[decision.pass_no,fingerprint,planVersion,units.length,at,runKey,stored.revision]],
  changesOne(),
 ],'cas',stored);
 return {state:'replay',run:await readRun(env,{origin:'epg',runKey}),startIndex:0};
}

// The dictionary version: reuse the latest run when its snapshot digest is equal, else mint seq = latest + 1 in ONE guarded INSERT (the trigger and the unique (origin, seq) index refuse a gap, a duplicate and an equal-digest mint). A lost race re-reads
// and decides again (at most twice). input: {snapshotDigest, planVersion?, fingerprint, unitCount, at}. Returns {state:'skipped'} below `open`, else {state:'reuse'|'minted', run}. The previous run is marked `superseded` in the same batch.
export async function mintDictionaryRun(env,{snapshotDigest,planVersion=PRODUCER_PLAN_VERSION,fingerprint,unitCount,at}={}){
 if(!DIGEST.test(snapshotDigest||'')||!DIGEST.test(fingerprint||'')||!Number.isInteger(unitCount)||unitCount<0||typeof at!=='string'||!Number.isInteger(planVersion)||planVersion<1)throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 for(let attempt=0;attempt<3;attempt++){
  const latest=await latestDictionaryRun(env);
  const verdict=mintDictionaryVersion({latest:latest&&{seq:latest.seq,run_key:latest.run_key,snapshot_digest:latest.snapshot_digest},snapshotDigest});
  if(verdict.action==='reuse')return {state:'reuse',run:await readRun(env,{origin:'dictionary',runKey:verdict.run_key})};
  const statements=[fence(gate)];
  if(verdict.supersedes)statements.push(["UPDATE canonical_producer_run SET pass_state='superseded',revision=revision+1,updated_at=? WHERE origin='dictionary' AND run_key=? AND pass_state<>'superseded'",[at,verdict.supersedes]]);
  statements.push(["INSERT INTO canonical_producer_run (origin,run_key,seq,prev_seq,snapshot_digest,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,revision,created_at,updated_at) VALUES ('dictionary',?,?,?,?,1,?,?,?,'passing',?,1,?,?)",[verdict.run_key,verdict.seq,verdict.prev_seq,snapshotDigest,planVersion,fingerprint,unitCount,gate.generation,at,at]]);
  try{await commit(env,gate,statements,'cas');}
  catch(error){
   // A lost race (the version was minted by another planner between the read and the INSERT): read again and decide again. Any other failure propagates.
   if(error?.code==='producer_cas_lost'&&attempt<2)continue;
   throw error;
  }
  return {state:'minted',run:await readRun(env,{origin:'dictionary',runKey:verdict.run_key})};
 }
 throw failed('producer_cas_lost');
}

// ---- strike, slice, completion, stop ----
const STRIKE_SET='strike_kind=?,strike_id=?,strike_digest=?,strike_class=?,strike_count=?';
const strikeParams=strike=>[strike.strike_kind??null,strike.strike_id??null,strike.strike_digest??null,strike.strike_class??null,strike.strike_count??0];
// A strike-eligible failure of a unit, recorded ONLY in the strike columns (the cursor does not move). `next` is the `run` of `strikeStep(...)` with action 'strike'.
export async function commitStrike(env,{run,next,at}={}){
 if(!plain(run)||!plain(next)||!Number.isInteger(next.strike_count)||next.strike_count<1||next.strike_count>2||typeof at!=='string')throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 await commit(env,gate,[fence(gate),...producerExtras(env,gate,{at,renew:true}),casRun(run),
  ['UPDATE canonical_producer_run SET '+STRIKE_SET+',revision=revision+1,updated_at=? WHERE origin=? AND run_key=? AND revision=?',[...strikeParams(next),at,run.origin,run.run_key,run.revision]],changesOne()],'strike',run);
 return {state:'committed',run:await readRun(env,{origin:run.origin,runKey:run.run_key})};
}

const resultInsert=row=>['INSERT INTO canonical_producer_unit_result ('+RESULT_COLUMNS+') VALUES ('+RESULT_COLUMNS.split(',').map(()=>'?').join(',')+')',RESULT_COLUMNS.split(',').map(column=>row[column]??null)];
function resultStatements(write){
 const out=[];
 if(write.supersede){
  const {key,patch}=write.supersede;
  out.push(["UPDATE canonical_producer_unit_result SET state=?,settled_by=?,settled_at=?,updated_at=?,next_attempt_at=NULL WHERE origin=? AND run_key=? AND pass_no=? AND kind=? AND unit_id=? AND state IN ("+LIVE_STATES.map(()=>'?').join(',')+')',[patch.state,patch.settled_by,patch.settled_at,patch.updated_at,key.origin,key.run_key,key.pass_no,key.kind,key.unit_id,...LIVE_STATES]],changesOne());
 }
 if(write.insert)out.push(resultInsert(write.insert));
 if(write.update){
  const {key,patch}=write.update;
  out.push(['UPDATE canonical_producer_unit_result SET state=?,code=?,attempts=?,prereq_stamp=?,next_attempt_at=?,updated_at=? WHERE origin=? AND run_key=? AND pass_no=? AND kind=? AND unit_id=? AND state IN ('+LIVE_STATES.map(()=>'?').join(',')+')',[patch.state,patch.code,patch.attempts,patch.prereq_stamp??null,patch.next_attempt_at??null,patch.updated_at,key.origin,key.run_key,key.pass_no,key.kind,key.unit_id,...LIVE_STATES]],changesOne());
 }
 return out;
}
// THE SLICE COMMIT (decision 5): one batch. run: the stored run row read for this slice; next: {cursor_kind, cursor_id, strike_kind?, strike_id?, strike_digest?, strike_class?, strike_count?} the new cursor and strike columns (the `run` of the `strikeStep`
// outcomes, folded over the slice); writes: the outputs of `failureWrite` ({insert}|{update}|{supersede,insert}|{none}); counts: {applied, noop, kept, failed}. A slice with no durable outcome is refused (the cursor only advances).
export async function commitSlice(env,{run,next,writes=[],counts={},at,alongside=[]}={}){
 if(!plain(run)||!plain(next)||typeof next.cursor_kind!=='string'||typeof next.cursor_id!=='string'||!Array.isArray(writes)||!Array.isArray(alongside)||typeof at!=='string')throw invalid();
 const delta={applied:0,noop:0,kept:0,failed:0,...counts};
 for(const value of Object.values(delta))if(!Number.isInteger(value)||value<0)throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 const statements=[fence(gate),...producerExtras(env,gate,{at,renew:true}),casRun(run)];
 for(const write of writes){
  if(!plain(write))throw invalid();
  for(const statement of resultStatements(write))statements.push(statement);
 }
 for(const statement of alongside){
  if(!Array.isArray(statement)||typeof statement[0]!=='string'||!Array.isArray(statement[1]))throw invalid();
  statements.push(statement);
 }
 const strike=next.strike_count===undefined?{...NO_STRIKE}:next;
 statements.push(['UPDATE canonical_producer_run SET cursor_kind=?,cursor_id=?,'+STRIKE_SET+',n_applied=n_applied+?,n_noop=n_noop+?,n_kept=n_kept+?,n_failed=n_failed+?,revision=revision+1,updated_at=? WHERE origin=? AND run_key=? AND revision=?',
  [next.cursor_kind,next.cursor_id,...strikeParams(strike),delta.applied,delta.noop,delta.kept,delta.failed,at,run.origin,run.run_key,run.revision]],changesOne());
 await commit(env,gate,statements,'slice',run);
 return {state:'committed',run:await readRun(env,{origin:run.origin,runKey:run.run_key})};
}

// The pass-complete commit: the ONLY writer of `applied_generation` (an EPG run: equal to its `source_generation`) with `pass_state='passed'`, `open_at_completion` (the number of live membership-affecting results) and the completion time.
// With a chain GATE this is the SAME batch as owner_state='complete' (ADR 0141 I-11).
export async function commitPassComplete(env,{run,openAtCompletion,at}={}){
 if(!plain(run)||run.origin!=='epg'||typeof run.source_generation!=='string'||!Number.isInteger(openAtCompletion)||openAtCompletion<0||typeof at!=='string')throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 await commit(env,gate,[fence(gate),...producerExtras(env,gate,{at,renew:true,complete:true}),casRun(run),
  ["UPDATE canonical_producer_run SET pass_state='passed',applied_generation=source_generation,open_at_completion=?,completed_at=?,stopped_by=NULL,revision=revision+1,updated_at=? WHERE origin=? AND run_key=? AND revision=?",[openAtCompletion,at,at,run.origin,run.run_key,run.revision]],changesOne(),
  // ADR 0208: the `passed` outcome row LAST, after the chain completion (producerExtras) and this run update with their assertions, so it reads both as written.
  ...(env?.producerFence?.kind==='chain'?passedOutcomeStatements(env.producerFence,at,typeof admittedPubMode==='function'?await admittedPubMode(env):null,env.producerFence.outcomeProvenance===true):[])],'slice',run);
 return {state:'committed',run:await readRun(env,{origin:run.origin,runKey:run.run_key})};
}

// A systemic stop: where it stopped and why, with NO strike column and NO cursor touched.
export async function commitStop(env,{run,stoppedBy,at}={}){
 if(!plain(run)||typeof stoppedBy!=='string'||!/^[a-z][a-z_0-9]{0,79}$/.test(stoppedBy)||typeof at!=='string')throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 await commit(env,gate,[fence(gate),...producerExtras(env,gate,{at,ownerOnly:true}),casRun(run),
  ["UPDATE canonical_producer_run SET pass_state='stopped',stopped_by=?,revision=revision+1,updated_at=? WHERE origin=? AND run_key=? AND revision=?",[stoppedBy,at,run.origin,run.run_key,run.revision]],changesOne()],'slice',run);
 return {state:'committed',run:await readRun(env,{origin:run.origin,runKey:run.run_key})};
}

// ---- result settle ----
// The terminal settle of ONE live result, compare-and-set on its state and attempts (a row another path moved is refused, `producer_cas_lost`). state: settled | superseded | abandoned.
export async function settleResult(env,{row,state,settledBy,at,asserts=[]}={}){
 if(!plain(row)||!TERMINAL_STATES.includes(state)||!canTransition(row.state,state)||typeof settledBy!=='string'||!/^[a-z][a-z_0-9]{0,63}$/.test(settledBy)||typeof at!=='string')throw invalid();
 if(!Array.isArray(asserts)||asserts.length>12||asserts.some(guard=>!guard||typeof guard.sql!=='string'||!guard.sql||!Array.isArray(guard.params)))throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 const key=keyOfRow(row);
 await commit(env,gate,[fence(gate),...producerExtras(env,gate,{at}),...asserts.map(guard=>[assertSql(guard.sql),guard.params]),
  ["UPDATE canonical_producer_unit_result SET state=?,settled_by=?,settled_at=?,updated_at=?,next_attempt_at=NULL WHERE origin=? AND run_key=? AND pass_no=? AND kind=? AND unit_id=? AND state=? AND attempts=?",[state,settledBy,at,at,key.origin,key.run_key,key.pass_no,key.kind,key.unit_id,row.state,row.attempts]],changesOne()],'cas');
 return {state:'committed'};
}

// S4-4: the in-place move of ONE live result (a reclassification or a deferred schedule), compare-and-set on its state and attempts; the identity columns and the owner never change. `patch` is the patch of `afterRetry` ('update') or
// `retryDecision` ('defer'); a terminal state goes through `settleResult`. Returns {state:'committed'} or {state:'skipped'} below `open`; a row another path moved is `producer_cas_lost`.
const PATCH_KEYS=['state','code','attempts','prereq_stamp','next_attempt_at','updated_at'];
export async function updateResult(env,{row,patch,at}={}){
 if(!plain(row)||!LIVE_STATES.includes(row.state)||!plain(patch)||typeof at!=='string'||Object.keys(patch).some(key=>!PATCH_KEYS.includes(key)))throw invalid();
 const next={...row,...patch};
 if(!LIVE_STATES.includes(next.state)||!Number.isInteger(next.attempts)||next.attempts<row.attempts)throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 const key=keyOfRow(row);
 await commit(env,gate,[fence(gate),...producerExtras(env,gate,{at}),
  ['UPDATE canonical_producer_unit_result SET state=?,code=?,attempts=?,prereq_stamp=?,next_attempt_at=?,updated_at=? WHERE origin=? AND run_key=? AND pass_no=? AND kind=? AND unit_id=? AND attempts=? AND state=?',
   [next.state,next.code,next.attempts,next.prereq_stamp??null,next.next_attempt_at??null,patch.updated_at??at,key.origin,key.run_key,key.pass_no,key.kind,key.unit_id,row.attempts,row.state]],changesOne()],'cas');
 return {state:'committed'};
}

// S4-4: a stopped pass that a later step takes over is `passing` again (a strike or slice write on a `stopped` row is refused by the SQL trigger, which keeps a stop from touching a strike). ONE compare-and-set that touches only the state and
// `stopped_by`: no cursor, no strike column, no count. A run that is not `stopped` is refused (`film_person_invalid`: the caller reads the run first).
export async function commitResume(env,{run,at}={}){
 if(!plain(run)||run.pass_state!=='stopped'||typeof at!=='string')throw invalid();
 const gate=await routeOf(env);
 if(!gate.open)return SKIPPED;
 await commit(env,gate,[fence(gate),...producerExtras(env,gate,{at}),casRun(run),
  ["UPDATE canonical_producer_run SET pass_state='passing',stopped_by=NULL,revision=revision+1,updated_at=? WHERE origin=? AND run_key=? AND revision=? AND pass_state='stopped'",[at,run.origin,run.run_key,run.revision]],changesOne()],'slice',run);
 return {state:'committed',run:await readRun(env,{origin:run.origin,runKey:run.run_key})};
}
