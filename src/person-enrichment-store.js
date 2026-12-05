// AIR-756 (ADR 0236 section 5-7). The STORAGE side of Person Enrichment inside the existing Catalog Enrichment: the typed Person signals of the shared inbox, their guarded consumption, the bootstrap page, the indexed
// due selection and the guarded outcome of one unit of work. DORMANT: nothing in the Worker imports this module. Every function reads the `person` scope row first; a missing, inactive or disabled scope means no effect.
// Writes touch only `enrichment_signal`, `person_enrichment_state` and the scope cursor; the canonical name write is the producer's, through the existing fenced Person writers.
import {database,failed,many,one} from './film-person-authority.js';
import {controlGuard,leaseGuard} from './catalog-enrichment-plan.js';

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
  const row=await one(db(env),"SELECT activated,enabled,bootstrap_state,bootstrap_cursor,cutoff_at FROM catalog_enrichment_scope WHERE scope='person'");
  if(!row)return {present:false,activated:0,enabled:0,bootstrapState:'none',cursor:null,cutoffAt:null};
  return {present:true,activated:Number(row.activated),enabled:Number(row.enabled),bootstrapState:row.bootstrap_state,cursor:row.bootstrap_cursor??null,cutoffAt:row.cutoff_at??null};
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
 if(signal.kind==='person_changed'){
  out.push([`UPDATE person_enrichment_state SET plan_epoch=plan_epoch+1,status='active',reason='check_membership',updated_at=? WHERE person_id=? AND part='person' AND ${G}`,[at,id,...P()]]);
  out.push([`UPDATE person_enrichment_state SET refresh_epoch=refresh_epoch+1,status='due',failures=0,retry_at=NULL,recheck_at=NULL,due_since=?,updated_at=? WHERE person_id=? AND part<>'person' AND status IN ('complete','complete_with_gaps','deferred_repair','needs_attention') AND ${G}`,[at,at,id,...P()]]);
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
 const control=controlGuard(generation),lease=leaseGuard(leaseId,now);
 const G=`${control.sql} AND ${lease.sql} AND ${SCOPE_ON}`,gp=[...control.params,...lease.params];
 const statements=ids.map(id=>{const [sql,params]=emitStatement({kind:'person_admitted',subject:id,cause:'bootstrap',at:now});
  return [sql.replace(' VALUES (?,?,\'\',\'\',1,0,\'pending\',?,?,0)',' SELECT ?,?,\'\',\'\',1,0,\'pending\',?,?,0 WHERE '+G),[...params,...gp]];});
 const done=ids.length<limit;
 statements.push([`UPDATE catalog_enrichment_scope SET bootstrap_cursor=?,bootstrap_state=? WHERE scope='person' AND ${G}`,[ids.length?ids[ids.length-1]:scope.cursor,done?'done':'running',...gp]]);
 await batch(env,statements);
 return {advanced:true,count:ids.length,done};
}

// ---- the indexed due selection of one cohort, keyset paged ----
export async function dueWork(env,{now,cohort,after=null,limit=50}){
 instant(now);
 const k=after||['','','','',''];
 const rows=await many(db(env),`SELECT person_id,part,source,status,cohort,plan_epoch,refresh_epoch,revision,failures,retry_at,due_since FROM person_enrichment_state WHERE cohort=? AND part<>'person' AND status IN ('due','deferred_repair') AND COALESCE(retry_at,'')<=? AND ${SCOPE_ON} AND (COALESCE(retry_at,''),due_since,person_id,part,source)>(?,?,?,?,?) ORDER BY COALESCE(retry_at,''),due_since,person_id,part,source LIMIT ?`,[cohort,now,...k,limit]);
 return rows.map(row=>({personId:row.person_id,part:row.part,source:row.source,status:row.status,cohort:row.cohort,planEpoch:Number(row.plan_epoch),refreshEpoch:Number(row.refresh_epoch),revision:Number(row.revision),failures:Number(row.failures),retryAt:row.retry_at??null,dueSince:row.due_since,cursor:[row.retry_at??'',row.due_since,row.person_id,row.part,row.source]}));
}
// ---- the guarded outcome of one work row: the row still has the epochs and the revision that were planned, the lease and control still hold, the Person is not retired ----
// outcome: {status:'complete'|'complete_with_gaps'|'not_applicable'|'needs_attention'|'deferred_repair'|'due', failureClass?, failureSignature?, retryAt?, recheckAt?, sourceVersion?, digest?, codeVersion?, gaps?}
export async function recordOutcome(env,{work,outcome,generation,leaseId,now}){
 instant(now);
 const control=controlGuard(generation),lease=leaseGuard(leaseId,now),live=PERSON_LIVE(work.personId);
 const failed_=outcome.status==='deferred_repair'||outcome.status==='needs_attention'||outcome.status==='due';
 const transport=outcome.failureClass==='transport';
 const sql=`UPDATE person_enrichment_state SET status=?,reason=?,failure_class=?,failure_signature=?,failures=?,transport_streak=?,retry_at=?,recheck_at=?,source_version=?,response_digest=?,code_version=?,gaps_json=?,revision=revision+1,updated_at=? WHERE person_id=? AND part=? AND source=? AND plan_epoch=? AND refresh_epoch=? AND revision=? AND ${control.sql} AND ${lease.sql} AND ${SCOPE_ON} AND ${live.sql}`;
 const params=[outcome.status,outcome.reason??null,failed_?outcome.failureClass??null:null,failed_?outcome.failureSignature??null:null,failed_?work.failures+1:0,transport?work.failures+1:0,outcome.retryAt??null,outcome.recheckAt??null,outcome.sourceVersion??null,outcome.digest??null,outcome.codeVersion??null,outcome.gaps?JSON.stringify(outcome.gaps):null,now,work.personId,work.part,work.source,work.planEpoch,work.refreshEpoch,work.revision,...control.params,...lease.params,...live.params];
 // RETURNING says whether THIS call moved the row: a replay at the old revision matches nothing and must not read as recorded.
 let moved;
 try{moved=await db(env).prepare(sql+' RETURNING revision').bind(...params).first();}catch(error){throw failed('film_person_unavailable',error);}
 return moved?{recorded:true}:{recorded:false,reason:'guarded_out'};
}
// ---- metrics: coverage, retries, backlog per cohort and status ----
export async function metrics(env){
 const rows=await many(db(env),"SELECT cohort,part,source,status,COUNT(*) n,SUM(failures) retries FROM person_enrichment_state WHERE part<>'person' GROUP BY cohort,part,source,status ORDER BY cohort,part,source,status",[]);
 const backlog=rows.filter(row=>row.status==='due'||row.status==='deferred_repair').reduce((sum,row)=>sum+Number(row.n),0);
 const complete=rows.filter(row=>row.status==='complete'||row.status==='complete_with_gaps').reduce((sum,row)=>sum+Number(row.n),0);
 const total=rows.reduce((sum,row)=>sum+Number(row.n),0);
 return {rows:rows.map(row=>({cohort:row.cohort,part:row.part,source:row.source,status:row.status,count:Number(row.n),retries:Number(row.retries||0)})),backlog,complete,total,coverage:total?complete/total:0};
}
