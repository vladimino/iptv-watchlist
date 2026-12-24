// ADR 0246 Stage C Worker seam. Before any recorded C flip every function returns not-handled and the
// document path is unchanged. After the flip, open-at-generation is the I5b row path. A recorded flip that
// is not open fails closed and does not fall back to documents. The Worker must not write a fenced C
// document once the flip is recorded.
import {database} from './film-person-authority.js';
import {reasonKind} from './letterboxd-identity.js';

const STAGE_SQL="SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='C'";
const RUN_KEY='letterboxd/ratings/run.json';
const EXECUTOR_KEY='letterboxd/ratings/executor.json';
const ORCH_KEY='letterboxd/ratings/orchestration.json';
const MIGRATION_KEY='letterboxd/ratings/migration.json';
const DIARY_KEY='letterboxd/facts/scans/diary-identity.json';
const MANIFEST_KEY='letterboxd/imports/documents-manifest.json';
const RATED=/^letterboxd\/imports\/([0-9a-f]{64})\/rated-candidates\.json$/;
const INTENT=/^letterboxd\/imports\/([0-9a-f]{64})\/chunks\/(\d{1,6})\.intent\.json$/;
const RECEIPT=/^letterboxd\/imports\/([0-9a-f]{64})\/chunks\/(\d{1,6})\.receipt\.json$/;
const CHUNK_CANDIDATES=/^letterboxd\/imports\/[0-9a-f]{64}\/chunks\/\d{1,6}\.candidates\.json$/;
const RUN_COLS='run_id,trigger,state,phase,epoch,lease_step,lease_expires_at,publication_mode,diary_pages_read,checkpoint_diary_next_page,checkpoint_diary_mode,outcome,cause,interrupted_phase,isolation_json,last_error_at,last_error_phase,last_error_message,started_at,updated_at,finished_at,closed_at,rev';
const ENTRY_COLS='lid,slug,tmdb,reason,class,attempts,streak,queued_at,next_attempt_at,last_attempt_at,route,requeued_by,requeued_at,requeued_why,check_id,reservation_check_id,reservation_until,rev,updated_at';
const WORKING_MAX=1500000;
// AIR-1007 (staged carrier personal-stage-c-fields.sql). Without the columns every read and write here is the form without them.
const CANDIDATE_WIDE='unified_proof_json,scheme,source_retry_at,evidence_due,pending_evidence_json,retry_of,retried_at,reasons_json';
const DIARY_WIDE='intent_tmdb,evidence_due,pending_evidence_json,admission_envelope_json,lid_proof_digest';
const EVIDENCE_MAX=16000,PROOF_MAX=4000,REASONS_MAX=1000;
const TMDB_ID=/^[1-9][0-9]{0,11}$/,HEX64=/^[0-9a-f]{64}$/;
const STAGE_OPEN="EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='open' AND generation=flip_generation)";

// The condition a fact batch asserts over one candidate row (`lidOnlyRowFence`, accepted by personal-guards.js): the revision the attempt read, with Stage C open.
const CANDIDATE_ROW_CONDITION="EXISTS (SELECT 1 FROM personal_rated_candidate WHERE archive_sha256=? AND code=? AND rev=?) AND EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='open' AND generation=flip_generation)";
function failed(code,cause){const error=new Error(code);error.code=code;if(cause)error.cause=cause;return error;}
function clone(value){return value==null?value:JSON.parse(JSON.stringify(value));}
function iso24(value){
 if(value==null||value==='')return null;
 if(typeof value!=='string')return null;
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))return value;
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value))return value.replace(/Z$/,'.000Z');
 const ms=Date.parse(value);return Number.isFinite(ms)?new Date(ms).toISOString():null;
}
async function digest(text){
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
 return [...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
async function one(db,sql,params=[]){return (await db.prepare(sql).bind(...params).first())??null;}
async function many(db,sql,params=[]){return (await db.prepare(sql).bind(...params).all()).results||[];}
async function fenced(db,statements){
 if(typeof db.batch!=='function')throw failed('ratings_domain_unavailable');
 if(statements.some(([,params])=>params.length>100))throw failed('ratings_domain_unavailable');
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));}
 catch(error){
  const message=String(error?.message||error);
  if(/CHECK constraint failed/i.test(message))throw failed('ratings_domain_fence',error);
  throw failed('ratings_domain_unavailable',error);
 }
}

export function isStageCKey(key,admission=false){
 if(typeof key!=='string')return false;
 if(admission===true)return key===MANIFEST_KEY||RATED.test(key)||INTENT.test(key)||RECEIPT.test(key)||CHUNK_CANDIDATES.test(key);
 return key===RUN_KEY||key===EXECUTOR_KEY||key===ORCH_KEY||key===MIGRATION_KEY||key===DIARY_KEY;
}

export async function stageCMarker(env){
 const db=database(env);
 if(!db)return {authority:'legacy',reason:'no_database'};
 try{
  const row=await one(db,STAGE_SQL);
  if(!row||row.flip==null)return {authority:'legacy'};
  if(row.state==='open'&&Number(row.generation)===Number(row.flip))return {authority:'d1',generation:Number(row.generation)};
  return {authority:'unavailable',reason:'stage_not_open'};
 }catch(error){
  if(/no such table/i.test(String(error?.message||error)))return {authority:'legacy'};
  return {authority:'unavailable',reason:'stage_unreadable'};
 }
}

// ADR 0246 G5: a recorded Stage C flip retires ratings_document and the R2 control/registry/actual.json fallbacks.
// `legacy` (no flip) keeps those paths; `d1` and `unavailable` do not.
export async function stageCDocumentsRetired(env){
 const marker=await stageCMarker(env);
 return marker.authority!=='legacy';
}

function parseJson(text){
 if(text==null||text==='')return null;
 try{return JSON.parse(text);}catch(error){throw failed('ratings_domain_unavailable',error);}
}

function overlayRun(row,working){
 const base=working&&typeof working==='object'&&!Array.isArray(working)?clone(working):{};
 base.schemaVersion=base.schemaVersion??1;
 base.runId=row.run_id;
 if(row.trigger)base.trigger=row.trigger;
 base.state=row.state;
 base.phase=row.phase==='done'?(base.phase&&base.phase!=='done'?base.phase:row.phase):row.phase;
 base.lease={step:row.lease_step,expiresAt:row.lease_expires_at};
 if(row.publication_mode===2)base.publicationMode=2;
 base.checkpoint={...(base.checkpoint&&typeof base.checkpoint==='object'?base.checkpoint:{}),diaryPagesRead:Number(row.diary_pages_read)||0,diaryNextPage:row.checkpoint_diary_next_page,diaryMode:row.checkpoint_diary_mode||base.checkpoint?.diaryMode||'incremental'};
 base.outcome=row.outcome;
 base.cause=row.cause;
 base.interruptedPhase=row.interrupted_phase;
 base.isolation=row.isolation_json?parseJson(row.isolation_json):null;
 if(row.last_error_at)base.lastError={at:row.last_error_at,phase:row.last_error_phase,message:row.last_error_message};
 base.startedAt=row.started_at;
 base.updatedAt=row.updated_at;
 base.finishedAt=row.finished_at;
 base.closedAt=row.closed_at;
 return base;
}

async function workingColumn(db){
 try{await one(db,'SELECT working_json FROM personal_sync_run LIMIT 1');return true;}
 catch(error){
  if(/no such column/i.test(String(error?.message||error)))return false;
  throw failed('ratings_domain_unavailable',error);
 }
}

async function wideColumns(db,table,columns){
 try{await one(db,'SELECT '+columns+' FROM '+table+' LIMIT 1');return true;}
 catch(error){
  if(/no such column/i.test(String(error?.message||error)))return false;
  throw failed('ratings_domain_unavailable',error);
 }
}
const candidateColumns=db=>wideColumns(db,'personal_rated_candidate',CANDIDATE_WIDE);
const diaryColumns=db=>wideColumns(db,'personal_diary_identity',DIARY_WIDE);

async function currentRunRow(db){
 const hasWorking=await workingColumn(db);
 const row=await one(db,'SELECT '+RUN_COLS+(hasWorking?',working_json':'')+' FROM personal_sync_run ORDER BY started_at DESC,run_id DESC LIMIT 1');
 if(row&&!hasWorking)row.working_json=null;
 return {row,hasWorking};
}

async function readRun(db){
 const {row}=await currentRunRow(db);
 if(!row)return {value:null,etag:null};
 if(row.state==='running'&&(row.working_json==null||row.working_json===''))throw failed('ratings_domain_unavailable');
 const working=row.working_json?parseJson(row.working_json):null;
 const value=overlayRun(row,working);
 return {value,etag:await digest(JSON.stringify(value)),rev:Number(row.rev),runId:row.run_id,state:row.state};
}

// The read-only operator view of the latest run row (AIR-1039): it judges no Stage C marker, so a held stage is still visible. {value:null} when no run was recorded.
export async function readRunState(env){
 const {row}=await currentRunRow(database(env));
 return {value:row?overlayRun(row,row.working_json?parseJson(row.working_json):null):null};
}

function runColumns(value,now){
 if(!value||typeof value!=='object'||Array.isArray(value))throw failed('ratings_domain_unavailable');
 const runId=typeof value.runId==='string'&&value.runId.length>=1&&value.runId.length<=80?value.runId:null;
 if(!runId)throw failed('ratings_domain_unavailable');
 const state=['running','finished','error','unknown'].includes(value.state)?value.state:null;
 if(!state)throw failed('ratings_domain_unavailable');
 let phase=['diary','removal','done'].includes(value.phase)?value.phase:(state==='running'?'diary':'done');
 if(state!=='running')phase='done';
 const leaseStep=value.lease?.step??null,leaseExpires=iso24(value.lease?.expiresAt??null);
 if((leaseStep==null)!==(leaseExpires==null))throw failed('ratings_domain_unavailable');
 if(state!=='running'&&leaseStep!=null)throw failed('ratings_domain_unavailable');
 const trigger=typeof value.trigger==='string'&&value.trigger.length?value.trigger.slice(0,40):null;
 const isolation=value.isolation==null?null:JSON.stringify(value.isolation);
 if(isolation&&isolation.length>4000)throw failed('ratings_domain_unavailable');
 const working=JSON.stringify(value);
 if(working.length<1||working.length>WORKING_MAX)throw failed('ratings_domain_unavailable');
 const started=iso24(value.startedAt)||now,updated=iso24(value.updatedAt)||now;
 const diaryPages=Number.isInteger(value.checkpoint?.diaryPagesRead)&&value.checkpoint.diaryPagesRead>=0?value.checkpoint.diaryPagesRead:0;
 const nextPage=value.checkpoint?.diaryNextPage==null?null:(Number.isInteger(value.checkpoint.diaryNextPage)&&value.checkpoint.diaryNextPage>=1?value.checkpoint.diaryNextPage:null);
 const diaryMode=typeof value.checkpoint?.diaryMode==='string'&&value.checkpoint.diaryMode.length?value.checkpoint.diaryMode.slice(0,40):null;
 const lastError=value.lastError&&typeof value.lastError==='object'?value.lastError:null;
 return {
  runId,trigger,state,phase,leaseStep,leaseExpires,
  publication:value.publicationMode===2?2:null,
  diaryPages,nextPage,diaryMode,
  outcome:typeof value.outcome==='string'&&value.outcome.length?value.outcome.slice(0,200):null,
  cause:typeof value.cause==='string'&&value.cause.length?value.cause.slice(0,200):null,
  interrupted:typeof value.interruptedPhase==='string'&&value.interruptedPhase.length?value.interruptedPhase.slice(0,40):null,
  isolation,working,started,updated,
  finished:iso24(value.finishedAt),closed:iso24(value.closedAt),
  lastErrorAt:lastError?iso24(lastError.at):null,
  lastErrorPhase:lastError&&typeof lastError.phase==='string'?lastError.phase.slice(0,40):null,
  lastErrorMessage:lastError?String(lastError.message??'').slice(0,160):null
 };
}

async function writeRun(db,previous,value,guards){
 if(!(await workingColumn(db)))throw failed('ratings_domain_unavailable');
 const now=new Date().toISOString();
 const cols=runColumns(value,now);
 const executor=await one(db,'SELECT epoch FROM personal_executor WHERE id=1');
 const epoch=executor?Number(executor.epoch):0;
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 if(!previous.runId){
  if(previous.etag!=null)return {saved:null,refused:true};
  const active=await one(db,"SELECT run_id FROM personal_sync_run WHERE state='running' LIMIT 1");
  if(active)return {saved:null,refused:true};
  statements.push(['INSERT INTO personal_sync_run (run_id,trigger,state,phase,epoch,lease_step,lease_expires_at,publication_mode,diary_pages_read,checkpoint_diary_next_page,checkpoint_diary_mode,outcome,cause,interrupted_phase,isolation_json,last_error_at,last_error_phase,last_error_message,started_at,updated_at,finished_at,closed_at,rev,working_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)',
   [cols.runId,cols.trigger,cols.state,cols.phase,epoch,cols.leaseStep,cols.leaseExpires,cols.publication,cols.diaryPages,cols.nextPage,cols.diaryMode,cols.outcome,cols.cause,cols.interrupted,cols.isolation,cols.lastErrorAt,cols.lastErrorPhase,cols.lastErrorMessage,cols.started,cols.updated,cols.finished,cols.closed,cols.working]]);
 }else{
  if(previous.etag==null)return {saved:null,refused:true};
  if(cols.runId!==previous.runId){
   if(previous.state==='running'){
    statements.push(["UPDATE personal_sync_run SET state='unknown',phase='done',lease_step=NULL,lease_expires_at=NULL,closed_at=?,updated_at=?,rev=rev+1 WHERE run_id=? AND rev=? AND state='running'",[now,now,previous.runId,previous.rev]]);
    statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
   }
   statements.push(['INSERT INTO personal_sync_run (run_id,trigger,state,phase,epoch,lease_step,lease_expires_at,publication_mode,diary_pages_read,checkpoint_diary_next_page,checkpoint_diary_mode,outcome,cause,interrupted_phase,isolation_json,last_error_at,last_error_phase,last_error_message,started_at,updated_at,finished_at,closed_at,rev,working_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)',
    [cols.runId,cols.trigger,cols.state,cols.phase,epoch,cols.leaseStep,cols.leaseExpires,cols.publication,cols.diaryPages,cols.nextPage,cols.diaryMode,cols.outcome,cols.cause,cols.interrupted,cols.isolation,cols.lastErrorAt,cols.lastErrorPhase,cols.lastErrorMessage,cols.started,cols.updated,cols.finished,cols.closed,cols.working]]);
  }else{
   statements.push(['UPDATE personal_sync_run SET trigger=?,state=?,phase=?,lease_step=?,lease_expires_at=?,publication_mode=?,diary_pages_read=?,checkpoint_diary_next_page=?,checkpoint_diary_mode=?,outcome=?,cause=?,interrupted_phase=?,isolation_json=?,last_error_at=?,last_error_phase=?,last_error_message=?,updated_at=?,finished_at=?,closed_at=?,working_json=?,rev=rev+1 WHERE run_id=? AND rev=?',
    [cols.trigger,cols.state,cols.phase,cols.leaseStep,cols.leaseExpires,cols.publication,cols.diaryPages,cols.nextPage,cols.diaryMode,cols.outcome,cols.cause,cols.interrupted,cols.isolation,cols.lastErrorAt,cols.lastErrorPhase,cols.lastErrorMessage,cols.updated,cols.finished,cols.closed,cols.working,cols.runId,previous.rev]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readRun(db);
 if(!stored.etag)return {saved:null,committed:true};
 return {saved:{etag:stored.etag}};
}

function executorDoc(row){
 if(!row)return {schemaVersion:1,mode:'external',target:null,epoch:0,drain:null};
 const doc={schemaVersion:1,mode:row.mode,target:row.target_mode,epoch:Number(row.epoch),drain:row.drain};
 if(row.from_mode)doc.from=row.from_mode;
 if(row.drain_checked_at)doc.drainCheckedAt=row.drain_checked_at;
 if(row.changed_at)doc.changedAt=row.changed_at;
 if(row.completed_at)doc.completedAt=row.completed_at;
 return doc;
}
async function readExecutor(db){
 const row=await one(db,'SELECT mode,from_mode,target_mode,epoch,drain,drain_checked_at,changed_at,completed_at,rev FROM personal_executor WHERE id=1');
 const value=executorDoc(row);
 return {value,etag:row?await digest(JSON.stringify(value)):null,rev:row?Number(row.rev):0,stored:!!row};
}
async function writeExecutor(db,previous,value,guards){
 if(!value||typeof value!=='object'||!['external','switching','cloudflare'].includes(value.mode)||!Number.isInteger(value.epoch)||value.epoch<0)throw failed('ratings_domain_unavailable');
 if(value.mode==='switching'&&!['external','switching','cloudflare'].includes(value.target))throw failed('ratings_domain_unavailable');
 const drain=value.drain==null?null:value.drain;
 if(drain!=null&&!['verified','lease_live','unreadable'].includes(drain))throw failed('ratings_domain_unavailable');
 const from=['external','switching','cloudflare'].includes(value.from)?value.from:null;
 const target=['external','switching','cloudflare'].includes(value.target)?value.target:null;
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 if(!previous.stored){
  if(previous.etag!=null)return {saved:null,refused:true};
  statements.push(['INSERT INTO personal_executor (id,mode,from_mode,target_mode,epoch,drain,drain_checked_at,changed_at,completed_at,rev) VALUES (1,?,?,?,?,?,?,?,?,1)',
   [value.mode,from,target,value.epoch,drain,iso24(value.drainCheckedAt),iso24(value.changedAt),iso24(value.completedAt)]]);
 }else{
  statements.push(['UPDATE personal_executor SET mode=?,from_mode=?,target_mode=?,epoch=?,drain=?,drain_checked_at=?,changed_at=?,completed_at=?,rev=rev+1 WHERE id=1 AND rev=?',
   [value.mode,from,target,value.epoch,drain,iso24(value.drainCheckedAt),iso24(value.changedAt),iso24(value.completedAt),previous.rev]]);
  statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
 }
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readExecutor(db);
 return {saved:stored.etag?{etag:stored.etag}:null};
}

function orchDoc(row){
 if(!row)return {schemaVersion:1,runKey:null,series:0,instanceId:null,epoch:null,phase:'idle',runId:null,checkpoint:null,budget:{consecutive:0,total:0,fingerprint:null,lastFailureAt:null},cooldownUntil:null,quarantine:null,failure:null,lastDurableProgressAt:null,nextWakeAt:null,lastStep:null,doneAt:null,updatedAt:null};
 return {schemaVersion:1,runKey:row.run_key,series:Number(row.series)||0,instanceId:row.instance_id,epoch:row.epoch==null?null:Number(row.epoch),phase:row.phase,runId:row.run_id,checkpoint:parseJson(row.checkpoint_json),budget:{consecutive:Number(row.budget_consecutive)||0,total:Number(row.budget_total)||0,fingerprint:row.budget_fingerprint,lastFailureAt:row.budget_last_failure_at},cooldownUntil:row.cooldown_until,quarantine:parseJson(row.quarantine_json),failure:parseJson(row.failure_json),lastDurableProgressAt:row.last_durable_progress_at,nextWakeAt:row.next_wake_at,lastStep:row.last_step,doneAt:row.done_at,updatedAt:row.updated_at};
}
async function readOrch(db){
 const row=await one(db,'SELECT run_key,series,instance_id,epoch,phase,run_id,checkpoint_json,budget_consecutive,budget_total,budget_fingerprint,budget_last_failure_at,cooldown_until,quarantine_json,failure_json,last_durable_progress_at,next_wake_at,last_step,done_at,rev,updated_at FROM personal_orchestration WHERE id=1');
 const value=orchDoc(row);
 return {value,etag:row?await digest(JSON.stringify(value)):null,rev:row?Number(row.rev):0,stored:!!row};
}
function jsonCap(value,max=4000){
 if(value==null)return null;
 const text=JSON.stringify(value);
 if(!text.length||text.length>max)throw failed('ratings_domain_unavailable');
 return text;
}
async function writeOrch(db,previous,value,guards){
 if(!value||value.schemaVersion!==1||!value.budget||!Number.isInteger(value.budget.consecutive)||!Number.isInteger(value.budget.total))throw failed('ratings_domain_unavailable');
 const phase=['idle','starting','running','waiting','done','stopped'].includes(value.phase)?value.phase:'idle';
 const now=iso24(value.updatedAt)||new Date().toISOString();
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 const params=[value.runKey??null,Number.isInteger(value.series)&&value.series>=0?value.series:0,value.instanceId??null,Number.isInteger(value.epoch)?value.epoch:null,phase,value.runId??null,jsonCap(value.checkpoint),value.budget.consecutive,value.budget.total,value.budget.fingerprint??null,iso24(value.budget.lastFailureAt),iso24(value.cooldownUntil),jsonCap(value.quarantine),jsonCap(value.failure),iso24(value.lastDurableProgressAt),iso24(value.nextWakeAt),value.lastStep??null,iso24(value.doneAt),now];
 if(!previous.stored){
  if(previous.etag!=null)return {saved:null,refused:true};
  statements.push(['INSERT INTO personal_orchestration (id,run_key,series,instance_id,epoch,phase,run_id,checkpoint_json,budget_consecutive,budget_total,budget_fingerprint,budget_last_failure_at,cooldown_until,quarantine_json,failure_json,last_durable_progress_at,next_wake_at,last_step,done_at,rev,updated_at) VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)',params]);
 }else{
  statements.push(['UPDATE personal_orchestration SET run_key=?,series=?,instance_id=?,epoch=?,phase=?,run_id=?,checkpoint_json=?,budget_consecutive=?,budget_total=?,budget_fingerprint=?,budget_last_failure_at=?,cooldown_until=?,quarantine_json=?,failure_json=?,last_durable_progress_at=?,next_wake_at=?,last_step=?,done_at=?,updated_at=?,rev=rev+1 WHERE id=1 AND rev=?',[...params,previous.rev]]);
  statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
 }
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readOrch(db);
 return {saved:stored.etag?{etag:stored.etag}:null};
}

function diaryEntryDoc(row,wide=false){
 const entry={reason:row.reason,class:row.class,attempts:Number(row.attempts)||0,streak:Number(row.streak)||0,queuedAt:row.queued_at};
 if(row.slug)entry.slug=row.slug;
 if(row.tmdb)entry.tmdb=row.tmdb;
 if(row.next_attempt_at)entry.nextAttemptAt=row.next_attempt_at;
 if(row.last_attempt_at)entry.lastAttemptAt=row.last_attempt_at;
 if(row.check_id)entry.checkId=row.check_id;
 if(row.reservation_check_id)entry.reservation={checkId:row.reservation_check_id,until:row.reservation_until,...(row.route?{route:row.route}:{})};
 else if(row.route)entry.route=row.route;
 if(row.requeued_by)entry.requeued={by:row.requeued_by,at:row.requeued_at,...(row.requeued_why?{why:row.requeued_why}:{})};
 if(!wide)return entry;
 // `evidence_due` belongs to the `linking` entry itself, or to the intent a later outcome carried. The lid-only intent's `kind` follows from its reason.
 const due=Number(row.evidence_due)===1;
 if(row.reason==='linking'&&due)entry.evidenceDue=true;
 if(row.intent_tmdb)entry.intent={tmdb:row.intent_tmdb,...(due&&row.reason!=='linking'?{evidenceDue:true}:{})};
 if(row.lid_proof_digest){
  if(row.reason==='lid_only_intent'){entry.kind='lid_only';entry.proofDigest=row.lid_proof_digest;}
  else entry.lidIntent={proofDigest:row.lid_proof_digest};
 }
 if(row.pending_evidence_json)entry.pendingEvidence=parseJson(row.pending_evidence_json);
 if(row.admission_envelope_json)entry.admissionEnvelope=parseJson(row.admission_envelope_json);
 return entry;
}
function backlogDoc(row){
 const rec={slug:row.slug,queuedAt:row.queued_at,attempts:Number(row.attempts)||0};
 if(row.requeued_by)rec.requeued={by:row.requeued_by,at:row.requeued_at};
 return rec;
}
async function readDiary(db){
 const wide=await diaryColumns(db);
 const entries=await many(db,'SELECT '+ENTRY_COLS+(wide?','+DIARY_WIDE:'')+' FROM personal_diary_identity ORDER BY lid');
 const backlog=await many(db,'SELECT lid,slug,queued_at,attempts,requeued_by,requeued_at,rev FROM personal_diary_backlog ORDER BY lid');
 if(!entries.length&&!backlog.length)return {value:null,etag:null,entries,backlog,wide};
 const films={},queued={};
 for(const row of entries)films[row.lid]=diaryEntryDoc(row,wide);
 for(const row of backlog)queued[row.lid]=backlogDoc(row);
 const value={schemaVersion:1,films,backlog:queued};
 const token=JSON.stringify({films:entries.map(row=>[row.lid,Number(row.rev)]),backlog:backlog.map(row=>[row.lid,Number(row.rev)])});
 return {value,etag:await digest(token+JSON.stringify(value)),entries,backlog,wide};
}
function diaryRowFrom(lid,raw,now){
 if(!raw||typeof raw!=='object')throw failed('ratings_domain_unavailable');
 const reason=typeof raw.reason==='string'&&raw.reason.length&&raw.reason.length<=64?raw.reason:null;
 if(!reason)throw failed('ratings_domain_unavailable');
 const cls=['transport','not_now','gone','definite','settled','intent'].includes(raw.class)?raw.class:'not_now';
 const reservation=raw.reservation&&typeof raw.reservation==='object'?raw.reservation:null;
 const reservationCheckId=reservation?.checkId??null,reservationUntil=iso24(reservation?.until??null);
 if((reservationCheckId==null)!==(reservationUntil==null))throw failed('ratings_domain_unavailable');
 const route=reservation?.route??raw.route??null;
 if(route!=null&&route!=='ratings_diary'&&route!=='watchlist_admission')throw failed('ratings_domain_unavailable');
 return {lid,slug:raw.slug??null,tmdb:raw.tmdb??null,reason,class:cls,attempts:Number.isInteger(raw.attempts)?raw.attempts:0,streak:Number.isInteger(raw.streak)?raw.streak:0,
  queued:iso24(raw.queuedAt)||now,next:raw.nextAttemptAt==null?null:iso24(raw.nextAttemptAt),last:raw.lastAttemptAt==null?null:iso24(raw.lastAttemptAt),
  route,requeuedBy:raw.requeued?.by??null,requeuedAt:raw.requeued?.at?iso24(raw.requeued.at):null,requeuedWhy:raw.requeued?.why??null,
  checkId:raw.checkId??null,reservationCheckId,reservationUntil,
  intentTmdb:TMDB_ID.test(String(raw.intent?.tmdb??''))?String(raw.intent.tmdb):null,
  evidenceDue:raw.evidenceDue===true||raw.intent?.evidenceDue===true?1:null,
  pendingEvidence:raw.pendingEvidence??null,admissionEnvelope:raw.admissionEnvelope??null,
  lidProofDigest:[reason==='lid_only_intent'?raw.proofDigest:raw.lidIntent?.proofDigest].find(value=>HEX64.test(String(value??'')))??null};
}
function diaryWideValues(row){return [row.intentTmdb,row.evidenceDue,jsonCap(row.pendingEvidence,EVIDENCE_MAX),jsonCap(row.admissionEnvelope,EVIDENCE_MAX),row.lidProofDigest];}
// What a read of the rows returns for an entry or a backlog record that was written: the stored fields in the read order. A caller that wrote an entry holds its own object, so it can only recognise it in this form.
export function storedDiaryEntry(raw,wide=false){
 const row=diaryRowFrom('entry',raw,null);
 return diaryEntryDoc({slug:row.slug,tmdb:row.tmdb,reason:row.reason,class:row.class,attempts:row.attempts,streak:row.streak,queued_at:row.queued,next_attempt_at:row.next,last_attempt_at:row.last,route:row.route,
  requeued_by:row.requeuedBy,requeued_at:row.requeuedAt,requeued_why:row.requeuedWhy,check_id:row.checkId,reservation_check_id:row.reservationCheckId,reservation_until:row.reservationUntil,
  ...(wide?{intent_tmdb:row.intentTmdb,evidence_due:row.evidenceDue,pending_evidence_json:jsonCap(row.pendingEvidence,EVIDENCE_MAX),admission_envelope_json:jsonCap(row.admissionEnvelope,EVIDENCE_MAX),lid_proof_digest:row.lidProofDigest}:{})},wide);
}
// The stored form of an entry on the schema that is installed: a caller resolves it once, then compares synchronously.
export async function storedDiaryForm(env){
 const wide=await diaryColumns(database(env));
 return raw=>storedDiaryEntry(raw,wide);
}
export function storedDiaryBacklog(raw){
 return backlogDoc({slug:raw?.slug??null,queued_at:iso24(raw?.queuedAt),attempts:Number.isInteger(raw?.attempts)?raw.attempts:0,requeued_by:raw?.requeued?.by??null,requeued_at:raw?.requeued?.at?iso24(raw.requeued.at):null});
}
async function writeDiary(db,previous,value,guards){
 const current=await readDiary(db);
 if((current.etag??null)!==(previous.etag??null))return {saved:null,refused:true};
 const next=value&&typeof value==='object'?value:{schemaVersion:1,films:{},backlog:{}};
 const films=next.films&&typeof next.films==='object'?next.films:{};
 const backlog=next.backlog&&typeof next.backlog==='object'?next.backlog:{};
 const now=new Date().toISOString();
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 const beforeFilms=new Map(current.entries.map(row=>[row.lid,row]));
 const beforeBack=new Map(current.backlog.map(row=>[row.lid,row]));
 // An id moving between the two tables is deleted here, once, before the inserts below.
 for(const [lid,row] of beforeFilms){
  if(!Object.hasOwn(films,lid)){
   statements.push(['DELETE FROM personal_diary_identity WHERE lid=? AND rev=?',[lid,Number(row.rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 for(const [lid,row] of beforeBack){
  if(!Object.hasOwn(backlog,lid)){
   statements.push(['DELETE FROM personal_diary_backlog WHERE lid=? AND rev=?',[lid,Number(row.rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 for(const [lid,raw] of Object.entries(films)){
  const mapped=diaryRowFrom(lid,raw,now);
  const prior=beforeFilms.get(lid);
  const extraValues=current.wide?diaryWideValues(mapped):[];
  if(!prior){
   statements.push(['INSERT INTO personal_diary_identity ('+ENTRY_COLS+(current.wide?','+DIARY_WIDE:'')+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?'+',?'.repeat(extraValues.length)+')',
    [mapped.lid,mapped.slug,mapped.tmdb,mapped.reason,mapped.class,mapped.attempts,mapped.streak,mapped.queued,mapped.next,mapped.last,mapped.route,mapped.requeuedBy,mapped.requeuedAt,mapped.requeuedWhy,mapped.checkId,mapped.reservationCheckId,mapped.reservationUntil,now,...extraValues]]);
  }else if(JSON.stringify(diaryEntryDoc(prior,current.wide))!==JSON.stringify(raw)){
   statements.push(['UPDATE personal_diary_identity SET slug=?,tmdb=?,reason=?,class=?,attempts=?,streak=?,queued_at=?,next_attempt_at=?,last_attempt_at=?,route=?,requeued_by=?,requeued_at=?,requeued_why=?,check_id=?,reservation_check_id=?,reservation_until=?,'+(current.wide?DIARY_WIDE.split(',').map(name=>name+'=?,').join(''):'')+'rev=rev+1,updated_at=? WHERE lid=? AND rev=?',
    [mapped.slug,mapped.tmdb,mapped.reason,mapped.class,mapped.attempts,mapped.streak,mapped.queued,mapped.next,mapped.last,mapped.route,mapped.requeuedBy,mapped.requeuedAt,mapped.requeuedWhy,mapped.checkId,mapped.reservationCheckId,mapped.reservationUntil,...extraValues,now,lid,Number(prior.rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 for(const [lid,raw] of Object.entries(backlog)){
  if(Object.hasOwn(films,lid))throw failed('ratings_domain_unavailable');
  const prior=beforeBack.get(lid);
  const slug=raw?.slug??null,queued=iso24(raw?.queuedAt)||now,attempts=Number.isInteger(raw?.attempts)?raw.attempts:0;
  const requeuedBy=raw?.requeued?.by??null,requeuedAt=raw?.requeued?.at?iso24(raw.requeued.at):null;
  if(!prior){
   statements.push(['INSERT INTO personal_diary_backlog (lid,slug,queued_at,attempts,requeued_by,requeued_at,rev,updated_at) VALUES (?,?,?,?,?,?,1,?)',[lid,slug,queued,attempts,requeuedBy,requeuedAt,now]]);
  }else if(JSON.stringify(backlogDoc(prior))!==JSON.stringify(raw)){
   statements.push(['UPDATE personal_diary_backlog SET slug=?,queued_at=?,attempts=?,requeued_by=?,requeued_at=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',[slug,queued,attempts,requeuedBy,requeuedAt,now,lid,Number(prior.rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 if(statements.length>900)throw failed('ratings_domain_unavailable');
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 // The batch committed. Clearing the last entry leaves no row, and so no etag: that is still a saved write, not a refusal to retry.
 const stored=await readDiary(db);
 return {saved:{etag:stored.etag??null}};
}

async function readManifest(db){
 const row=await one(db,'SELECT manifest_id,schema_version,complete,document_count,inventory_sha256,rev FROM personal_documents_manifest ORDER BY manifest_id LIMIT 1');
 if(!row)return {value:null,etag:null};
 const keys=(await many(db,'SELECT document_key FROM personal_documents_manifest_key WHERE manifest_id=? ORDER BY document_key',[row.manifest_id])).map(item=>({key:item.document_key}));
 // G2 stores inventory_sha256 over sorted string keys. The live admission reader hashes the `{key}` objects it receives, so the document-shaped view carries that digest.
 const inventorySha256=await digest(JSON.stringify(keys));
 const value={schemaVersion:Number(row.schema_version),complete:Number(row.complete)===1,count:keys.length,inventorySha256,keys,manifestId:row.manifest_id};
 return {value,etag:await digest(JSON.stringify(value)),rev:Number(row.rev),manifestId:row.manifest_id};
}

function candidateDoc(row,wide){
 // Without the columns this is the earlier form and no `code`: the archive step selects by `code`, so it starts nothing whose state it could not keep.
 // With them the row returns `code`, and `reason`, `rating` and `intendedTmdb` even when empty, as the writers hold and compare them.
 const item=wide?{code:row.code,state:row.state,observedAt:row.observed_at,sourceAttempts:Number(row.source_attempts)||0,registeredAt:row.registered_at,
   reason:row.reason??null,rating:row.rating==null?null:Number(row.rating),intendedTmdb:row.intended_tmdb??null}
  :{state:row.state,observedAt:row.observed_at,sourceAttempts:Number(row.source_attempts)||0,registeredAt:row.registered_at};
 if(!wide){
  if(row.reason)item.reason=row.reason;
  if(row.rating!=null)item.rating=Number(row.rating);
 }
 if(row.name)item.name=row.name;
 if(row.year!=null)item.year=Number(row.year);
 if(row.historical_tmdb)item.historicalTmdb=row.historical_tmdb;
 if(row.tmdb)item.tmdb=row.tmdb;
 if(!wide&&row.intended_tmdb)item.intendedTmdb=row.intended_tmdb;
 if(row.film_id)item.filmId=row.film_id;
 if(row.film_path)item.filmPath=row.film_path;
 if(row.kind)item.kind=row.kind;
 if(row.proof_digest)item.proofDigest=row.proof_digest;
 if(row.chunk!=null)item.chunk=Number(row.chunk);
 if(row.source_reason)item.sourceReason=row.source_reason;
 if(row.enrichment_json)item.enrichment=parseJson(row.enrichment_json);
 if(!wide)return item;
 if(row.unified_proof_json)item.unifiedProof=parseJson(row.unified_proof_json);
 if(row.scheme)item.scheme=row.scheme;
 if(row.source_retry_at)item.sourceRetryAt=row.source_retry_at;
 if(row.evidence_due!=null)item.evidenceDue=Number(row.evidence_due)===1;
 if(row.pending_evidence_json)item.pendingEvidence=parseJson(row.pending_evidence_json);
 if(row.retry_of){item.retryOf=row.retry_of;item.previousReason=row.retry_of;}
 if(row.retried_at)item.retriedAt=row.retried_at;
 if(row.reasons_json){item.reasons=parseJson(row.reasons_json);item.reasonKind=reasonKind(item.reasons);}
 return item;
}
function candidateWideValues(raw){
 return [jsonCap(raw.unifiedProof,PROOF_MAX),raw.scheme??null,raw.sourceRetryAt==null?null:iso24(raw.sourceRetryAt),
  typeof raw.evidenceDue==='boolean'?Number(raw.evidenceDue):null,jsonCap(raw.pendingEvidence,EVIDENCE_MAX),
  raw.retryOf??null,raw.retriedAt==null?null:iso24(raw.retriedAt),jsonCap(raw.reasons,REASONS_MAX)];
}
async function readRated(db,sha){
 const archive=await one(db,'SELECT archive_sha256,generated_at,revision,checkpoint_cursor,checkpoint_stopped_json FROM personal_rated_archive WHERE archive_sha256=?',[sha]);
 if(!archive)return {value:null,etag:null};
 const wide=await candidateColumns(db);
 const rows=await many(db,'SELECT code,state,reason,rating,observed_at,name,year,historical_tmdb,tmdb,intended_tmdb,film_id,film_path,kind,proof_digest,chunk,registered_at,source_attempts,source_reason,enrichment_json,rev'+(wide?','+CANDIDATE_WIDE:'')+' FROM personal_rated_candidate WHERE archive_sha256=? ORDER BY code',[sha]);
 const candidates={};
 for(const row of rows)candidates[row.code]=candidateDoc(row,wide);
 const value={schemaVersion:1,archiveSha256:sha,generatedAt:archive.generated_at,revision:Number(archive.revision),candidates,checkpoint:{cursor:archive.checkpoint_cursor,stopped:parseJson(archive.checkpoint_stopped_json)}};
 // The row revisions of this same read: the fence of a fact batch over one candidate row.
 const revs=wide?Object.fromEntries(rows.map(row=>[row.code,Number(row.rev)])):null;
 return {value,etag:await digest(JSON.stringify(value)+':'+archive.revision),revision:Number(archive.revision),rows,wide,revs};
}
async function writeRated(db,sha,previous,value,guards){
 const current=await readRated(db,sha);
 if((current.etag??null)!==(previous.etag??null))return {saved:null,refused:true};
 if(!value||value.schemaVersion!==1||value.archiveSha256!==sha||typeof value.candidates!=='object')throw failed('ratings_domain_unavailable');
 const now=new Date().toISOString();
 const generated=iso24(value.generatedAt)||now;
 const cursor=value.checkpoint?.cursor??null;
 const stopped=value.checkpoint?.stopped==null?null:jsonCap(value.checkpoint.stopped);
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 if(!current.value){
  statements.push(['INSERT INTO personal_rated_archive (archive_sha256,generated_at,revision,checkpoint_cursor,checkpoint_stopped_json,updated_at) VALUES (?,?,0,?,?,?)',[sha,generated,cursor,stopped,now]]);
 }else{
  statements.push(['UPDATE personal_rated_archive SET generated_at=?,revision=revision+1,checkpoint_cursor=?,checkpoint_stopped_json=?,updated_at=? WHERE archive_sha256=? AND revision=?',[generated,cursor,stopped,now,sha,current.revision]]);
  statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
 }
 const before=new Map((current.rows||[]).map(row=>[row.code,row]));
 for(const [code,raw] of Object.entries(value.candidates)){
  const prior=before.get(code);
  const state=raw?.state;
  if(!['pending','admitting','verified','needs_review','removed'].includes(state))throw failed('ratings_domain_unavailable');
  const observed=iso24(raw.observedAt)||now,registered=iso24(raw.registeredAt)||observed;
  const enrichment=raw.enrichment==null?null:jsonCap(raw.enrichment);
  const fields=[state,raw.reason??null,raw.rating??null,observed,raw.name??null,raw.year??null,raw.historicalTmdb??null,raw.tmdb??null,raw.intendedTmdb??null,raw.filmId??null,raw.filmPath??null,raw.kind??null,raw.proofDigest??null,raw.chunk??null,registered,Number.isInteger(raw.sourceAttempts)?raw.sourceAttempts:0,raw.sourceReason??null,enrichment];
  const extraValues=current.wide?candidateWideValues(raw):[];
  const wideNames=current.wide?CANDIDATE_WIDE.split(','):[];
  if(!prior){
   statements.push(['INSERT INTO personal_rated_candidate (archive_sha256,code,state,reason,rating,observed_at,name,year,historical_tmdb,tmdb,intended_tmdb,film_id,film_path,kind,proof_digest,chunk,registered_at,source_attempts,source_reason,enrichment_json,rev,updated_at'+wideNames.map(name=>','+name).join('')+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?'+',?'.repeat(extraValues.length)+')',[sha,code,...fields,now,...extraValues]]);
  }else if(JSON.stringify(candidateDoc(prior,current.wide))!==JSON.stringify(raw)){
   statements.push(['UPDATE personal_rated_candidate SET state=?,reason=?,rating=?,observed_at=?,name=?,year=?,historical_tmdb=?,tmdb=?,intended_tmdb=?,film_id=?,film_path=?,kind=?,proof_digest=?,chunk=?,registered_at=?,source_attempts=?,source_reason=?,enrichment_json=?,'+wideNames.map(name=>name+'=?,').join('')+'rev=rev+1,updated_at=? WHERE archive_sha256=? AND code=? AND rev=?',[...fields,...extraValues,now,sha,code,Number(prior.rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 for(const code of before.keys())if(!Object.hasOwn(value.candidates,code))throw failed('ratings_domain_unavailable');
 if(statements.length>900)throw failed('ratings_domain_unavailable');
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readRated(db,sha);
 return {saved:stored.etag?{etag:stored.etag}:null};
}

async function readIntent(db,sha,chunk){
 const row=await one(db,'SELECT archive_sha256,chunk_no,items_hash,origin_generated_at,origin_generated_source,item_count,opened_at FROM personal_import_intent WHERE archive_sha256=? AND chunk_no=?',[sha,Number(chunk)]);
 if(!row)return {value:null,etag:null};
 const items=await many(db,'SELECT lid FROM personal_import_chunk_item WHERE archive_sha256=? AND chunk_no=? ORDER BY lid',[sha,Number(chunk)]);
 const value={schemaVersion:1,archiveSha256:sha,chunk:Number(chunk),itemsHash:row.items_hash,origin:{generatedAt:row.origin_generated_at,generatedAtSource:row.origin_generated_source},films:items.map(item=>item.lid),openedAt:row.opened_at};
 return {value,etag:await digest(JSON.stringify(value))};
}
async function readReceipt(db,sha,chunk){
 const row=await one(db,'SELECT items_hash,committed_at,item_count,conflict_count FROM personal_import_receipt WHERE archive_sha256=? AND chunk_no=?',[sha,Number(chunk)]);
 if(!row)return {value:null,etag:null};
 const items=await many(db,'SELECT lid,tmdb,state,outcome,film_id FROM personal_import_chunk_item WHERE archive_sha256=? AND chunk_no=? ORDER BY lid',[sha,Number(chunk)]);
 const value={schemaVersion:1,archiveSha256:sha,chunk:Number(chunk),itemsHash:row.items_hash,committedAt:row.committed_at,films:Number(row.item_count),conflicts:Number(row.conflict_count),entries:items.map(item=>({lid:item.lid,conflict:item.state==='conflict',filmId:item.film_id,factKey:item.tmdb?'tmdb-'+item.tmdb:'lb-'+item.lid}))};
 return {value,etag:await digest(JSON.stringify(value))};
}

async function readKey(db,key,admission){
 if(key===RUN_KEY)return readRun(db);
 if(key===EXECUTOR_KEY)return readExecutor(db);
 if(key===ORCH_KEY)return readOrch(db);
 if(key===DIARY_KEY)return readDiary(db);
 if(key===MANIFEST_KEY)return readManifest(db);
 const rated=key.match(RATED);if(rated)return readRated(db,rated[1]);
 const intent=key.match(INTENT);if(intent)return readIntent(db,intent[1],intent[2]);
 const receipt=key.match(RECEIPT);if(receipt)return readReceipt(db,receipt[1],receipt[2]);
 if(CHUNK_CANDIDATES.test(key))return readChunkCandidates(db,key);
 if(key===MIGRATION_KEY)return {value:null,etag:null};
 if(admission)throw failed('ratings_domain_unavailable');
 throw failed('ratings_domain_unavailable');
}

async function candidatesTable(db){
 try{await one(db,'SELECT items_hash FROM personal_import_chunk_candidates LIMIT 1');return true;}
 catch(error){
  if(/no such table/i.test(String(error?.message||error)))return false;
  throw failed('ratings_domain_unavailable',error);
 }
}

async function readChunkCandidates(db,key){
 const match=key.match(/^letterboxd\/imports\/([0-9a-f]{64})\/chunks\/(\d{1,6})\.candidates\.json$/);
 if(!(await candidatesTable(db)))return {value:null,etag:null};
 const row=await one(db,'SELECT body_json,items_hash FROM personal_import_chunk_candidates WHERE archive_sha256=? AND chunk_no=?',[match[1],Number(match[2])]);
 if(!row)return {value:null,etag:null};
 const value=parseJson(row.body_json);
 return {value,etag:await digest(row.body_json)};
}

async function writeChunkCandidates(db,key,previousEtag,value,guards){
 if(!(await candidatesTable(db)))throw failed('ratings_domain_unavailable');
 const match=key.match(/^letterboxd\/imports\/([0-9a-f]{64})\/chunks\/(\d{1,6})\.candidates\.json$/);
 const current=await readChunkCandidates(db,key);
 if((current.etag??null)!==(previousEtag??null))return {saved:null,refused:true};
 if(current.value)return {saved:null,refused:true};
 if(!value||value.schemaVersion!==1||value.kind!=='candidates'||typeof value.itemsHash!=='string'||value.itemsHash.length!==64)throw failed('ratings_domain_unavailable');
 const body=JSON.stringify(value);
 if(body.length<1||body.length>1500000)throw failed('ratings_domain_unavailable');
 const now=new Date().toISOString();
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]],
  ['INSERT INTO personal_import_chunk_candidates (archive_sha256,chunk_no,items_hash,body_json,committed_at) VALUES (?,?,?,?,?)',[match[1],Number(match[2]),value.itemsHash,body,iso24(value.committedAt)||now]]];
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readChunkCandidates(db,key);
 return {saved:stored.etag?{etag:stored.etag}:null};
}

export async function readOwned(env,key,{admission=false}={}){
 if(!isStageCKey(key,admission))return {handled:false};
 const marker=await stageCMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw failed('ratings_domain_unavailable');
 const db=database(env);
 const stored=await readKey(db,key,admission);
 return {handled:true,owned:true,value:stored.value,etag:stored.etag,...(stored.revs?{revs:stored.revs}:{})};
}

export async function observeOwned(env,key,{admission=false}={}){
 const owned=await readOwned(env,key,{admission});
 if(!owned.handled)return {handled:false};
 return {handled:true,owned:true,value:owned.value,fence:{key,parts:owned.etag?1:0,etag:owned.etag,...(owned.revs?{revs:owned.revs,rowCondition:CANDIDATE_ROW_CONDITION}:{})}};
}

function writable(key,admission){
 if(key===MIGRATION_KEY)return false;
 if(INTENT.test(key)||RECEIPT.test(key))return false;
 if(key===MANIFEST_KEY)return false;
 if(CHUNK_CANDIDATES.test(key))return true;
 return isStageCKey(key,admission);
}

export async function putOwned(env,key,previousEtag,value,{extra=[],admission=false,guards=[]}={}){
 if(!isStageCKey(key,admission))return {handled:false};
 const marker=await stageCMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw failed('ratings_domain_unavailable');
 if(!writable(key,admission))return {handled:true,owned:true,saved:null,refused:true};
 const db=database(env);
 const allGuards=[...(guards||[]),...(extra||[])];
 let result;
 if(key===RUN_KEY){
  const previous=await readRun(db);
  if((previous.etag??null)!==(previousEtag??null))return {handled:true,owned:true,saved:null,refused:true};
  result=await writeRun(db,previous,value,allGuards);
 }else if(key===EXECUTOR_KEY){
  const previous=await readExecutor(db);
  if((previous.etag??null)!==(previousEtag??null))return {handled:true,owned:true,saved:null,refused:true};
  result=await writeExecutor(db,previous,value,allGuards);
 }else if(key===ORCH_KEY){
  const previous=await readOrch(db);
  if((previous.etag??null)!==(previousEtag??null))return {handled:true,owned:true,saved:null,refused:true};
  result=await writeOrch(db,previous,value,allGuards);
 }else if(key===DIARY_KEY){
  result=await writeDiary(db,{etag:previousEtag},value,allGuards);
 }else if(CHUNK_CANDIDATES.test(key)){
  result=await writeChunkCandidates(db,key,previousEtag,value,allGuards);
 }else{
  const rated=key.match(RATED);
  if(!rated)return {handled:true,owned:true,saved:null,refused:true};
  result=await writeRated(db,rated[1],{etag:previousEtag},value,allGuards);
 }
 return {handled:true,owned:true,...result};
}

export async function listAdmissionArchives(env,limit){
 const marker=await stageCMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw failed('ratings_domain_unavailable');
 const db=database(env);
 const rows=await many(db,'SELECT archive_sha256 FROM personal_rated_archive ORDER BY archive_sha256 LIMIT ?',[limit+1]);
 return {handled:true,shas:rows.map(row=>row.archive_sha256).slice(0,limit),truncated:rows.length>limit};
}

export function stageCManifestGuard(){
 return ["UPDATE ratings_domain_cas SET ok=CASE WHEN EXISTS (SELECT 1 FROM personal_documents_manifest WHERE complete=1 AND schema_version=1) THEN 1 ELSE 0 END WHERE id=1",[]];
}

export async function executorFenceStatements(env,fence){
 const marker=await stageCMarker(env);
 if(marker.authority==='legacy')return null;
 if(marker.authority!=='d1')throw failed('ratings_domain_unavailable');
 if(!fence||fence.key!==EXECUTOR_KEY)return null;
 if(!(fence.etag===null||(typeof fence.etag==='string'&&fence.etag)))throw failed('ratings_domain_fence');
 const current=await readExecutor(database(env));
 if((current.etag??null)!==(fence.etag??null))return [["UPDATE ratings_domain_cas SET ok=0 WHERE id=1",[]]];
 if(fence.etag===null)return [["UPDATE ratings_domain_cas SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_executor WHERE id=1) THEN 1 ELSE 0 END WHERE id=1",[]]];
 return [["UPDATE ratings_domain_cas SET ok=CASE WHEN EXISTS (SELECT 1 FROM personal_executor WHERE id=1 AND rev=?) THEN 1 ELSE 0 END WHERE id=1",[current.rev]]];
}
