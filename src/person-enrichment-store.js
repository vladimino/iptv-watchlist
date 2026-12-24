// AIR-756 (ADR 0236 section 5-7). The STORAGE side of Person Enrichment inside the existing Catalog Enrichment: the typed Person signals of the shared inbox, their guarded consumption, the bootstrap page, the indexed
// due selection and the guarded outcome of one unit of work. Inert while the `person` scope row is off; its callers are the Person lane of the drain and the Person executor. Every function reads the `person` scope row first; a missing, inactive or disabled scope means no effect.
// Writes touch only `enrichment_signal`, `person_enrichment_state` and the scope cursor; the canonical name write is the producer's, through the existing fenced Person writers.
import {database,failed,many,one} from './film-person-authority.js';
import {controlGuard,leaseGuard as drainLeaseGuard,personLeaseGuard as leaseGuard} from './catalog-enrichment-plan.js';

export const KINDS=Object.freeze(['person_admitted','person_changed']);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const instant=value=>{if(typeof value!=='string'||!ISO.test(value))throw failed('film_person_invalid');return value;};
const db=env=>{const handle=database(env);if(!handle)throw failed('film_person_unavailable');return handle;};
const absent=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));
const batch=async(env,statements)=>{const handle=db(env);try{return await handle.batch(statements.map(([sql,params])=>handle.prepare(sql).bind(...params)));}catch(error){throw failed('film_person_unavailable',error);}};
export const WORK_SOURCES=Object.freeze(['tmdb','wikidata']);

// -> {activated, enabled, bootstrapState, cursor, cutoffAt}; an absent row or table reads as off.
export async function readScope(env){
 try{
  const row=await one(db(env),"SELECT activated,enabled,bootstrap_state,bootstrap_cursor,cutoff_at,(SELECT outcome FROM projection_run WHERE projection='person_enrichment_executor') AS owner FROM catalog_enrichment_scope WHERE scope='person'");
  if(!row)return {present:false,activated:0,enabled:0,bootstrapState:'none',cursor:null,cutoffAt:null};
  return {present:true,activated:Number(row.activated),enabled:Number(row.enabled),bootstrapState:row.bootstrap_state,cursor:row.bootstrap_cursor??null,cutoffAt:row.cutoff_at??null,...(row.owner==='executor'?{executor:true}:{})};
 }catch(error){if(absent(error))return {present:false,activated:0,enabled:0,bootstrapState:'none',cursor:null,cutoffAt:null};throw failed('film_person_unavailable',error);}
}
const SCOPE_ON="EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope='person' AND activated=1 AND enabled=1)";
const PERSON_LIVE=id=>({sql:'EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)',params:[id,id]});

// ---- the inbox ----
export function emitStatement({kind,subject,cause=null,at}){
 instant(at);
 if(!KINDS.includes(kind)||typeof subject!=='string'||!subject)throw failed('film_person_invalid');
 return ["INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_ref,armed_at,attempts) VALUES (?,?,'','',1,0,'pending',?,?,0) ON CONFLICT (kind,subject,source,part) DO UPDATE SET version=version+1,state='pending',cause_ref=excluded.cause_ref,armed_at=excluded.armed_at,attempts=0,last_error=NULL,retry_at=NULL",[kind,subject,cause,at]];
}
// A pending signal of a merged-away Person is never runnable (the pick above and the guard below refuse a redirected subject), so it would stay pending for ever and every pick would walk it. Close exactly the observed version,
// only while the Person is still redirected, the control is at the plan's generation, the lease is live and the scope is on. The survivor is re-armed by its own writers; an undo of the merge re-emits through the 0065 `person_record` trigger. -> closed
export async function mootSignals(env,{generation,leaseId,now,limit=50}){
 instant(now);
 const rows=await many(db(env),`SELECT s.kind,s.subject,s.version FROM enrichment_signal s WHERE s.kind IN ('person_admitted','person_changed') AND s.state='pending' AND s.acked_version<s.version AND ${SCOPE_ON} AND EXISTS (SELECT 1 FROM person_redirect r WHERE r.from_id=s.subject) LIMIT ?`,[limit]);
 if(!rows.length)return 0;
 const control=controlGuard(generation),lease=leaseGuard(leaseId,now);
 const done=await batch(env,rows.map(row=>ackStatement({signal:{kind:row.kind,subject:row.subject,version:Number(row.version)},guard:{sql:`${control.sql} AND ${lease.sql} AND ${SCOPE_ON} AND EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)`,params:[...control.params,...lease.params,row.subject]}})));
 return done.reduce((sum,result)=>sum+(Number(result?.meta?.changes)>0?1:0),0);
}
// The runnable Person signals: pending, newer than acked, not backed off, scope on, the Person exists and is not retired. Decided in SQL before the window.
export async function runnableSignals(env,{now,limit=50}){
 instant(now);
 const rows=await many(db(env),`SELECT s.kind,s.subject,s.version,s.cause_ref FROM enrichment_signal s WHERE s.kind IN ('person_admitted','person_changed') AND s.state='pending' AND s.acked_version<s.version AND (s.retry_at IS NULL OR s.retry_at<=?) AND ${SCOPE_ON} AND EXISTS (SELECT 1 FROM person p WHERE p.id=s.subject) AND NOT EXISTS (SELECT 1 FROM person_redirect r WHERE r.from_id=s.subject) ORDER BY s.armed_at,s.subject LIMIT ?`,[now,limit]);
 return rows.map(row=>({kind:row.kind,subject:row.subject,source:'',part:'',version:Number(row.version),cause:row.cause_ref??null}));
}
export function consumeGuard({signal,generation,leaseId,now}){
 const control=controlGuard(generation),lease=leaseGuard(leaseId,now),live=PERSON_LIVE(signal.subject);
 return {sql:`(EXISTS (SELECT 1 FROM enrichment_signal WHERE kind=? AND subject=? AND source='' AND part='' AND state='pending' AND version=? AND acked_version<?) AND ${control.sql} AND ${lease.sql} AND ${SCOPE_ON} AND ${live.sql})`,params:[signal.kind,signal.subject,signal.version,signal.version,...control.params,...lease.params,...live.params]};
}
// admitted: the Person row (active, check_membership) and the work rows; changed: the Person's epochs and the reopening of finished work. The acknowledgement is last with the SAME guard.
export function effectStatements({signal,guard,at,cohort}){
 const G=guard.sql,P=()=>[...guard.params],id=signal.subject;
 const out=[[`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) SELECT ?,'person','*','active','check_membership',?,?,? WHERE ${G}`,[id,cohort,at,at,...P()]]];
 for(const source of WORK_SOURCES)out.push([`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) SELECT ?,'name',?,'due','new_person',?,?,? WHERE ${G}`,[id,source,cohort,at,at,...P()]]);
 // AIR-757 (ADR 0236 section 8): the portrait part is its own work rows on the same admission, one per source, independent of the name rows.
 for(const source of WORK_SOURCES)out.push([`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) SELECT ?,'portrait',?,'due','new_person',?,?,? WHERE ${G}`,[id,source,cohort,at,at,...P()]]);
 if(signal.kind==='person_changed'){
  out.push([`UPDATE person_enrichment_state SET plan_epoch=plan_epoch+1,status='active',reason='check_membership',updated_at=? WHERE person_id=? AND part='person' AND ${G}`,[at,id,...P()]]);
  // a Person admitted before the portrait part existed gains its rows here, guarded by the same statement guard, before the reopen below
  for(const source of WORK_SOURCES)out.push([`INSERT OR IGNORE INTO person_enrichment_state (person_id,part,source,status,reason,cohort,due_since,updated_at) SELECT ?,'portrait',?,'due','causal_rearm',?,?,? WHERE ${G}`,[id,source,cohort,at,at,...P()]]);
  // EVERY work row is reopened and its refresh epoch moves, including a row that is already due (an in-flight plan must fail its outcome) and a not_applicable row (a new key may now apply)
  out.push([`UPDATE person_enrichment_state SET cohort='new',refresh_epoch=refresh_epoch+1,status='due',reason='causal_rearm',failures=0,retry_at=NULL,recheck_at=NULL,due_since=?,updated_at=? WHERE person_id=? AND part<>'person' AND status IN ('due','complete','complete_with_gaps','deferred_repair','needs_attention','not_applicable') AND ${G}`,[at,at,id,...P()]]);
 }
 return out;
}
export function ackStatement({signal,guard}){
 return ["UPDATE enrichment_signal SET acked_version=?,state='consumed',attempts=0,last_error=NULL,retry_at=NULL WHERE kind=? AND subject=? AND source='' AND part='' AND version=? AND acked_version<? AND "+guard.sql,[signal.version,signal.kind,signal.subject,signal.version,signal.version,...guard.params]];
}
export async function consumeSignal(env,{signal,generation,leaseId,now,cohort='history'}){
 instant(now);
 if(!KINDS.includes(signal.kind))return {consumed:false,reason:'bad_kind'};
 const seen=await one(db(env),"SELECT acked_version FROM enrichment_signal WHERE kind=? AND subject=? AND source='' AND part=''",[signal.kind,signal.subject]);
 if(seen&&Number(seen.acked_version)>=signal.version)return {consumed:false,reason:'already_consumed'};
 const guard=consumeGuard({signal,generation,leaseId,now});
 try{await batch(env,[...effectStatements({signal,guard,at:now,cohort}),ackStatement({signal,guard})]);}
 catch{return {consumed:false,reason:'batch_failed'};}
 const row=await one(db(env),"SELECT acked_version FROM enrichment_signal WHERE kind=? AND subject=? AND source='' AND part=''",[signal.kind,signal.subject]);
 return Number(row?.acked_version)>=signal.version?{consumed:true}:{consumed:false,reason:'guarded_out'};
}

// ---- the bootstrap: one keyset page over `person` by id; each Person becomes a person_admitted signal (history cohort until its credits say live) ----
export async function bootstrapPage(env,{generation,leaseId,now,limit=200}){
 instant(now);
 const scope=await readScope(env);
 if(!scope.activated||!scope.enabled||scope.bootstrapState==='done')return {advanced:false,reason:scope.bootstrapState==='done'?'done':'scope_off'};
 const ids=(await many(db(env),'SELECT id FROM person WHERE id>? ORDER BY id LIMIT ?',[scope.cursor??'',limit])).map(row=>row.id);
 const control=controlGuard(generation),lease=drainLeaseGuard(leaseId,now);
 const G=`${control.sql} AND ${lease.sql} AND ${SCOPE_ON}`,gp=[...control.params,...lease.params];
 const statements=ids.map(id=>{const [sql,params]=emitStatement({kind:'person_admitted',subject:id,cause:'bootstrap',at:now});
  return [sql.replace(' VALUES (?,?,\'\',\'\',1,0,\'pending\',?,?,0)',' SELECT ?,?,\'\',\'\',1,0,\'pending\',?,?,0 WHERE '+G),[...params,...gp]];});
 const done=ids.length<limit;
 statements.push([`UPDATE catalog_enrichment_scope SET bootstrap_cursor=?,bootstrap_state=? WHERE scope='person' AND ${G}`,[ids.length?ids[ids.length-1]:scope.cursor,done?'done':'running',...gp]]);
 await batch(env,statements);
 // advanced means the cursor or the state really moved; a zero-effect guarded batch (stale generation, lost lease) reports it did not
 const after=await readScope(env);
 const moved=after.cursor!==scope.cursor||after.bootstrapState!==scope.bootstrapState;
 return moved?{advanced:true,count:ids.length,done}:{advanced:false,reason:'guarded_out'};
}

// ---- the indexed due selection of one cohort, keyset paged ----
// `aiOn` says whether an AI runner is configured: an `ai` row is the AI step's own retry state and is dispatched ONLY to that step, so with no runner it is never selected (nothing of the lane is runnable for it).
const workOf=row=>({personId:row.person_id,part:row.part,source:row.source,status:row.status,cohort:row.cohort,planEpoch:Number(row.plan_epoch),parentEpoch:row.parent_epoch===null||row.parent_epoch===undefined?null:Number(row.parent_epoch),sourceVersion:row.source_version??null,refreshEpoch:Number(row.refresh_epoch),revision:Number(row.revision),failures:Number(row.failures),retryAt:row.retry_at??null,dueSince:row.due_since,cursor:[row.retry_at??'',row.due_since,row.person_id,row.part,row.source]});
export async function dueWork(env,{now,cohort,after=null,limit=50,aiOn=false}){
 instant(now);
 const k=after||['','','','',''];
 const rows=await many(db(env),`SELECT person_id,part,source,status,cohort,plan_epoch,refresh_epoch,revision,failures,retry_at,due_since,source_version,(SELECT plan_epoch FROM person_enrichment_state p WHERE p.person_id=person_enrichment_state.person_id AND p.part='person') AS parent_epoch FROM person_enrichment_state WHERE cohort=? AND part<>'person' AND status IN ('due','deferred_repair') AND COALESCE(retry_at,'')<=? AND ${SCOPE_ON}${aiOn?'':" AND source<>'ai'"} AND (COALESCE(retry_at,''),due_since,person_id,part,source)>(?,?,?,?,?) ORDER BY COALESCE(retry_at,''),due_since,person_id,part,source LIMIT ?`,[cohort,now,...k,limit]);
 return rows.map(workOf);
}
// ---- AIR-1003: the dictionary-era Persons the O5 demotion re-armed, served ahead of the rest of Person history ----
// Their inventory is the inbox itself (`person_changed` with cause `dictionary_demotion`, emitted only for a Person without an external name), so no schema or stored marker is needed. The read is a range of the inbox's primary
// key over `person_changed` only (never the bootstrap `person_admitted` backlog); every later read is keyed by the ids it returned.
export const DEMOTED_CAUSE='dictionary_demotion';
export const DEMOTED_LIMIT=2000;
export const DEMOTED_IDS_SQL="SELECT subject FROM enrichment_signal INDEXED BY sqlite_autoindex_enrichment_signal_1 WHERE kind='person_changed' AND cause_ref=? ORDER BY subject LIMIT ?";
export async function demotedIds(env){
 return (await many(db(env),DEMOTED_IDS_SQL,[DEMOTED_CAUSE,DEMOTED_LIMIT])).map(row=>row.subject);
}
// The pending signals of those Persons, the admission before the change. A Person with ANY pending signal refuses every unit outcome (`PENDING_CAUSE`), so their bootstrap admission must not wait behind the backlog either.
export const DEMOTED_SIGNALS_SQL=`SELECT s.kind,s.subject,s.version,s.cause_ref FROM json_each(?) j CROSS JOIN enrichment_signal s ON s.kind IN ('person_admitted','person_changed') AND s.subject=j.value AND s.source='' AND s.part='' WHERE s.state='pending' AND s.acked_version<s.version AND (s.retry_at IS NULL OR s.retry_at<=?) AND ${SCOPE_ON} AND EXISTS (SELECT 1 FROM person p WHERE p.id=s.subject) AND NOT EXISTS (SELECT 1 FROM person_redirect r WHERE r.from_id=s.subject) ORDER BY s.subject,s.kind LIMIT ?`;
export async function demotedSignals(env,{ids,now,limit}){
 instant(now);
 if(!ids.length)return [];
 const rows=await many(db(env),DEMOTED_SIGNALS_SQL,[JSON.stringify(ids),now,limit]);
 return rows.map(row=>({kind:row.kind,subject:row.subject,source:'',part:'',version:Number(row.version),cause:row.cause_ref??null}));
}
// The due NAME work of those Persons that still have no external name: the external lookups and, with a runner (`aiOn`), the AI step's own retry rows. An AI retry waits for its Person's lookups exactly as the AI page does (it
// would only be refused as `lookups_unanswered`). Lookups come before AI rows. `retry_at` paces a recorded failure (a thrown runner records none; the drain then stops AI for the step). Portraits keep the ordinary order.
export const DEMOTED_WORK_SQL=`SELECT w.person_id,w.part,w.source,w.status,w.cohort,w.plan_epoch,w.refresh_epoch,w.revision,w.failures,w.retry_at,w.due_since,w.source_version,(SELECT plan_epoch FROM person_enrichment_state p WHERE p.person_id=w.person_id AND p.part='person') AS parent_epoch FROM json_each(?) j CROSS JOIN person_enrichment_state w ON w.person_id=j.value AND w.part='name' WHERE w.source IN ('ai','tmdb','wikidata') AND w.status IN ('due','deferred_repair') AND COALESCE(w.retry_at,'')<=? AND ${SCOPE_ON} AND (w.source<>'ai' OR (?=1 AND NOT EXISTS (SELECT 1 FROM person_enrichment_state k WHERE k.person_id=w.person_id AND k.part='name' AND k.source IN ('tmdb','wikidata') AND k.status IN ('due','deferred_repair','needs_attention')))) AND NOT EXISTS (SELECT 1 FROM person_localization_source l WHERE l.person_id=w.person_id AND l.source IN ('tmdb','wikidata')) AND NOT EXISTS (SELECT 1 FROM enrichment_signal g INDEXED BY sqlite_autoindex_enrichment_signal_1 WHERE g.kind IN ('person_admitted','person_changed') AND g.subject=w.person_id AND g.state='pending' AND g.acked_version<g.version) ORDER BY w.source='ai',w.person_id,w.source LIMIT ?`;
export async function demotedWork(env,{ids,now,limit,aiOn=false}){
 instant(now);
 if(!ids.length)return [];
 return (await many(db(env),DEMOTED_WORK_SQL,[JSON.stringify(ids),now,aiOn?1:0,limit])).map(workOf);
}
// ---- the guarded outcome of one work row ----
// The row still has the epochs and the revision that were planned, the PARENT Person epoch is the one the plan saw, no causal signal for the Person is pending (a change that was armed but not yet consumed already makes
// the plan stale), the lease and control still hold and the Person is not retired. `outcomeStatement` is a builder: an atomic writer port includes this exact statement in the SAME batch as its effect.
// outcome: {status, reason?, noFailure? (a wait that costs no failure: a cooldown skip), failureClass?, failureSignature?, retryAt?, recheckAt?, sourceVersion?, digest?, codeVersion?, gaps?}
// AIR-1003: the pending-signal guard is a primary-key seek by (kind, subject). Without the hint the planner takes `enrichment_signal_by_state` and reads every pending signal, the whole bootstrap backlog, on each outcome and recheck.
const PENDING_CAUSE="NOT EXISTS (SELECT 1 FROM enrichment_signal g INDEXED BY sqlite_autoindex_enrichment_signal_1 WHERE g.kind IN ('person_admitted','person_changed') AND g.subject=? AND g.state='pending' AND g.acked_version<g.version)";
// The canonical Person revision the unit read (a guard of its own, beside the parent epoch): a change of ONLY the canonical revision after the plan refuses the statement. Optional: absent, no clause.
const PERSON_REVISION="COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=?),0)=?";
const revisionGuard=(personId,personRevision)=>personRevision===undefined?{sql:'',params:[]}:{sql:' AND '+PERSON_REVISION,params:[personId,personRevision]};
const PARENT_EPOCH="COALESCE((SELECT plan_epoch FROM person_enrichment_state p WHERE p.person_id=? AND p.part='person'),-1)=?";
export function outcomeStatement({work,outcome,generation,leaseId,now,personRevision}){
 instant(now);
 const at_=revisionGuard(work.personId,personRevision);
 const control=controlGuard(generation),lease=leaseGuard(leaseId,now),live=PERSON_LIVE(work.personId);
 const failed_=outcome.status==='deferred_repair'||outcome.status==='needs_attention'||outcome.status==='due';
 const transport=outcome.failureClass==='transport';
 const sql=`UPDATE person_enrichment_state SET status=?,reason=?,failure_class=?,failure_signature=?,failures=?,transport_streak=?,retry_at=?,recheck_at=?,source_version=?,response_digest=?,code_version=?,gaps_json=?,revision=revision+1,updated_at=? WHERE person_id=? AND part=? AND source=? AND plan_epoch=? AND refresh_epoch=? AND revision=? AND ${PARENT_EPOCH} AND ${PENDING_CAUSE} AND ${control.sql} AND ${lease.sql} AND ${SCOPE_ON} AND ${live.sql}${at_.sql}`;
 const params=[outcome.status,outcome.reason??null,failed_?outcome.failureClass??null:null,failed_?outcome.failureSignature??null:null,failed_?work.failures+(outcome.noFailure?0:1):0,transport?work.failures+1:0,outcome.retryAt??null,outcome.recheckAt??null,outcome.sourceVersion??null,outcome.digest??null,outcome.codeVersion??null,outcome.gaps?JSON.stringify(outcome.gaps):null,now,work.personId,work.part,work.source,work.planEpoch,work.refreshEpoch,work.revision,work.personId,work.parentEpoch??-1,work.personId,...control.params,...lease.params,...live.params,...at_.params];
 return [sql,params];
}
export async function recordOutcome(env,{work,outcome,generation,leaseId,now}){
 const [sql,params]=outcomeStatement({work,outcome,generation,leaseId,now});
 // RETURNING says whether THIS call moved the row: a replay at the old revision matches nothing and must not read as recorded.
 let moved;
 try{moved=await db(env).prepare(sql+' RETURNING revision').bind(...params).first();}catch(error){throw failed('film_person_unavailable',error);}
 return moved?{recorded:true}:{recorded:false,reason:'guarded_out'};
}
// The durable outcome of ONE Workers AI item (the `name`/`ai` row is created on first use). `work` carries the parent epoch the plan saw; the same guards as every other outcome.
// The AI row of one Person, as the caller read it: {revision, status, sourceVersion, planEpoch, failures, attempts, broken} or null.
// `attempts` (AIR-1003) counts the readable model answers for `sourceVersion`, kept as `attempts:N` in `gaps_json`: unlike `failures` it survives a causal re-arm, and rows written before it read as 0. `broken` counts, the same way, the broken answers to requests for this Person alone.
const countOf=(row,name)=>Number(new RegExp('"'+name+':(\\d+)"').exec(row.gaps_json||'')?.[1]||0);
export async function readAiState(env,personId){
 const row=await one(db(env),"SELECT revision,status,source_version,plan_epoch,failures,gaps_json FROM person_enrichment_state WHERE person_id=? AND part='name' AND source='ai'",[personId]);
 return row?{revision:Number(row.revision),status:row.status,sourceVersion:row.source_version??null,planEpoch:Number(row.plan_epoch),failures:Number(row.failures),attempts:countOf(row,'attempts'),broken:countOf(row,'broken')}:null;
}
// A TERMINAL answer only: a due / deferred_repair row is a failed attempt, never an answer, so it never suppresses a retry.
export const answeredDigestOf=row=>row&&(row.status==='complete'||row.status==='complete_with_gaps')?row.sourceVersion:null;
// One per-item conditional outcome (accepted / null / retry). `expectedRevision` is the AI row revision the caller read (null = the row must not exist yet): a late or replayed response of an older attempt no longer
// matches and writes nothing. A terminal answer for the SAME input is never downgraded to a retry, whatever the revision.
export function aiOutcomeStatement({personId,parentEpoch,planEpoch,outcome,generation,leaseId,now,cohort='history',expectedRevision,personRevision}){
 instant(now);
 const at_=revisionGuard(personId,personRevision);
 const control=controlGuard(generation),lease=leaseGuard(leaseId,now),live=PERSON_LIVE(personId);
 if(expectedRevision!==null&&!Number.isInteger(expectedRevision))throw failed('film_person_invalid');
 const row=expectedRevision===null?"NOT EXISTS (SELECT 1 FROM person_enrichment_state WHERE person_id=? AND part='name' AND source='ai')":"EXISTS (SELECT 1 FROM person_enrichment_state WHERE person_id=? AND part='name' AND source='ai' AND revision=?)";
 const guard=`${PARENT_EPOCH} AND ${PENDING_CAUSE} AND ${control.sql} AND ${lease.sql} AND ${SCOPE_ON} AND ${live.sql} AND ${row}${at_.sql}`;
 const gp=[personId,parentEpoch??-1,personId,...control.params,...lease.params,...live.params,personId,...(expectedRevision===null?[]:[expectedRevision]),...at_.params];
 const failed_=outcome.status==='due'||outcome.status==='deferred_repair';
 return [`INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,plan_epoch,failures,failure_class,failure_signature,retry_at,source_version,code_version,gaps_json,due_since,updated_at) SELECT ?,'name','ai',?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard} ON CONFLICT (person_id,part,source) DO UPDATE SET status=excluded.status,reason=excluded.reason,plan_epoch=excluded.plan_epoch,failures=CASE WHEN excluded.status IN ('due','deferred_repair') THEN person_enrichment_state.failures+1 ELSE 0 END,failure_class=excluded.failure_class,failure_signature=excluded.failure_signature,retry_at=excluded.retry_at,source_version=excluded.source_version,code_version=excluded.code_version,gaps_json=excluded.gaps_json,revision=person_enrichment_state.revision+1,updated_at=excluded.updated_at WHERE person_enrichment_state.plan_epoch<=excluded.plan_epoch AND NOT (person_enrichment_state.status IN ('complete','complete_with_gaps') AND person_enrichment_state.source_version IS excluded.source_version AND excluded.status NOT IN ('complete','complete_with_gaps'))`,
  [personId,outcome.status,outcome.reason??null,cohort,planEpoch??0,failed_?1:0,failed_?outcome.failureClass??null:null,failed_?outcome.failureSignature??null:null,outcome.retryAt??null,outcome.sourceVersion??null,outcome.codeVersion??null,outcome.gaps?JSON.stringify(outcome.gaps):null,now,now,...gp]];
}
// Runs ONE builder statement and says whether it changed a row (the guards matched).
export async function runStatement(env,[sql,params]){
 // RETURNING makes "a row changed" observable on every D1 implementation (a statement whose guards fail returns no row)
 let row;
 try{row=await db(env).prepare(sql+' RETURNING person_id').bind(...params).first();}catch(error){throw failed('film_person_unavailable',error);}
 return Boolean(row);
}
const PENDING_CAUSE_ROW="NOT EXISTS (SELECT 1 FROM enrichment_signal g INDEXED BY sqlite_autoindex_enrichment_signal_1 WHERE g.kind IN ('person_admitted','person_changed') AND g.subject=person_enrichment_state.person_id AND g.state='pending' AND g.acked_version<g.version)";
// ---- recheck, wake and runnable proof (the durable time-based reopen of a finished unit and the parked/idle verdicts of the shared drain) ----
// A finished unit whose `recheck_at` has passed is reopened by ONE guarded statement (a refresh epoch moves, so an in-flight plan of the old attempt fails its outcome); the same guards as every outcome.
export async function rearmRechecks(env,{generation,leaseId,now,limit=50}){
 instant(now);
 const control=controlGuard(generation),lease=leaseGuard(leaseId,now);
 const sql=`UPDATE person_enrichment_state SET refresh_epoch=refresh_epoch+1,status='due',reason='recheck',failures=0,retry_at=NULL,recheck_at=NULL,due_since=?,updated_at=? WHERE rowid IN (SELECT rowid FROM person_enrichment_state WHERE part<>'person' AND status IN ('complete','complete_with_gaps') AND recheck_at IS NOT NULL AND recheck_at<=? ORDER BY recheck_at LIMIT ?) AND ${PENDING_CAUSE_ROW} AND ${control.sql} AND ${lease.sql} AND ${SCOPE_ON} RETURNING person_id`;
 try{return (await db(env).prepare(sql).bind(now,now,now,limit,...control.params,...lease.params).all()).results?.length??0;}catch(error){throw failed('film_person_unavailable',error);}
}
// The earliest future time something of the Person lane becomes runnable (a backed-off retry or a recheck), or null. Scope off: null.
export async function nextWake(env,{now,aiOn=false}){
 instant(now);
 try{
 if((await readScope(env)).executor)return null;
 const row=await one(db(env),`SELECT MIN(t) AS at FROM (SELECT MIN(retry_at) AS t FROM person_enrichment_state WHERE part<>'person'${aiOn?'':" AND source<>'ai'"} AND status IN ('due','deferred_repair') AND retry_at>? UNION ALL SELECT MIN(recheck_at) FROM person_enrichment_state WHERE part<>'person' AND status IN ('complete','complete_with_gaps') AND recheck_at>?) WHERE ${SCOPE_ON}`,[now,now]);
 return row?.at??null;
 }catch(error){if(absent(error))return null;throw error;}
}
// Is anything of the lane runnable now (a signal, a due unit or a reopen)? Used by the drain's runnable proof.
export async function hasRunnable(env,{now,aiOn=false}){
 instant(now);
 try{
 if((await readScope(env)).executor)return false;
 if((await runnableSignals(env,{now,limit:1})).length)return true;
 const row=await one(db(env),`SELECT 1 AS found WHERE ${SCOPE_ON} AND (EXISTS (SELECT 1 FROM person_enrichment_state WHERE part<>'person'${aiOn?'':" AND source<>'ai'"} AND status IN ('due','deferred_repair') AND COALESCE(retry_at,'')<=?) OR EXISTS (SELECT 1 FROM person_enrichment_state WHERE part<>'person' AND status IN ('complete','complete_with_gaps') AND recheck_at IS NOT NULL AND recheck_at<=?))`,[now,now]);
 return Boolean(row);
 }catch(error){if(absent(error))return false;throw error;}
}
// ---- metrics: coverage, retries, backlog per cohort and status ----
// `metrics` reads the whole state table, so the drain runs it at most about once an hour across all instances. The time of the last CLAIMED measurement is one row of the existing `projection_run` table (no schema change; older
// code never reads it). One conditional statement claims the hour BEFORE the read, so two instances never both measure, and a measurement that fails, is replayed or loses its reply waits for the next hour.
export const METRICS_PROJECTION='person_enrichment_metrics';
export const METRICS_INTERVAL_MS=3600000;
export async function claimMetrics(env,{now}){
 instant(now);
 const before=new Date(Date.parse(now)-METRICS_INTERVAL_MS).toISOString();
 const reply=await db(env).prepare("INSERT INTO projection_run (projection,summary_json) VALUES (?,?) ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json WHERE COALESCE(CASE WHEN json_valid(projection_run.summary_json) THEN json_extract(projection_run.summary_json,'$.claimedAt') END,'')<=? RETURNING projection").bind(METRICS_PROJECTION,JSON.stringify({claimedAt:now}),before).all();
 return reply?.results?.length===1;
}
// AIR-1003: where the Workers AI page walk stands, per page kind `{ordinary, demoted}`: `after` (a person id, or null = the head), `asked` (the pass from the head has asked the model) and `restUntil` (no new pass
// before it, set when a whole pass asked nothing). Without it every drain step restarted at the head. One `projection_run` row of its own, not the run record: the record is rebuilt by kick, park and retire, and no
// migration is needed. Older code never reads it. A missing or unreadable body is the head.
export const AI_CURSOR_PROJECTION='person_enrichment_ai_cursor';
export const AI_REST_MS=3600000;
export async function readAiCursor(env){
 const row=await one(db(env),'SELECT summary_json FROM projection_run WHERE projection=?',[AI_CURSOR_PROJECTION]);
 let stored=null;
 try{stored=JSON.parse(row?.summary_json??'null');}catch{stored=null;}
 const text=value=>typeof value==='string'&&value?value:null;
 const walk=value=>({after:text(value?.after),asked:value?.asked===true,restUntil:text(value?.restUntil)});
 return {ordinary:walk(stored?.ordinary),demoted:walk(stored?.demoted)};
}
export async function writeAiCursor(env,cursor){
 await db(env).prepare('INSERT INTO projection_run (projection,summary_json) VALUES (?,?) ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json').bind(AI_CURSOR_PROJECTION,JSON.stringify(cursor)).run();
}
export async function metrics(env){
 const rows=await many(db(env),"SELECT cohort,part,source,status,COUNT(*) n,SUM(failures) retries,SUM(CASE WHEN failures>0 THEN 1 ELSE 0 END) failed_rows FROM person_enrichment_state WHERE part<>'person' GROUP BY cohort,part,source,status ORDER BY cohort,part,source,status",[]);
 const backlog=rows.filter(row=>row.status==='due'||row.status==='deferred_repair').reduce((sum,row)=>sum+Number(row.n),0);
 const complete=rows.filter(row=>row.status==='complete'||row.status==='complete_with_gaps').reduce((sum,row)=>sum+Number(row.n),0);
 const total=rows.reduce((sum,row)=>sum+Number(row.n),0);
 // AIR-757 (ADR 0236 section 8): portrait coverage at TWO labelled levels, never conflated. `portrait` is the EFFECTIVE coverage the ADR asks
 // for: one class per Person that has any portrait source row - present if any row is present, else unusable if any row is unusable, else absent
 // (classified through the rows' membership copy, no second store; Persons with no portrait row at all are not counted in any class). `sources` is
 // the raw source-row count by status, kept separately because one Person legitimately holds several rows. `failing` counts the backed-off portrait
 // WORK ROWS (rows with failures>0, a conditional count - never the whole cohort/source/status group and never an effective-Person figure). A schema without the portrait table (before the staged schema is applied) reads as all-zero, the proven inert state.
 let portrait = {present: 0, absent: 0, unusable: 0, failing: 0};
 let sources = {present: 0, absent: 0, unusable: 0};
 try {
  for (const row of await many(db(env), 'SELECT status,COUNT(*) n FROM person_portrait_source GROUP BY status', [])) sources[row.status] = Number(row.n);
  for (const row of await many(db(env), `SELECT cls,COUNT(*) n FROM (SELECT person_id,CASE WHEN EXISTS (SELECT 1 FROM person_portrait_source p WHERE p.person_id=q.person_id AND p.status='present') THEN 'present' WHEN EXISTS (SELECT 1 FROM person_portrait_source p WHERE p.person_id=q.person_id AND p.status='unusable') THEN 'unusable' ELSE 'absent' END AS cls FROM (SELECT DISTINCT person_id FROM person_portrait_source) q) GROUP BY cls`, [])) portrait[row.cls] = Number(row.n);
 } catch (error) { if (!absent(error)) throw error; }
 portrait.failing = rows.filter(row => row.part === 'portrait' && (row.status === 'due' || row.status === 'deferred_repair') && Number(row.failed_rows) > 0).reduce((sum, row) => sum + Number(row.failed_rows), 0);
 return {rows: rows.map(row => ({cohort: row.cohort, part: row.part, source: row.source, status: row.status, count: Number(row.n), retries: Number(row.retries || 0)})), backlog, complete, total, coverage: total ? complete / total : 0, portrait, portraitSources: sources};
}
