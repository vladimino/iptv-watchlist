// AIR-841 (ADR 0246 node I5b). The relational Stage C control and import state of Personal: the Diary-identity check reservation and backlog, the rated-candidate archive state, the baseline chunk
// intent / per-item application / terminal receipt, the documents-manifest, and the sync run lease with the executor mode and orchestration control record. OFFLINE and INERT: nothing in the Worker
// imports this module (build.mjs never names it), the schema it needs lives in the I5b section of migrations/0073_personal_facts_g1_candidate.sql on top of the I1 section (admitted in one numbered file, applied by nothing),
// and the authority that serves Personal today (`ratings_document` / `ratings_view` and the control documents inside it) is not read or written here. A schema without the staged objects is the PROVEN
// inert state: every writer refuses with the typed `stage_not_open` (`schema_absent`) and `controlRoute` answers the legacy `doc` route.
//
// Ownership (ADR 0246 §14): this module owns the Stage C ROWS and their writers. AIR-840 (I5a) owns porting the guard SHAPES into the new fact batch builder and the legacy slice fences; the one
// predicate this module exports for that consumer is `reservationGuardStatement` (the relational form of the retained `effectGuard` needle over the Diary-identity document). No second scheduler,
// admission or resolver exists here: per-item facts are written by the I1 fact writer at activation, candidates and chunks carry evidence and state only, and identity is obtained through ADR 0241.
//
// Retained code is loaded, not copied: the Diary check classifier and its backoff formulae (`classify`, `reviewDelayMs`, `transportDelayMs`, `MAX_ATTEMPTS`) come from `src/letterboxd-diary-identity.js`
// unchanged, the Stage C marker predicate from `src/personal-facts.js`, the operation-history condition is the exact SQL of `operationHistoryCondition` (the canonical receipts module, re-stated because
// that module's import chain is Worker-bound), and the retry budgets come from `src/domain/orchestration-policy.js`. The two atomic units of ADR 0246 decision 10 stay separate: per-item application
// commits on its own (`recordChunkItemApplication`, `chargeRatedSourceAttempt` below the cap) and the terminal disposition commits in one guarded batch with its history assertion
// (`applyRatedTerminal`, `sealImportChunk`) — never merged, and a terminal refusal writes nothing.
//
// Contract: docs/reference/integrations/letterboxd-ratings.md ("Stage C control and import rows"), docs/reference/data/d1-schema.md.
import fs from 'node:fs';
import vm from 'node:vm';
import {database} from './film-person-authority.js';
import {STAGE_OPEN_SQL,markerState,observe,validValue,compareObservations,rowObservation} from './personal-facts.js';
import {planAdmissionD1} from './letterboxd-admission-d1.js';
import {applyFailure,applyProgress,emptyBudget,BUDGET_CAPS,failureClass} from './domain/orchestration-policy.js';

// The retained Diary identity decision code, loaded unchanged (the classifier the settle path charges from; see src/letterboxd-diary-identity.js).
const retainedDiary=vm.runInNewContext(fs.readFileSync(new URL('./letterboxd-diary-identity.js',import.meta.url),'utf8')+'\n;LetterboxdDiaryIdentity',{crypto:globalThis.crypto,TextEncoder,fetch:globalThis.fetch});
export const {classify:diaryClassOf,reviewDelayMs,transportDelayMs}=retainedDiary;

export const DIARY_MAX_ATTEMPTS=retainedDiary.MAX_ATTEMPTS; // 6: only a `gone` or `definite` answer charges one (ADR 0207 decision 4b, retained).
export const DIARY_IDENTITY_CAP=200,DIARY_BACKLOG_CAP=2000; // the retained document caps (src/letterboxd-facts.js), now row counts.
export const RESERVATION_MS=5*60000; // the retained exclusive check reservation window.
export const RATED_SOURCE_MAX_ATTEMPTS=6; // SOURCE_ATTEMPT_CAP of src/letterboxd-rated-candidates.js, retained.
export const RECEIPT_MAX_ATTEMPTS=5; // RETRY_POLICY.maxAttempts of the canonical receipts module: the canonical receipt counts D1 write attempts.
export const RUN_LEASE_MS=3*60000; // LEASE_MS of src/letterboxd-ratings.js, retained.
export const WRITE_ATTEMPTS=5; // the bounded re-decide loop of every writer below (today's five CAS attempts).

export class PersonalControlError extends Error{
 constructor(code,detail,cause){super(detail?code+': '+detail:code);this.name='PersonalControlError';this.code=code;if(detail!==undefined)this.detail=detail;if(cause){this.cause=cause;}}
}
const refuse=(code,detail,cause)=>new PersonalControlError(code,detail,cause);

const LID=/^[A-Za-z0-9_-]{1,80}$/,SLUG=/^[a-z0-9-]{1,200}$/,TMDB=/^[1-9]\d{0,11}$/,HEX64=/^[0-9a-f]{64}$/;
const CHECK_ID=/^[\w-]{8,80}$/; // the retained reservation check id shape (reservationGuard of src/letterboxd-facts.js).
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const ORIGIN_IDENT=/^[a-z][a-z0-9_]{0,63}$/;
const OPERATION_KEY=/^[a-z][a-z0-9_]{0,31}:[A-Za-z0-9:._/=+@-]+$/;
const MOVED_DOCUMENT_KEY=/^letterboxd\/imports\/[0-9a-f]{64}\/(?:rated-candidates\.json|chunks\/\d{1,6}\.(?:intent|receipt|candidates)\.json)$/;
const CHECK_FAILED=/CHECK constraint failed/i,NO_TABLE=/no such table|no such column/i;
const NAMED_ABORT=/\b(personal_diary_identity_overlap|personal_diary_backlog_overlap|personal_import_receipt_without_intent|personal_import_receipt_counts|personal_import_receipt_immutable)\b/;
const message=error=>String(error?.cause?.message??error?.message??error);
const nowIso=()=>new Date().toISOString();
const isoMs=value=>{const ms=typeof value==='number'?value:Date.parse(value);if(!Number.isFinite(ms))throw refuse('invalid_time',String(value));return ms;};
const toIso=ms=>new Date(ms).toISOString();
const isIso=value=>typeof value==='string'&&ISO.test(value)&&Number.isFinite(Date.parse(value));

const handle=env=>{const db=database(env);if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw refuse('personal_unavailable','no database binding');return db;};
const run=db=>statements=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));
async function readBatch(db,queries){
 try{return await db.batch(queries.map(([sql,params])=>db.prepare(sql).bind(...params)));}
 catch(error){if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);throw refuse('personal_unavailable','read',error);}
}
const first=out=>Array.isArray(out)?(out[0]?.results?.[0]??null):(out?.results?.[0]??null);

// ---- shared guards ----
// The Stage C marker assertion (the I1 `STAGE_OPEN_SQL` predicate at stage C). Every writer carries it; a closed, held or generation-mismatched marker refuses the whole batch (ADR 0246 decision 6.2).
export const stageCAssertion=marker=>['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' THEN 1 ELSE 0 END WHERE id=1',['C',marker.generation]];
// A revision assertion as a guard statement (the I1 guardStatement pattern): the batch aborts whole unless the row still stands at the revision read, so a lost update can never commit silently as zero rows.
const revGuard=(table,cond,params)=>['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM '+table+' WHERE '+cond+') THEN 1 ELSE 0 END WHERE id=1',params];
const countGuard=(table,op,cap)=>['UPDATE personal_guard SET ok=CASE WHEN (SELECT COUNT(*) FROM '+table+')'+op+cap+' THEN 1 ELSE 0 END WHERE id=1',[]];
// ADR 0246 decision 6.3: the legacy generation is kept while consumers pin it, so every control write also bumps it, in the same batch, with the exact statement of the legacy writers.
const COMPAT_BUMP_SQL="UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open'";
const compat=enabled=>enabled?[[COMPAT_BUMP_SQL,[]]]:[];
const openMarker=row=>{const marker=markerState(row);if(!marker.open)throw refuse(marker.reason,marker.detail);return marker;};

// The operation-history condition, verbatim SQL of `operationHistoryCondition` (the canonical receipts module): the history of one key still has the observed fingerprint {count, applied} and nothing is unresolved under it.
export function operationHistoryCondition(origin,operationKey,fingerprint){
 if(!ORIGIN_IDENT.test(origin||''))throw refuse('invalid_history_scope','origin');
 if(typeof operationKey!=='string'||operationKey.length<3||operationKey.length>200||!OPERATION_KEY.test(operationKey))throw refuse('invalid_history_scope','operationKey');
 const count=fingerprint?.count,applied=fingerprint?.applied;
 if(!Number.isInteger(count)||!Number.isInteger(applied)||count<0||applied<0||applied>count)throw refuse('invalid_history_scope','fingerprint');
 return {sql:"(SELECT COUNT(*) FROM canonical_write_receipt WHERE origin=? AND operation_key=?)=? AND (SELECT COUNT(*) FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND state='applied')=? AND NOT EXISTS (SELECT 1 FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND state IN ('pending','failed','unknown'))",
  params:[origin,operationKey,count,origin,operationKey,applied,origin,operationKey]};
}
export const historyFingerprint=rows=>({count:rows.length,applied:rows.filter(row=>row.state==='applied').length});
const historyStatement=(assertion,excludeRequestId=null)=>{
 if(!excludeRequestId){const {sql,params}=operationHistoryCondition(assertion.origin,assertion.operationKey,assertion.fingerprint);return ['UPDATE personal_guard SET ok=CASE WHEN '+sql+' THEN 1 ELSE 0 END WHERE id=1',params];}
 // With a live owned attempt for the key, its own receipt is excluded from every fingerprint term (the fingerprint
 // was observed at reconcile, before that reservation); all other terms stand exactly as in the verbatim condition.
 const {origin,operationKey}=assertion,{count,applied}=assertion.fingerprint;
 const sql="(SELECT COUNT(*) FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND request_id<>?)=? AND (SELECT COUNT(*) FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND state='applied' AND request_id<>?)=? AND NOT EXISTS (SELECT 1 FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND state IN ('pending','failed','unknown') AND request_id<>?)";
 return ['UPDATE personal_guard SET ok=CASE WHEN '+sql+' THEN 1 ELSE 0 END WHERE id=1',[origin,operationKey,excludeRequestId,count,origin,operationKey,excludeRequestId,applied,origin,operationKey,excludeRequestId]];
};
async function historyHolds(db,assertion,excludeRequestId=null){
 const out=await readBatch(db,[['SELECT request_id,state FROM canonical_write_receipt WHERE origin=? AND operation_key=? ORDER BY created_at,request_id LIMIT 101',[assertion.origin,assertion.operationKey]]]);
 const all=out[0].results||[];
 if(all.length>100)return false; // beyond the protocol history cap: fail closed, never terminal on an unreadable history
 const rows=excludeRequestId?all.filter(row=>row.request_id!==excludeRequestId):all;
 const open=rows.some(row=>['pending','failed','unknown'].includes(row.state));
 const fp=historyFingerprint(rows);
 return open||fp.count!==assertion.fingerprint?.count||fp.applied!==assertion.fingerprint?.applied?false:true;
}

// ---- the bounded write loop ----
// Read a snapshot, decide in JS, commit ONE guarded batch; a refused guard re-reads and decides again (at most `attempts` times, today's five CAS attempts). A batch whose answer was lost is
// re-decided on the new state, where the deciders above answer the replay outcomes (`already_*`) instead of writing twice. A named invariant abort (an overlap or receipt trigger) is a typed
// refusal, never a retry; any other failure is ambiguous and is only reported after the bounded loop, never guessed.
async function transact(db,read,decide,{attempts=WRITE_ATTEMPTS}={}){
 const exec=run(db);let ambiguous=null,pinned=null;
 for(let attempt=0;attempt<attempts;attempt++){
  const state=await read();
  if(state&&'marker' in state){
   const mk=state.marker,snap=mk?JSON.stringify([mk.stage,mk.state,mk.generation,mk.flip_generation]):null;
   if(attempt===0)pinned=snap;
   else if(snap!==pinned)throw refuse('marker_generation_moved');
  }
  const decision=decide(state);
  if(!decision.batch)return decision.value;
  try{await exec(decision.batch);return decision.value;}
  catch(error){
   const text=message(error),named=NAMED_ABORT.exec(text);
   if(named)throw refuse(named[1],undefined,error);
   if(CHECK_FAILED.test(text)){ambiguous=null;continue;}
   ambiguous=error;
  }
 }
 if(ambiguous)throw refuse('personal_unavailable','write',ambiguous);
 throw refuse('write_contention');
}
const markerRow='SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?';

// ---- routing (ADR 0246 decision 6.2, Stage C column) ----
// The one authority a Stage C writer or reader serves, named by the marker: before the C flip is recorded the documents are the authority; once a flip generation is recorded, a marker that is not
// open at that generation is `unavailable`, never a fallback to documents. This predicate is the whole of the inert routing contract; the module itself never falls back to a document (the legacy
// writers keep serving until the flip, then retire) — it refuses while C is not open, and the activation adapter routes by this answer.
export async function controlRoute(env){
 const db=handle(env);let row;
 try{row=first(await readBatch(db,[[markerRow,['C']]]));}
 catch(error){if(error instanceof PersonalControlError&&error.code==='stage_not_open')return {authority:'doc',reason:'schema_absent'};throw error;}
 const marker=markerState(row);
 if(marker.open)return {authority:'rows',stage:'C',generation:marker.generation};
 if(row&&row.flip_generation!=null)return {authority:'unavailable',stage:'C',generation:Number(row.generation),reason:marker.reason,...(marker.detail!==undefined?{detail:marker.detail}:{})};
 return {authority:'doc',reason:marker.reason,...(marker.detail!==undefined?{detail:marker.detail}:{})};
}
export async function stageCState(env){
 const db=handle(env);
 const row=first(await readBatch(db,[[markerRow,['C']]]));
 return markerState(row);
}

// ---- validation ----
const checkLid=lid=>{if(typeof lid!=='string'||!LID.test(lid))throw refuse('invalid_lid');};
const checkSlug=slug=>{if(slug!=null&&(typeof slug!=='string'||!SLUG.test(slug)))throw refuse('invalid_slug');};
const checkCheckId=id=>{if(typeof id!=='string'||!CHECK_ID.test(id))throw refuse('invalid_check_id');};
const checkSha=sha=>{if(typeof sha!=='string'||!HEX64.test(sha))throw refuse('invalid_archive_sha256');};
const checkIso=(value,field)=>{if(!isIso(value))throw refuse('invalid_time',field);};
const checkTmdb=value=>{if(value!=null&&(typeof value!=='string'||!TMDB.test(value)))throw refuse('invalid_tmdb');};
const checkText=(value,max,field)=>{if(value!=null&&(typeof value!=='string'||!value.length||value.length>max))throw refuse('invalid_'+field);};
const checkFilmId=value=>{if(value!=null&&(typeof value!=='string'||!/^film:[^\s]{1,190}$/.test(value)))throw refuse('invalid_film_id');};

// ---- Diary identity: reservation, settlement, backlog, owner action ----
const ENTRY_COLS='lid,slug,tmdb,reason,class,attempts,streak,queued_at,next_attempt_at,last_attempt_at,route,requeued_by,requeued_at,requeued_why,check_id,reservation_check_id,reservation_until,rev,updated_at';
export const readDiaryEntryRow=(env,lid)=>readBatch(handle(env),[['SELECT '+ENTRY_COLS+' FROM personal_diary_identity WHERE lid=?',[lid]]]).then(out=>first(out));
async function diaryRead(db,lid){
 const out=await readBatch(db,[[markerRow,['C']],['SELECT '+ENTRY_COLS+' FROM personal_diary_identity WHERE lid=?',[lid]],['SELECT lid,slug,queued_at,attempts,requeued_by,requeued_at,rev,updated_at FROM personal_diary_backlog WHERE lid=?',[lid]],['SELECT COUNT(*) AS n FROM personal_diary_identity',[]]]);
 return {marker:out[0].results?.[0]??null,entry:first([out[1]]),backlog:first([out[2]]),entryCount:Number(out[3].results?.[0]?.n??0)};
}
// The relational `effectGuard` of a Diary check reservation (ADR 0221 reservation ownership, ADR 0246 decision 6.2 rule (a)): the predicate AIR-840's fact batch builder carries so an effect commits
// only while this holder still owns the id AND Stage C stands open at the pinned generation — a stale reservation row alone never authorizes a fact write against a held or moved C marker. It asserts
// row state, not the wall clock (the expiry is the holder's own deadline, as in the retained needle guard).
export function reservationGuardStatement(lid,checkId,generation){
 checkLid(lid);checkCheckId(checkId);
 if(!Number.isInteger(generation)||generation<1)throw refuse('invalid_generation',String(generation));
 return ['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' AND EXISTS (SELECT 1 FROM personal_diary_identity WHERE lid=? AND reservation_check_id=?) THEN 1 ELSE 0 END WHERE id=1',['C',generation,lid,checkId]];
}
export async function diaryReservationHolds(env,lid,checkId,generation){
 checkLid(lid);checkCheckId(checkId);
 if(!Number.isInteger(generation)||generation<1)throw refuse('invalid_generation',String(generation));
 const db=handle(env);
 const out=await readBatch(db,[[markerRow,['C']],['SELECT 1 AS ok FROM personal_diary_identity WHERE lid=? AND reservation_check_id=?',[lid,checkId]]]);
 const marker=markerState(out[0].results?.[0]??null);
 if(!marker.open||marker.generation!==generation)return false;
 return !!first([out[1]]);
}
// Reserve one exclusive source check. The retained semantics: at most one live reservation per id (a live holder is `in_flight`, never stolen; an expired one is free), binding every later write of
// the holder to the entry revision read here, and an id without an entry enters only under the retained cap of 200 (above it the caller backlogs the id). A lost response replayed with the same check
// id answers `already_reserved`.
export async function reserveDiaryCheck(env,{lid,slug=null,checkId,now=nowIso,until=null,compatBump=true}={}){
 checkLid(lid);checkSlug(slug);checkCheckId(checkId);
 const db=handle(env),at=now(),atMs=isoMs(at),untilIso=until?toIso(isoMs(until)):toIso(atMs+RESERVATION_MS);
 return transact(db,()=>diaryRead(db,lid),state=>{
  const marker=openMarker(state.marker),entry=state.entry;
  if(entry?.reservation_check_id===checkId)return {value:{outcome:'already_reserved',replay:true,rev:Number(entry.rev)}};
  if(entry&&Number(entry.attempts)>=DIARY_MAX_ATTEMPTS&&entry.class!=='settled')return {value:{outcome:'at_cap',attempts:Number(entry.attempts),rev:Number(entry.rev)}};
  if(entry?.class==='settled')return {value:{outcome:'settled',rev:Number(entry.rev)}};
  if(entry?.reservation_until&&Date.parse(entry.reservation_until)>atMs)return {value:{outcome:'in_flight',retryAt:entry.reservation_until,rev:Number(entry.rev)}};
  const guard=stageCAssertion(marker);
  if(entry)return {batch:[guard,revGuard('personal_diary_identity','lid=? AND rev=?',[lid,Number(entry.rev)]),['UPDATE personal_diary_identity SET reservation_check_id=?,reservation_until=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',[checkId,untilIso,at,lid,Number(entry.rev)]],...compat(compatBump)],value:{outcome:'reserved',rev:Number(entry.rev)+1,reservationUntil:untilIso}};
  if(state.backlog&&Number(state.backlog.attempts)>=DIARY_MAX_ATTEMPTS)return {value:{outcome:'at_cap',attempts:Number(state.backlog.attempts),rev:Number(state.backlog.rev)}};
  if(state.entryCount>=DIARY_IDENTITY_CAP)return {value:{outcome:'diary_cap',count:state.entryCount}};
  const insert=['INSERT INTO personal_diary_identity ('+ENTRY_COLS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [lid,slug??state.backlog?.slug??null,null,'checking','not_now',state.backlog?Number(state.backlog.attempts):0,0,state.backlog?.queued_at??at,at,null,null,null,null,null,null,checkId,untilIso,1,at]];
  const batch=state.backlog?[guard,revGuard('personal_diary_backlog','lid=? AND rev=?',[lid,Number(state.backlog.rev)]),['DELETE FROM personal_diary_backlog WHERE lid=? AND rev=?',[lid,Number(state.backlog.rev)]],insert,...compat(compatBump)]
   :[guard,countGuard('personal_diary_identity','<',DIARY_IDENTITY_CAP),insert,...compat(compatBump)];
  return {batch,value:{outcome:'reserved',rev:1,reservationUntil:untilIso,...(state.backlog?{movedFromBacklog:true}:{})}};
 });
}
// Release the caller's reservation without charging anything (the retained step's deferred paths). Idempotent: a reservation already gone answers `already_released`, another holder's answers `not_owner`.
export async function releaseDiaryReservation(env,{lid,checkId,now=nowIso,compatBump=true}={}){
 checkLid(lid);checkCheckId(checkId);
 const db=handle(env),at=now();
 return transact(db,()=>diaryRead(db,lid),state=>{
  const marker=openMarker(state.marker),entry=state.entry;
  if(!entry)return {value:{outcome:'absent'}};
  if(entry.reservation_check_id===checkId)return {batch:[stageCAssertion(marker),revGuard('personal_diary_identity','lid=? AND rev=? AND reservation_check_id=?',[lid,Number(entry.rev),checkId]),['UPDATE personal_diary_identity SET reservation_check_id=NULL,reservation_until=NULL,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',[at,lid,Number(entry.rev)]],...compat(compatBump)],value:{outcome:'released',rev:Number(entry.rev)+1}};
  return {value:{outcome:entry.reservation_check_id?'not_owner':'already_released',rev:Number(entry.rev)}};
 });
}
// Settle one reserved check from its retained class. Only `gone` and `definite` charge an attempt (transport keeps the place and raises the streak, `not_now` charges nothing, `settled` closes);
// the retry budgets are independent per id and never re-derived from timestamps. The write is bound to the reservation and the revision read: an owner action or another holder in between answers
// `entry_changed` and writes nothing. At the cap a charged answer writes nothing (`at_cap`): the entry already stands at the terminal `needs_owner_review` the reader derives.
export async function settleDiaryCheck(env,{lid,checkId,reason,now=nowIso,cooldownUntil=null,tmdb=null,compatBump=true}={}){
 checkLid(lid);checkCheckId(checkId);checkTmdb(tmdb);
 if(typeof reason!=='string'||!reason.length)throw refuse('invalid_reason');
 const db=handle(env),at=now(),atMs=isoMs(at),cls=diaryClassOf(reason),short=reason.slice(0,64);
 return transact(db,()=>diaryRead(db,lid),state=>{
  const marker=openMarker(state.marker),entry=state.entry;
  if(!entry)return {value:{outcome:'absent'}};
  if(entry.reservation_check_id!==checkId){
   if(!entry.reservation_check_id&&entry.check_id===checkId)return {value:{outcome:'already_settled',replay:true,class:entry.class,attempts:Number(entry.attempts),streak:Number(entry.streak),rev:Number(entry.rev)}};
   return {value:{outcome:'entry_changed',rev:Number(entry.rev)}};
  }
  const charged=cls==='gone'||cls==='definite';
  if(charged&&Number(entry.attempts)>=DIARY_MAX_ATTEMPTS)return {batch:[stageCAssertion(marker),revGuard('personal_diary_identity','lid=? AND rev=? AND reservation_check_id=?',[lid,Number(entry.rev),checkId]),['UPDATE personal_diary_identity SET reservation_check_id=NULL,reservation_until=NULL,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',[at,lid,Number(entry.rev)]],...compat(compatBump)],value:{outcome:'at_cap',attempts:Number(entry.attempts),terminal:true,class:cls,reservationReleased:true,rev:Number(entry.rev)+1}};
  let attempts=Number(entry.attempts),streak=Number(entry.streak),next=entry.next_attempt_at??at;
  if(cls==='transport'){streak+=1;next=toIso(Math.max(atMs+transportDelayMs(streak),cooldownUntil?isoMs(cooldownUntil):0));}
  else if(charged){attempts+=1;streak=0;next=toIso(atMs+reviewDelayMs(attempts));}
  else if(cls==='settled')next=null;
  const terminal=charged&&attempts>=DIARY_MAX_ATTEMPTS;
  return {batch:[stageCAssertion(marker),revGuard('personal_diary_identity','lid=? AND rev=? AND reservation_check_id=?',[lid,Number(entry.rev),checkId]),['UPDATE personal_diary_identity SET reason=?,class=?,attempts=?,streak=?,next_attempt_at=?,last_attempt_at=?,tmdb=COALESCE(?,tmdb),check_id=?,reservation_check_id=NULL,reservation_until=NULL,rev=rev+1,updated_at=? WHERE lid=? AND rev=? AND reservation_check_id=?',
   [short,cls,attempts,streak,next,at,tmdb,checkId,at,lid,Number(entry.rev),checkId]],...compat(compatBump)],
  value:{outcome:'settled',class:cls,reason:short,attempts,streak,nextAttemptAt:next,terminal,rev:Number(entry.rev)+1}};
 });
}
// Queue an id the full identity table could not take (the retained backlog: an id already queued keeps its record; an id with an entry is never queued).
export async function enqueueDiaryBacklog(env,{lid,slug=null,queuedAt,attempts=0,now=nowIso,compatBump=true}={}){
 checkLid(lid);checkSlug(slug);checkIso(queuedAt,'queuedAt');
 if(!Number.isInteger(attempts)||attempts<0||attempts>DIARY_MAX_ATTEMPTS)throw refuse('invalid_attempts');
 const db=handle(env),at=now();
 return transact(db,async()=>{
  const out=await readBatch(db,[[markerRow,['C']],['SELECT rev FROM personal_diary_identity WHERE lid=?',[lid]],['SELECT rev FROM personal_diary_backlog WHERE lid=?',[lid]],['SELECT COUNT(*) AS n FROM personal_diary_backlog',[]]]);
  return {marker:out[0].results?.[0]??null,entry:first([out[1]]),backlog:first([out[2]]),count:Number(out[3].results?.[0]?.n??0)};
 },state=>{
  const marker=openMarker(state.marker);
  if(state.entry)return {value:{outcome:'has_entry'}};
  if(state.backlog)return {value:{outcome:'already_backlog',replay:true}};
  if(state.count>=DIARY_BACKLOG_CAP)return {value:{outcome:'backlog_full',count:state.count}};
  return {batch:[stageCAssertion(marker),countGuard('personal_diary_backlog','<',DIARY_BACKLOG_CAP),['INSERT INTO personal_diary_backlog (lid,slug,queued_at,attempts,rev,updated_at) VALUES (?,?,?,?,1,?)',[lid,slug,queuedAt,attempts,at]],...compat(compatBump)],value:{outcome:'queued'}};
 });
}
// The owner's requeue/dismiss of one id, in whichever table holds it, compare-and-swap on the revision read. A live reservation refuses the whole action (`check_in_flight`: an effect of that check
// may still land); a moved document answers `stale_revision` and writes nothing.
export async function ownerDiaryAction(env,{action,lid,expectedRev,by,why=null,now=nowIso,compatBump=true}={}){
 checkLid(lid);
 if(!['requeue','dismiss'].includes(action))throw refuse('invalid_action',action);
 if(typeof by!=='string'||!by.length||by.length>100)throw refuse('invalid_actor');
 checkText(why,200,'why');
 if(!Number.isInteger(expectedRev)||expectedRev<1)throw refuse('invalid_revision');
 const db=handle(env),at=now(),atMs=isoMs(at);
 return transact(db,()=>diaryRead(db,lid),state=>{
  const marker=openMarker(state.marker),entry=state.entry,backlog=state.backlog,target=entry??backlog;
  if(!target)return {value:{outcome:'absent'}};
  if(Number(target.rev)!==expectedRev)return {value:{outcome:'stale_revision',rev:Number(target.rev)}};
  if(entry?.reservation_until&&Date.parse(entry.reservation_until)>atMs)return {value:{outcome:'check_in_flight',retryAt:entry.reservation_until}};
  const guard=stageCAssertion(marker);
  if(entry){
   if(action==='requeue'){
    const reason=['linking','link_failed','claim_pending'].includes(entry.reason)?entry.reason:'owner_requeued';
    return {batch:[guard,revGuard('personal_diary_identity','lid=? AND rev=?',[lid,expectedRev]),['UPDATE personal_diary_identity SET reason=?,class=?,attempts=0,streak=0,queued_at=?,next_attempt_at=?,reservation_check_id=NULL,reservation_until=NULL,requeued_by=?,requeued_at=?,requeued_why=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',
     [reason,'not_now',entry.queued_at??at,at,by,at,why,at,lid,expectedRev]],...compat(compatBump)],value:{outcome:'applied',action,rev:expectedRev+1}};
   }
   return {batch:[guard,revGuard('personal_diary_identity','lid=? AND rev=?',[lid,expectedRev]),['UPDATE personal_diary_identity SET reason=?,class=?,next_attempt_at=NULL,last_attempt_at=?,reservation_check_id=NULL,reservation_until=NULL,requeued_by=?,requeued_at=?,requeued_why=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',
    ['owner_dismissed','settled',at,by,at,why,at,lid,expectedRev]],...compat(compatBump)],value:{outcome:'applied',action,rev:expectedRev+1}};
  }
  if(action==='requeue')return {batch:[guard,revGuard('personal_diary_backlog','lid=? AND rev=?',[lid,expectedRev]),['UPDATE personal_diary_backlog SET attempts=0,requeued_by=?,requeued_at=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',[by,at,at,lid,expectedRev]],...compat(compatBump)],value:{outcome:'applied',action,rev:expectedRev+1}};
  return {batch:[guard,revGuard('personal_diary_backlog','lid=? AND rev=?',[lid,expectedRev]),['DELETE FROM personal_diary_backlog WHERE lid=? AND rev=?',[lid,expectedRev]],...compat(compatBump)],value:{outcome:'applied',action,rev:null}};
 });
}
// The due ids of one step, in the retained stable order (next attempt, then queue position): indexed, bounded, reservation-aware.
export async function dueDiaryEntries(env,{now=nowIso,limit=50}={}){
 const db=handle(env),at=now(),size=Math.max(1,Math.min(Number(limit)||50,500));
 const out=await readBatch(db,[[markerRow,['C']],['SELECT '+ENTRY_COLS+' FROM personal_diary_identity WHERE next_attempt_at IS NOT NULL AND next_attempt_at<=? AND attempts<? AND (reservation_until IS NULL OR reservation_until<=?) ORDER BY next_attempt_at,queued_at,lid LIMIT ?',[at,DIARY_MAX_ATTEMPTS,at,size]]]);
 openMarker(out[0].results?.[0]??null);
 return out[1].results||[];
}

// ---- rated candidates ----
// Register the planned candidates of one archive (the caller's admission plan decides keep/skip, as today; this writer only installs new codes, idempotently). The archive head row is created with
// the call and its `revision` rises by one inside the same batch that adds rows, so two committed registrations are ordered whatever the response order.
export async function registerRatedCandidates(env,{archiveSha,generatedAt,chunk=null,now=nowIso,candidates,compatBump=true}={}){
 checkSha(archiveSha);checkIso(generatedAt,'generatedAt');
 if(chunk!==null&&(!Number.isInteger(chunk)||chunk<0))throw refuse('invalid_chunk');
 if(!Array.isArray(candidates)||candidates.length>1000)throw refuse('invalid_candidates');
 for(const row of candidates){
  checkText(row?.code,80,'code');checkLid(row.code);
  if(!['pending','admitting','verified','needs_review','removed'].includes(row.state))throw refuse('invalid_candidate_state',row.state);
  checkIso(row.observedAt,'observedAt');checkTmdb(row.historicalTmdb??null);checkText(row.reason??null,200,'reason');checkText(row.name??null,300,'name');
  if(row.rating!=null&&(typeof row.rating!=='number'||row.rating<0.5||row.rating>5||row.rating*2!==Math.round(row.rating*2)))throw refuse('invalid_rating');
  if(row.year!=null&&(!Number.isInteger(row.year)||row.year<0))throw refuse('invalid_year');
 }
 const db=handle(env),at=now(),codes=candidates.map(row=>row.code);
 async function readAll(){
  const queries=[[markerRow,['C']],['SELECT archive_sha256,generated_at,revision,checkpoint_cursor,checkpoint_stopped_json,updated_at FROM personal_rated_archive WHERE archive_sha256=?',[archiveSha]]];
  queries.push(codes.length?['SELECT code FROM personal_rated_candidate WHERE archive_sha256=? AND code IN (SELECT value FROM json_each(?))',[archiveSha,JSON.stringify(codes)]]:['SELECT code FROM personal_rated_candidate WHERE 0',[]]);
  const out=await readBatch(db,queries);
  return {marker:out[0].results?.[0]??null,archive:first([out[1]]),existing:new Set((out[2].results||[]).map(row=>row.code))};
 }
 return transact(db,readAll,state=>{
  const marker=openMarker(state.marker);
  const seenCode=new Set();
  const fresh=candidates.filter(row=>{if(state.existing.has(row.code)||seenCode.has(row.code))return false;seenCode.add(row.code);return true;});
  const batch=[stageCAssertion(marker)];
  if(!state.archive)batch.push(['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_rated_archive WHERE archive_sha256=?) THEN 1 ELSE 0 END WHERE id=1',[archiveSha]],['INSERT INTO personal_rated_archive (archive_sha256,generated_at,revision,checkpoint_cursor,checkpoint_stopped_json,updated_at) VALUES (?,?,?,?,NULL,?)',[archiveSha,generatedAt,fresh.length?1:0,null,at]]);
  else if(fresh.length)batch.push(revGuard('personal_rated_archive','archive_sha256=? AND revision=?',[archiveSha,Number(state.archive.revision)]),['UPDATE personal_rated_archive SET revision=revision+1,updated_at=? WHERE archive_sha256=? AND revision=?',[at,archiveSha,Number(state.archive.revision)]]);
  if(fresh.length){
   // One set-based statement for the whole registration (the retained batch envelope): the candidate rows ride as one JSON input, never one INSERT per candidate.
   const fields=[['archive_sha256','archiveSha256'],['code','code'],['state','state'],['reason','reason'],['rating','rating'],['observed_at','observedAt'],['name','name'],['year','year'],['historical_tmdb','historicalTmdb'],['tmdb','tmdb'],['intended_tmdb','intendedTmdb'],['film_id','filmId'],['film_path','filmPath'],['kind','kind'],['proof_digest','proofDigest'],['chunk','chunk'],['registered_at','registeredAt'],['source_attempts','sourceAttempts'],['source_reason','sourceReason'],['enrichment_json','enrichmentJson'],['rev','rev'],['updated_at','updatedAt']];
   const rows=fresh.map(row=>({archiveSha256:archiveSha,code:row.code,state:row.state,reason:row.reason??null,rating:row.rating??null,observedAt:row.observedAt,name:row.name??null,year:row.year??null,historicalTmdb:row.historicalTmdb??null,tmdb:null,intendedTmdb:null,filmId:null,filmPath:null,kind:null,proofDigest:null,chunk,registeredAt:at,sourceAttempts:0,sourceReason:null,enrichmentJson:null,rev:1,updatedAt:at}));
   batch.push(['INSERT OR IGNORE INTO personal_rated_candidate ('+fields.map(([col])=>col).join(',')+') SELECT '+fields.map(([,field])=>`json_extract(value,'$.${field}')`).join(',')+' FROM json_each(?)',[JSON.stringify(rows)]]);
  }
  if(fresh.length)batch.push(...compat(compatBump));
  return {batch,value:{added:fresh.map(row=>row.code),kept:candidates.filter(row=>state.existing.has(row.code)).map(row=>row.code),revision:state.archive?Number(state.archive.revision)+(fresh.length?1:0):(fresh.length?1:0)}};
 });
}
async function ratedRead(db,archiveSha,code){
 const out=await readBatch(db,[[markerRow,['C']],
  ['SELECT * FROM personal_rated_archive WHERE archive_sha256=?',[archiveSha]],
  ['SELECT * FROM personal_rated_candidate WHERE archive_sha256=? AND code=?',[archiveSha,code]]]);
 return {marker:out[0].results?.[0]??null,archive:first([out[1]]),candidate:first([out[2]])};
}
// The retained admission operation scope for a rated candidate: `admissionOperationKey` with the lid known — the
// rated short code IS the boxd.it lid — under the rated-admission origin. A history assertion or owned attempt for any
// other scope (another candidate, another origin) can never authorize this candidate's disposition.
const RATED_ADMISSION_ORIGIN='rated_admission_retention';
const admissionKeyForCode=code=>'admission:lid:'+code;
function assertHistoryScope(assertion,code,owned=null){
 const expected=admissionKeyForCode(code);
 if(assertion&&(assertion.origin!==RATED_ADMISSION_ORIGIN||assertion.operationKey!==expected))throw refuse('history_scope_mismatch',expected);
 if(owned&&(owned.origin!==RATED_ADMISSION_ORIGIN||owned.operationKey!==expected))throw refuse('attempt_scope_mismatch',expected);
}
// Charge one source answer against the retained budget of 6, with the retained caller distinction (src/letterboxd-rated-candidates.js): a transport stop
// (`answerClass:'stop'`, the page/detail `stop`) parks the candidate and charges NOTHING — the archive checkpoint records the stop, the attempt counter stands;
// only a source review answer (`answerClass:'source'`, the recovering path's `page.review`/`detail.review`) charges, and only an `admitting` row is eligible.
// Below the cap the charge commits alone. The answer that reaches the cap writes the counter and the terminal `needs_review` together, in the same batch as the
// history and validated-manifest assertions — a cap answer without them is refused whole and the counter stands (the retained charge-and-disposition atomicity).
export async function chargeRatedSourceAttempt(env,{archiveSha,code,expectedRev,reason,answerClass,terminalReason=null,history=null,manifestId=null,now=nowIso,compatBump=true}={}){
 checkSha(archiveSha);checkText(code,80,'code');checkLid(code);
 if(typeof reason!=='string'||!reason.length)throw refuse('invalid_reason');
 if(!['source','stop'].includes(answerClass))throw refuse('invalid_answer_class',String(answerClass));
 checkText(terminalReason,200,'terminalReason');
 if(!Number.isInteger(expectedRev)||expectedRev<1)throw refuse('invalid_revision');
 if(history)assertHistoryScope(history,code);
 const db=handle(env),at=now();
 return transact(db,async()=>{
  const state=await ratedRead(db,archiveSha,code);
  state.historyOk=!history||await historyHolds(db,history);
  if(manifestId){const pin=await manifestPin(db,manifestId);state.manifestPin=pin.pin;state.manifestReason=pin.reason;}
  return state;
 },state=>{
  const marker=openMarker(state.marker),row=state.candidate;
  if(!row||!state.archive)return {value:{outcome:'absent'}};
  if(['verified','needs_review','removed'].includes(row.state))return {value:{outcome:'already_terminal',state:row.state,rev:Number(row.rev)}};
  if(Number(row.rev)!==expectedRev)return {value:{outcome:'stale_revision',rev:Number(row.rev)}};
  if(answerClass==='stop'){
   const stopped=JSON.stringify({reason:reason.slice(0,200),code,at,phase:'identity'});
   return {batch:[stageCAssertion(marker),revGuard('personal_rated_archive','archive_sha256=? AND revision=?',[archiveSha,Number(state.archive.revision)]),
    ['UPDATE personal_rated_archive SET checkpoint_stopped_json=?,revision=revision+1,updated_at=? WHERE archive_sha256=? AND revision=?',[stopped,at,archiveSha,Number(state.archive.revision)]],...compat(compatBump)],
    value:{outcome:'parked',attempts:Number(row.source_attempts),state:row.state,rev:Number(row.rev)}};
  }
  if(row.state!=='admitting')return {value:{outcome:'not_eligible',state:row.state,rev:Number(row.rev)}};
  if(history&&!state.historyOk)return {value:{outcome:'refused',reason:'history_moved',rev:Number(row.rev)}};
  const attempts=Number(row.source_attempts)+1;
  const terminal=attempts>=RATED_SOURCE_MAX_ATTEMPTS;
  if(terminal){
   if(!terminalReason)return {value:{outcome:'refused',reason:'terminal_reason_required',attempts:Number(row.source_attempts),rev:Number(row.rev)}};
   if(!history)return {value:{outcome:'refused',reason:'history_required',attempts:Number(row.source_attempts),rev:Number(row.rev)}};
   if(!state.manifestPin)return {value:{outcome:'refused',reason:state.manifestReason||'manifest_incomplete',attempts:Number(row.source_attempts),rev:Number(row.rev)}};
  }
  const batch=[stageCAssertion(marker),revGuard('personal_rated_candidate','archive_sha256=? AND code=? AND rev=? AND source_attempts=?',[archiveSha,code,expectedRev,Number(row.source_attempts)]),revGuard('personal_rated_archive','archive_sha256=? AND revision=?',[archiveSha,Number(state.archive.revision)])];
  if(history)batch.push(historyStatement(history));
  if(terminal)batch.push(manifestGuardStatement(state.manifestPin));
  batch.push(['UPDATE personal_rated_candidate SET source_attempts=?,source_reason=?,state=?,reason=?,rev=rev+1,updated_at=? WHERE archive_sha256=? AND code=? AND rev=? AND source_attempts=?',
   [attempts,reason.slice(0,60),terminal?'needs_review':row.state,terminal?terminalReason:(row.reason??null),at,archiveSha,code,expectedRev,Number(row.source_attempts)]]);
  batch.push(['UPDATE personal_rated_archive SET revision=revision+1,updated_at=? WHERE archive_sha256=? AND revision=?',[at,archiveSha,Number(state.archive.revision)]]);
  batch.push(...compat(compatBump));
  return {batch,value:{outcome:'charged',attempts,terminal,state:terminal?'needs_review':row.state,rev:expectedRev+1}};
 });
}
// The terminal disposition of one candidate (ADR 0246 decision 10, unit 1): the terminal state, the Stage C marker, the validated documents-manifest pin and
// the operation-history assertion commit in ONE batch — all three are required, never silently omitted (the `src/letterboxd-admission-documents.js` contract);
// a stale history, an invalid manifest or a lost owned attempt refuses all of it and writes nothing, and an exact replay answers `already` from committed
// state while a replay that would change the disposition answers `already_terminal`. The preceding per-item effects are separate and are never claimed atomic
// with this receipt. The write loop is a bounded CAS replan only; the canonical receipt protocol's own attempt accounting (`RETRY_POLICY`) lives in its rows.
// `ownedAttempt`, when given, is the caller's live reconciled attempt for the key (request id, attempt number, deadline): the batch asserts it still holds
// (pending, inside its window), and its receipt is excluded from the history condition's unresolved term — every other fingerprint term stands.
export async function applyRatedTerminal(env,{archiveSha,code,expectedRev,state:targetState,reason=null,tmdb=null,intendedTmdb=null,filmId=null,kind=null,proofDigest=null,filmPath=null,history=null,manifestId=null,ownedAttempt=null,now=nowIso,attempts=RECEIPT_MAX_ATTEMPTS,compatBump=true}={}){
 checkSha(archiveSha);checkText(code,80,'code');checkLid(code);
 if(!['verified','needs_review','removed'].includes(targetState))throw refuse('invalid_terminal_state',targetState);
 checkText(reason,200,'reason');checkTmdb(tmdb);checkTmdb(intendedTmdb);checkFilmId(filmId);
 checkText(kind,40,'kind');checkText(filmPath,400,'filmPath');
 if(proofDigest!=null&&!HEX64.test(proofDigest))throw refuse('invalid_proof_digest');
 if(!Number.isInteger(expectedRev)||expectedRev<1)throw refuse('invalid_revision');
 if(!history)throw refuse('history_required');
 assertHistoryScope(history,code,ownedAttempt);
 if(!manifestId)throw refuse('manifest_required');
 if(ownedAttempt&&(!ORIGIN_IDENT.test(ownedAttempt.origin||'')||typeof ownedAttempt.operationKey!=='string'||!OPERATION_KEY.test(ownedAttempt.operationKey)||typeof ownedAttempt.requestId!=='string'||!ownedAttempt.requestId.length||ownedAttempt.requestId.length>200||!Number.isInteger(ownedAttempt.attempt)||ownedAttempt.attempt<1))throw refuse('invalid_owned_attempt');
 const db=handle(env),at=now();
 return transact(db,async()=>{
  const queries=[[markerRow,['C']],
   ['SELECT * FROM personal_rated_archive WHERE archive_sha256=?',[archiveSha]],
   ['SELECT * FROM personal_rated_candidate WHERE archive_sha256=? AND code=?',[archiveSha,code]]];
  if(ownedAttempt)queries.push(['SELECT 1 AS ok FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND request_id=? AND state=\'pending\' AND attempts=? AND next_attempt_at>?',[ownedAttempt.origin,ownedAttempt.operationKey,ownedAttempt.requestId,ownedAttempt.attempt,at]]);
  const out=await readBatch(db,queries);
  const pin=await manifestPin(db,manifestId);
  return {marker:out[0].results?.[0]??null,archive:first([out[1]]),candidate:first([out[2]]),ownedOk:ownedAttempt?!!first([out[3]]):true,
   manifestPin:pin.pin,manifestReason:pin.reason,historyOk:await historyHolds(db,history,ownedAttempt?ownedAttempt.requestId:null)};
 },state=>{
  const marker=openMarker(state.marker),row=state.candidate;
  if(!row||!state.archive)return {value:{outcome:'absent'}};
  if(['verified','needs_review','removed'].includes(row.state)){
   const fields=[[tmdb,row.tmdb],[intendedTmdb,row.intended_tmdb],[filmId,row.film_id],[kind,row.kind],[proofDigest,row.proof_digest],[filmPath,row.film_path],[reason,row.reason]];
   const same=row.state===targetState&&fields.every(([want,got])=>want==null||(got!=null&&String(got)===String(want)));
   return {value:same?{outcome:'already',replay:true,state:row.state,rev:Number(row.rev)}:{outcome:'already_terminal',state:row.state,rev:Number(row.rev)}};
  }
  if(Number(row.rev)!==expectedRev)return {value:{outcome:'stale_revision',rev:Number(row.rev)}};
  if(!state.historyOk)return {value:{outcome:'refused',reason:'history_moved',rev:Number(row.rev)}};
  if(ownedAttempt&&!state.ownedOk)return {value:{outcome:'refused',reason:'attempt_not_owned',rev:Number(row.rev)}};
  if(!state.manifestPin)return {value:{outcome:'refused',reason:state.manifestReason||'manifest_incomplete',rev:Number(row.rev)}};
  if(targetState==='verified'&&!tmdb&&!filmId&&!row.tmdb&&!row.film_id)throw refuse('invalid_terminal','verified needs tmdb or film_id');
  const batch=[stageCAssertion(marker),revGuard('personal_rated_candidate','archive_sha256=? AND code=? AND rev=?',[archiveSha,code,expectedRev]),revGuard('personal_rated_archive','archive_sha256=? AND revision=?',[archiveSha,Number(state.archive.revision)]),
   historyStatement(history,ownedAttempt?ownedAttempt.requestId:null)];
  if(ownedAttempt)batch.push(['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND request_id=? AND state=\'pending\' AND attempts=? AND next_attempt_at>strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\')) THEN 1 ELSE 0 END WHERE id=1',[ownedAttempt.origin,ownedAttempt.operationKey,ownedAttempt.requestId,ownedAttempt.attempt]]);
  batch.push(manifestGuardStatement(state.manifestPin));
  batch.push(['UPDATE personal_rated_candidate SET state=?,reason=?,tmdb=COALESCE(?,tmdb),intended_tmdb=COALESCE(?,intended_tmdb),film_id=COALESCE(?,film_id),kind=COALESCE(?,kind),proof_digest=COALESCE(?,proof_digest),film_path=COALESCE(?,film_path),rev=rev+1,updated_at=? WHERE archive_sha256=? AND code=? AND rev=?',
   [targetState,reason??row.reason,tmdb,intendedTmdb,filmId,kind,proofDigest,filmPath,at,archiveSha,code,expectedRev]]);
  batch.push(['UPDATE personal_rated_archive SET revision=revision+1,updated_at=? WHERE archive_sha256=? AND revision=?',[at,archiveSha,Number(state.archive.revision)]]);
  batch.push(...compat(compatBump));
  return {batch,value:{outcome:'applied',state:targetState,rev:expectedRev+1}};
 },{attempts});
}
export async function readRatedCandidate(env,archiveSha,code){
 checkSha(archiveSha);checkText(code,80,'code');
 const state=await ratedRead(handle(env),archiveSha,code);
 openMarker(state.marker);
 return {archive:state.archive,candidate:state.candidate};
}

// ---- documents-manifest (the ADR 0222 gate, relational form) ----
async function sha256Hex(text){
 const bytes=new TextEncoder().encode(text);
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
const listedKeysSorted=keys=>[...keys].sort((a,b)=>a<b?-1:a>b?1:0);
// Publish the complete-import manifest: the listed document keys as rows, in the canonical sorted order the legacy inventory signs, with the inventory SHA-256 over that order. The manifest itself is
// never listed. A replay of the same manifest answers `already`; a different one under the same id answers `manifest_conflict` and writes nothing.
export async function publishDocumentsManifest(env,{manifestId='documents-manifest',schemaVersion=1,complete=true,keys,now=nowIso,compatBump=true}={}){
 checkText(manifestId,200,'manifestId');
 if(!Number.isInteger(schemaVersion)||schemaVersion<1)throw refuse('invalid_manifest','schemaVersion');
 if(!Array.isArray(keys))throw refuse('invalid_manifest','keys');
 const sorted=listedKeysSorted(keys);
 for(const key of sorted)if(typeof key!=='string'||!MOVED_DOCUMENT_KEY.test(key))throw refuse('admission_documents_inconsistent',String(key));
 if(new Set(sorted).size!==sorted.length)throw refuse('admission_documents_inconsistent','duplicate key');
 const keysJson=JSON.stringify(sorted);
 if(new TextEncoder().encode(keysJson).length>1900000)throw refuse('invalid_manifest','keys_too_large');
 const digest=await sha256Hex(keysJson),db=handle(env),at=now();
 return transact(db,async()=>{
  const out=await readBatch(db,[[markerRow,['C']],['SELECT * FROM personal_documents_manifest WHERE manifest_id=?',[manifestId]],['SELECT document_key FROM personal_documents_manifest_key WHERE manifest_id=? ORDER BY document_key',[manifestId]]]);
  return {marker:out[0].results?.[0]??null,manifest:first([out[1]]),keys:(out[2].results||[]).map(row=>row.document_key)};
 },state=>{
  const marker=openMarker(state.marker);
  if(state.manifest){
   const same=Number(state.manifest.schema_version)===schemaVersion&&Number(state.manifest.complete)===(complete?1:0)&&state.manifest.inventory_sha256===digest&&state.keys.length===sorted.length&&state.keys.every((key,i)=>key===sorted[i]);
   return {value:same?{outcome:'already',replay:true,count:sorted.length}:{outcome:'manifest_conflict',count:Number(state.manifest.document_count)}};
  }
  const batch=[stageCAssertion(marker),['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_documents_manifest WHERE manifest_id=?) THEN 1 ELSE 0 END WHERE id=1',[manifestId]],['INSERT INTO personal_documents_manifest (manifest_id,schema_version,complete,document_count,inventory_sha256,created_at,rev) VALUES (?,?,?,?,?,?,1)',[manifestId,schemaVersion,complete?1:0,sorted.length,digest,at]],
   // One set-based statement for every listed key (the retained batch envelope): a complete manifest is never split into independently committed pieces.
   ['INSERT OR IGNORE INTO personal_documents_manifest_key (manifest_id,document_key) SELECT ?,value FROM json_each(?)',[manifestId,keysJson]]];
  batch.push(...compat(compatBump));
  return {batch,value:{outcome:'published',count:sorted.length,inventorySha256:digest}};
 });
}
// Validate a stored manifest exactly as the document readers do: known schema, complete, unique listed keys of the moved kinds only, and count/digest agreeing with the rows. Throws the typed codes.
export async function validateDocumentsManifest(env,{manifestId='documents-manifest'}={}){
 const db=handle(env);
 const out=await readBatch(db,[['SELECT * FROM personal_documents_manifest WHERE manifest_id=?',[manifestId]],['SELECT document_key FROM personal_documents_manifest_key WHERE manifest_id=? ORDER BY document_key',[manifestId]]]);
 const manifest=first([out[0]]);
 if(!manifest||Number(manifest.complete)!==1||Number(manifest.schema_version)!==1)throw refuse('admission_documents_not_imported',manifestId);
 const keys=(out[1].results||[]).map(row=>row.document_key);
 if(Number(manifest.document_count)!==keys.length)throw refuse('admission_documents_inconsistent','count');
 for(const key of keys)if(!MOVED_DOCUMENT_KEY.test(key))throw refuse('admission_documents_inconsistent',key);
 if(await sha256Hex(JSON.stringify(keys))!==manifest.inventory_sha256)throw refuse('admission_documents_inconsistent','inventorySha256');
 return {count:keys.length,keys,inventorySha256:manifest.inventory_sha256};
}

// The validated manifest pin a terminal batch asserts: the known schema, completeness, the listed-key count and the inventory digest over the sorted keys — the same validation `validateDocumentsManifest`
// throws on, returned as a pin (or the refusal reason) for guarded writers. A pin is asserted inside the writer's own batch, so a manifest that moves or is damaged between read and commit refuses whole.
async function manifestPin(db,manifestId){
 const out=await readBatch(db,[['SELECT * FROM personal_documents_manifest WHERE manifest_id=?',[manifestId]],['SELECT document_key FROM personal_documents_manifest_key WHERE manifest_id=? ORDER BY document_key',[manifestId]]]);
 const manifest=first([out[0]]),keys=(out[1].results||[]).map(row=>row.document_key);
 if(!manifest||Number(manifest.complete)!==1)return {pin:null,reason:'manifest_incomplete'};
 if(Number(manifest.schema_version)!==1||Number(manifest.document_count)!==keys.length||keys.some(key=>!MOVED_DOCUMENT_KEY.test(key)))return {pin:null,reason:'manifest_inconsistent'};
 const digest=await sha256Hex(JSON.stringify(keys));
 if(digest!==manifest.inventory_sha256)return {pin:null,reason:'manifest_inconsistent'};
 return {pin:{manifestId,documentCount:keys.length,inventorySha256:digest},reason:null};
}
const manifestGuardStatement=pin=>['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM personal_documents_manifest WHERE manifest_id=? AND complete=1 AND schema_version=1 AND document_count=? AND inventory_sha256=?) THEN 1 ELSE 0 END WHERE id=1',[pin.manifestId,pin.documentCount,pin.inventorySha256]];

// The retained admission planner is the classification authority (`planAdmissionD1`): lid-only validation, target
// resolution with held/redirect semantics, and the holder/prior table — reused read-only here, never re-derived.
// The only local addition is the unresolved-receipt fence for the item's retained admission operation key.
async function admissionUnsettled(db,lids){
 if(!lids.length)return new Set();
 const out=await readBatch(db,[['SELECT operation_key FROM canonical_write_receipt WHERE origin=? AND operation_key IN (SELECT value FROM json_each(?)) AND state IN (\'pending\',\'failed\',\'unknown\')',[RATED_ADMISSION_ORIGIN,JSON.stringify(lids.map(lid=>'admission:lid:'+lid))]]]);
 return new Set((out[0].results||[]).map(row=>row.operation_key));
}
async function planFor(env,tmdb,lid){
 try{return await planAdmissionD1(env,{tmdb:String(tmdb),sourceCode:lid});}
 catch(error){return null;}
}
const planClassOf=outcome=>outcome==='present'?'pair':outcome==='other_code'?'other_code':outcome==='admit'?'absent':outcome==='lid_only'||outcome==='conflict'?'conflict':outcome;
const verdictClass=verdict=>verdict==='conflict'?'conflict':verdict==='other_code'?'other_code':'pair';
// Commit-time identity pins for a terminal batch (the retained admission identity predicates, set-based over the
// chunk): a competing or untrusted TMDB claim, a redirect of the target, or a moved rated-admission/lid-only row
// aborts the batch whole, so a verdict captured at read time cannot authorize a receipt after the evidence moved.
const sealIdentityGuards=(archiveSha,chunk,ownerLids=[])=>{
 const item=`EXISTS (SELECT 1 FROM personal_import_chunk_item i WHERE i.archive_sha256=? AND i.chunk_no=?`;
 return [
  ['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM film_external_id c WHERE c.scheme=\'tmdb\' AND c.value IN (SELECT tmdb FROM personal_import_chunk_item WHERE archive_sha256=? AND chunk_no=? AND film_id IS NOT NULL) AND NOT (c.trusted=1 AND c.conflicting=0 AND '+item+` AND i.tmdb=c.value AND i.film_id=c.film_id))) THEN 1 ELSE 0 END WHERE id=1`,[archiveSha,chunk,archiveSha,chunk]],
  ['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_import_chunk_item i WHERE i.archive_sha256=? AND i.chunk_no=? AND i.lid IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_external_id c WHERE c.scheme=\'tmdb\' AND c.value=i.tmdb AND c.film_id=i.film_id AND c.trusted=1 AND c.conflicting=0)) THEN 1 ELSE 0 END WHERE id=1',[archiveSha,chunk,JSON.stringify(ownerLids)]],
  ['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM film_redirect r WHERE '+item+` AND i.film_id=r.from_id)) THEN 1 ELSE 0 END WHERE id=1`,[archiveSha,chunk]],
  ['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_import_chunk_item i WHERE i.archive_sha256=? AND i.chunk_no=? AND i.verdict IN (\'admitted\',\'present\') AND NOT EXISTS (SELECT 1 FROM film_rated_admission a WHERE a.tmdb=i.tmdb AND a.source_code=i.lid AND a.film_id=i.film_id)) THEN 1 ELSE 0 END WHERE id=1',[archiveSha,chunk]],
  ['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_import_chunk_item i WHERE i.archive_sha256=? AND i.chunk_no=? AND i.verdict=\'other_code\' AND (NOT EXISTS (SELECT 1 FROM film_rated_admission a WHERE a.tmdb=i.tmdb AND a.film_id=i.film_id) OR EXISTS (SELECT 1 FROM film_rated_admission a WHERE a.tmdb=i.tmdb AND a.source_code=i.lid) OR EXISTS (SELECT 1 FROM film_rated_admission a WHERE a.source_code=i.lid AND a.film_id<>i.film_id))) THEN 1 ELSE 0 END WHERE id=1',[archiveSha,chunk]],
  ['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_import_chunk_item i WHERE i.archive_sha256=? AND i.chunk_no=? AND i.verdict=\'conflict\' AND NOT EXISTS (SELECT 1 FROM film_lid_admission l WHERE l.lid=i.lid) AND NOT EXISTS (SELECT 1 FROM film_rated_admission a WHERE a.source_code=i.lid AND a.film_id<>i.film_id)) THEN 1 ELSE 0 END WHERE id=1',[archiveSha,chunk]],
  ['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_import_chunk_item i WHERE i.archive_sha256=? AND i.chunk_no=? AND i.state=\'applied\' AND i.identity_kind=\'inferred\' AND i.admit=0 AND NOT EXISTS (SELECT 1 FROM personal_lineage l WHERE l.legacy_key=\'lb-\'||i.lid AND l.film_id=i.film_id)) THEN 1 ELSE 0 END WHERE id=1',[archiveSha,chunk]],
 ];
};

// ---- baseline chunk: intent, per-item application, terminal receipt ----

// The retained baseline item normalization (src/letterboxd-facts.js validateBaselineRequest), re-stated for the rows
// authority: the module — never the caller — derives the normalized item, its digest and the chunk items hash from it,
// with the legacy shape and key order, so a changed TMDB, fact payload, origin or admission intent under the same
// chunk number is a `chunk_conflict`, never a silently accepted replay.
const CHUNK_FACTS=['rating','watched','watchlist'],DAY=/^\d{4}-\d{2}-\d{2}$/;
const relationalKinds=plannedFacts=>['rating','watched'].filter(kind=>kind in plannedFacts);
function normalizeChunkItem(item){
 checkLid(item?.lid);checkTmdb(item.tmdb??null);
 if(item.identity!==undefined&&item.identity!=='inferred')throw refuse('invalid_identity','identity');
 if(item.identity==='inferred'&&item.tmdb==null)throw refuse('invalid_identity','inferred needs tmdb');
 let admit=null;
 if(item.admit!==undefined&&item.admit!==null){
  if(item.identity!=='inferred')throw refuse('invalid_admit','only inferred may admit');
  const a=item.admit;
  if(!a||typeof a!=='object'||Array.isArray(a)||typeof a.title!=='string'||!a.title.trim()||a.title.length>300||!Number.isInteger(a.year)||a.year<1888||a.year>2100)throw refuse('invalid_admit');
  admit={title:a.title.trim(),year:a.year};
 }
 const facts=item.facts||{},keys=Object.keys(facts);
 if(!keys.length||keys.some(key=>!CHUNK_FACTS.includes(key)))throw refuse('invalid_facts');
 if('watched' in facts&&facts.watched!==true)throw refuse('invalid_facts','watched must be true');
 if('rating' in facts&&!validValue('rating',facts.rating))throw refuse('invalid_facts','rating');
 if('rating' in facts&&facts.watched!==true)throw refuse('invalid_facts','a rating row is also watched');
 const effectiveOn={};for(const [fact,day] of Object.entries(item.effectiveOn||{})){if(!CHUNK_FACTS.includes(fact)||!DAY.test(String(day)))throw refuse('invalid_effective_on',fact);effectiveOn[fact]=day;}
 return {lid:String(item.lid),tmdb:item.tmdb!=null?String(item.tmdb):null,facts,effectiveOn,...(item.identity==='inferred'?{identity:'inferred'}:{}),...(admit?{admit}:{})};
}
// Open one chunk intent before any per-item effect (the retained protocol), with its items planned and pinned by
// digest. A replay must reproduce the origin and every normalized item exactly; a sealed chunk answers `sealed`
// only to that same content — a different reopening is a `chunk_conflict`, sealed or not.
export async function openImportChunk(env,{archiveSha,chunk,originGeneratedAt,originGeneratedSource,items,now=nowIso,compatBump=true}={}){
 checkSha(archiveSha);checkIso(originGeneratedAt,'originGeneratedAt');
 if(!Number.isInteger(chunk)||chunk<0||chunk>10000)throw refuse('invalid_chunk');
 if(!['archive_name','owner_declared'].includes(originGeneratedSource))throw refuse('invalid_origin','generatedAtSource');
 if(!Array.isArray(items)||!items.length||items.length>200)throw refuse('invalid_items');
 const normalized=items.map(normalizeChunkItem);
 const lids=new Set();
 for(const item of normalized){if(lids.has(item.lid))throw refuse('invalid_items','duplicate lid');lids.add(item.lid);}
 const digests=[];
 for(const item of normalized)digests.push(await sha256Hex(JSON.stringify(item)));
 const itemsHash=await sha256Hex(JSON.stringify(normalized));
 const plannedJson=normalized.map(item=>JSON.stringify({facts:item.facts,effectiveOn:item.effectiveOn}));
 for(const json of plannedJson)if(new TextEncoder().encode(json).length>4000)throw refuse('invalid_items','planned facts too large');
 const db=handle(env),at=now(),digestOf=new Map(normalized.map((item,i)=>[item.lid,digests[i]]));
 return transact(db,async()=>{
  const out=await readBatch(db,[[markerRow,['C']],
   ['SELECT * FROM personal_import_intent WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]],
   ['SELECT lid,tmdb,identity_kind,admit,item_digest FROM personal_import_chunk_item WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]],
   ['SELECT * FROM personal_import_receipt WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]]]);
  return {marker:out[0].results?.[0]??null,intent:first([out[1]]),items:out[2].results||[],receipt:first([out[3]])};
 },state=>{
  const marker=openMarker(state.marker);
  if(state.intent){
   const byLid=new Map(state.items.map(row=>[row.lid,row]));
   const sameOrigin=state.intent.origin_generated_at===originGeneratedAt&&state.intent.origin_generated_source===originGeneratedSource;
   const sameItems=state.items.length===normalized.length&&normalized.every(item=>{const row=byLid.get(item.lid);return row&&row.item_digest===digestOf.get(item.lid)&&(row.tmdb??null)===(item.tmdb??null)&&(row.identity_kind??null)===(item.identity??null)&&Number(row.admit)===(item.admit?1:0);});
   if(!sameOrigin||state.intent.items_hash!==itemsHash||!sameItems)throw refuse('chunk_conflict');
   if(state.receipt)return {value:{outcome:'sealed',receipt:state.receipt}};
   return {value:{outcome:'intent_replay',replay:true,itemsHash}};
  }
  if(state.receipt)throw refuse('chunk_conflict');
  const batch=[stageCAssertion(marker),['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_import_intent WHERE archive_sha256=? AND chunk_no=?) THEN 1 ELSE 0 END WHERE id=1',[archiveSha,chunk]],['INSERT INTO personal_import_intent (archive_sha256,chunk_no,items_hash,origin_generated_at,origin_generated_source,item_count,opened_at) VALUES (?,?,?,?,?,?,?)',[archiveSha,chunk,itemsHash,originGeneratedAt,originGeneratedSource,normalized.length,at]]];
  normalized.forEach((item,i)=>batch.push(['INSERT INTO personal_import_chunk_item (archive_sha256,chunk_no,lid,tmdb,identity_kind,admit,planned_json,item_digest,state,outcome,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,\'planned\',NULL,1,?)',[archiveSha,chunk,item.lid,item.tmdb,item.identity==='inferred'?'inferred':null,item.admit?1:0,plannedJson[i],digests[i],at]]));
  batch.push(...compat(compatBump));
  return {batch,value:{outcome:'opened',items:normalized.length,itemsHash}};
 });
}
// Record the application of one planned item against its actual completed effects (ADR 0246 decision 10, unit 2):
// the item's fact writes commit separately (by the I1 fact writer at activation), and this record stands only when
// the supplied observations are the retained observations of the planned facts for the named Film AND the stored
// fact/floor state reads back as the declared outcome (new/replaces current or greater; unchanged effective; older
// behind the effective state). A `conflict` item is terminal per item and never carries facts; a watchlist-only item
// has no relational fact and records an explicit outcome with no fact rows. No receipt exists yet: nothing here
// claims atomicity with the terminal seal.
export async function recordChunkItemApplication(env,{archiveSha,chunk,lid,state:itemState='applied',outcome=null,facts=[],filmId=null,verdict=null,now=nowIso,compatBump=true}={}){
 checkSha(archiveSha);checkLid(lid);
 if(!['applied','conflict'].includes(itemState))throw refuse('invalid_item_state',itemState);
 if(itemState==='conflict'&&facts.length)throw refuse('invalid_items','a conflict carries no facts');
 if(itemState==='conflict'&&!outcome)throw refuse('invalid_items','a conflict needs an outcome');
 checkText(outcome,40,'outcome');checkFilmId(filmId);
 for(const fact of facts){
  if(!['rating','watched'].includes(fact?.kind))throw refuse('invalid_item_fact','kind');
  if(typeof fact.observationId!=='string'||!HEX64.test(fact.observationId))throw refuse('invalid_item_fact','observationId');
  if(!['new','replaces','unchanged','older'].includes(fact.outcome))throw refuse('invalid_item_fact','outcome');
 }
 const db=handle(env),at=now();
 const greater=(a,b)=>!a?b:!b?a:(compareObservations(a,b)>=0?a:b);
 return transact(db,async()=>{
  const out=await readBatch(db,[[markerRow,['C']],
   ['SELECT * FROM personal_import_intent WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]],
   ['SELECT * FROM personal_import_chunk_item WHERE archive_sha256=? AND chunk_no=? AND lid=?',[archiveSha,chunk,lid]],
   ['SELECT fact_kind,observation_id,outcome FROM personal_import_chunk_item_fact WHERE archive_sha256=? AND chunk_no=? AND lid=?',[archiveSha,chunk,lid]],
   ['SELECT 1 AS ok FROM personal_import_receipt WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]]]);
  const state={marker:out[0].results?.[0]??null,intent:first([out[1]]),item:first([out[2]]),facts:out[3].results||[],sealed:!!first([out[4]]),expected:{},factRows:{},floorRows:{},claims:[],plan:null,unsettled:new Set(),lineageFilm:null};
  const admissionRow=!!(state.item&&Number(state.item.admit)===1);
  const linkRow=!!(state.item&&state.item.identity_kind==='inferred'&&!admissionRow);
  if(state.intent&&state.item&&state.item.state==='planned'&&(admissionRow||linkRow||(itemState==='applied'&&filmId))){
   const planned=JSON.parse(state.item.planned_json);
   const claimOut=await readBatch(db,[['SELECT film_id,scheme,value FROM film_external_id WHERE trusted=1 AND conflicting=0 AND ((scheme=\'tmdb\' AND value=?) OR (scheme=\'letterboxd\' AND value=?))',[state.item.tmdb??'',lid]]]);
   state.claims=claimOut[0].results||[];
   if(admissionRow){state.plan=await planFor(env,state.item.tmdb,lid);state.unsettled=await admissionUnsettled(db,[lid]);}
   if(linkRow){const lineageOut=await readBatch(db,[['SELECT film_id FROM personal_lineage WHERE legacy_key=?',['lb-'+lid]]]);state.lineageFilm=first([lineageOut[0]])?.film_id??null;}
   if(itemState==='applied'&&filmId){
    for(const kind of relationalKinds(planned.facts))state.expected[kind]=await observe({factKey:filmId,fact:kind,value:planned.facts[kind],observedAt:state.intent.origin_generated_at,source:'letterboxd_export',sourceRef:archiveSha,effectiveOn:planned.effectiveOn?.[kind]??null});
    const kindsJson=JSON.stringify(Object.keys(state.expected));
    if(Object.keys(state.expected).length){
     const extra=await readBatch(db,[
      ['SELECT film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev FROM personal_fact WHERE film_id=? AND kind IN (SELECT value FROM json_each(?))',[filmId,kindsJson]],
      ['SELECT film_id,kind,value,observed_at,source,source_ref,source_key,observation_id FROM personal_floor WHERE film_id=? AND kind IN (SELECT value FROM json_each(?))',[filmId,kindsJson]]]);
     for(const row of extra[0].results||[])state.factRows[row.kind]=rowObservation(row.kind,row);
     for(const row of extra[1].results||[])state.floorRows[row.kind]=rowObservation(row.kind,row);
    }
   }
  }
  return state;
 },state=>{
  const marker=openMarker(state.marker);
  if(!state.intent||!state.item)return {value:{outcome:'absent'}};
  if(state.sealed)return {value:{outcome:'sealed'}};
  if(state.item.state==='conflict')return {value:{outcome:'already_conflict',rev:Number(state.item.rev)}};
  if(state.item.state==='applied'){
   if(verdict!=null&&state.item.verdict&&verdict!==state.item.verdict)throw refuse('chunk_item_conflict',lid);
   const same=state.facts.length===facts.length&&facts.every(fact=>state.facts.some(row=>row.fact_kind===fact.kind&&row.observation_id===fact.observationId&&row.outcome===fact.outcome));
   if(!same)throw refuse('chunk_item_conflict',lid);
   return {value:{outcome:'already_applied',replay:true,rev:Number(state.item.rev)}};
  }
  const planned=JSON.parse(state.item.planned_json),plannedKinds=relationalKinds(planned.facts);
  const admissionApplicable=Number(state.item.admit)===1;
  const linkApplicable=state.item.identity_kind==='inferred'&&!admissionApplicable;
  const bindClaims=film=>{
   const claimFilms=new Set(state.claims.map(row=>row.film_id));
   if(!claimFilms.size)return 'film_unbound';
   if(claimFilms.size>1)return 'film_conflict';
   if(!claimFilms.has(film))return 'film_mismatch';
   return null;
  };
  if(admissionApplicable){
   if(!verdict)throw refuse('verdict_required');
   if(!['admitted','present','other_code','conflict'].includes(verdict))throw refuse('invalid_verdict',verdict);
   if(state.unsettled.has('admission:lid:'+lid))return {value:{outcome:'refused',reason:'admission_unsettled',rev:Number(state.item.rev)}};
   if(!state.plan)return {value:{outcome:'refused',reason:'admission_unavailable',rev:Number(state.item.rev)}};
   if(state.plan.outcome==='held')return {value:{outcome:'refused',reason:'admission_held',rev:Number(state.item.rev)}};
   if(state.plan.outcome==='redirect')return {value:{outcome:'refused',reason:'admission_redirect',rev:Number(state.item.rev)}};
   const cls=planClassOf(state.plan.outcome);
   if(itemState==='applied'&&verdict==='conflict')return {value:{outcome:'refused',reason:'verdict_mismatch',expected:cls,rev:Number(state.item.rev)}};
   if(itemState==='conflict'&&verdict!=='conflict')return {value:{outcome:'refused',reason:'verdict_mismatch',expected:cls,rev:Number(state.item.rev)}};
   if(cls==='absent')return {value:{outcome:'refused',reason:'admission_missing',rev:Number(state.item.rev)}};
   if(cls!==verdictClass(verdict))return {value:{outcome:'refused',reason:'verdict_mismatch',expected:cls,rev:Number(state.item.rev)}};
  }else if(verdict!=null)throw refuse('verdict_not_applicable');
  if(linkApplicable&&itemState==='applied'){
   if(!filmId)throw refuse('film_required');
   const bindFail=bindClaims(filmId);
   if(bindFail)return {value:{outcome:'refused',reason:bindFail,rev:Number(state.item.rev)}};
   if(state.lineageFilm!==filmId)return {value:{outcome:'refused',reason:'link_missing',rev:Number(state.item.rev)}};
  }
  if(itemState==='applied'){
   if(!plannedKinds.length){
    if(facts.length)return {value:{outcome:'refused',reason:'facts_not_planned',rev:Number(state.item.rev)}};
    if(!outcome)return {value:{outcome:'refused',reason:'outcome_required',rev:Number(state.item.rev)}};
    if(admissionApplicable){
     if(!filmId)throw refuse('film_required');
     const bindFail=bindClaims(filmId);
     if(bindFail)return {value:{outcome:'refused',reason:bindFail,rev:Number(state.item.rev)}};
    }
   }else{
    if(!filmId)throw refuse('film_required');
    // The named Film must be the Film the pinned item's trusted claims actually name: every existing claim agrees
    // on one Film, at least one claim exists (the admission/link effect is real, not caller-asserted), and it is this one.
    const bindFail=bindClaims(filmId);
    if(bindFail)return {value:{outcome:'refused',reason:bindFail,rev:Number(state.item.rev)}};
    const suppliedKinds=facts.map(fact=>fact.kind);
    if(facts.length!==plannedKinds.length||suppliedKinds.some(kind=>!plannedKinds.includes(kind)))return {value:{outcome:'refused',reason:'planned_facts_incomplete',rev:Number(state.item.rev)}};
    for(const fact of facts){
     const expected=state.expected[fact.kind];
     if(!expected||fact.observationId!==expected.observationId)throw refuse('chunk_item_conflict',lid);
     const factObs=state.factRows[fact.kind]??null,floorObs=state.floorRows[fact.kind]??null,effective=greater(factObs,floorObs);
     const proof=fact.outcome==='new'||fact.outcome==='replaces'
      ?!!factObs&&(factObs.observationId===expected.observationId||compareObservations(factObs,expected)>0)
      :fact.outcome==='unchanged'
       ?!!effective&&effective.observationId===expected.observationId
       :!!effective&&compareObservations(expected,effective)<0;
     if(!proof)return {value:{outcome:'refused',reason:'readback_failed',kind:fact.kind,rev:Number(state.item.rev)}};
    }
   }
  }
  const batch=[stageCAssertion(marker),revGuard('personal_import_chunk_item','archive_sha256=? AND chunk_no=? AND lid=? AND rev=?',[archiveSha,chunk,lid,Number(state.item.rev)])];
  // Commit-time identity pins: the verdict/link evidence classified in JS must still hold when the batch executes —
  // a competing claim, a redirect, or a moved admission row between read and batch aborts this batch whole.
  const identityTarget=itemState==='applied'?filmId:(admissionApplicable?state.plan?.id??null:null);
  if(identityTarget&&state.item.tmdb){
   // An observed trusted owner claim must still exist at commit (not only be uncontested); a zero-claim target (legitimate conflict/default) stays unpinned.
   const ownerObserved=state.claims.some(row=>row.scheme==='tmdb'&&row.film_id===identityTarget)?1:0;
   batch.push(['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM film_external_id c WHERE c.scheme=\'tmdb\' AND c.value=? AND NOT (c.trusted=1 AND c.conflicting=0 AND c.film_id=?)) AND (?=0 OR EXISTS (SELECT 1 FROM film_external_id c WHERE c.scheme=\'tmdb\' AND c.value=? AND c.film_id=? AND c.trusted=1 AND c.conflicting=0)) THEN 1 ELSE 0 END WHERE id=1',[state.item.tmdb,identityTarget,ownerObserved,state.item.tmdb,identityTarget]]);
   batch.push(['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?) THEN 1 ELSE 0 END WHERE id=1',[identityTarget]]);
  }
  if(admissionApplicable&&verdict){
   if(verdict==='admitted'||verdict==='present')batch.push(['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_rated_admission WHERE tmdb=? AND source_code=? AND film_id=?) THEN 1 ELSE 0 END WHERE id=1',[state.item.tmdb,lid,identityTarget]]);
   else if(verdict==='other_code')batch.push(['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_rated_admission WHERE tmdb=? AND film_id=?) AND NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE tmdb=? AND source_code=?) AND NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE source_code=? AND film_id<>?) THEN 1 ELSE 0 END WHERE id=1',[state.item.tmdb,identityTarget,state.item.tmdb,lid,lid,identityTarget]]);
   else if(verdict==='conflict')batch.push(['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=?) OR EXISTS (SELECT 1 FROM film_rated_admission WHERE source_code=? AND film_id<>?) THEN 1 ELSE 0 END WHERE id=1',[lid,lid,identityTarget]]);
  }
  if(linkApplicable&&itemState==='applied')batch.push(['UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM personal_lineage WHERE legacy_key=? AND film_id=?) THEN 1 ELSE 0 END WHERE id=1',['lb-'+lid,filmId]]);
  for(const fact of facts)batch.push(['INSERT INTO personal_import_chunk_item_fact (archive_sha256,chunk_no,lid,fact_kind,observation_id,outcome) VALUES (?,?,?,?,?,?)',[archiveSha,chunk,lid,fact.kind,fact.observationId,fact.outcome]]);
  batch.push(['UPDATE personal_import_chunk_item SET state=?,outcome=?,film_id=COALESCE(?,film_id),verdict=COALESCE(?,verdict),rev=rev+1,updated_at=? WHERE archive_sha256=? AND chunk_no=? AND lid=? AND rev=?',[itemState,outcome,itemState==='applied'?(plannedKinds.length||admissionApplicable||linkApplicable?filmId:null):(admissionApplicable?state.plan?.id??null:null),verdict,at,archiveSha,chunk,lid,Number(state.item.rev)]]);
  batch.push(...compat(compatBump));
  return {batch,value:{outcome:'recorded',state:itemState,rev:Number(state.item.rev)+1}};
 });
}
// Seal one chunk (ADR 0246 decision 10, unit 1 for the import): the terminal receipt commits in one batch with the Stage C marker, the validated
// documents-manifest pin (when named) and every observed operation-history assertion; the receipt asserts its items rather than containing them —
// every item applied or conflict, every applied item's stored fact rows exactly its planned relational facts — so a receipt that would claim an
// unwritten or unproven effect is refused whole, as is a moved history. A replay after commit answers `already` from the intent's own hash.
export async function sealImportChunk(env,{archiveSha,chunk,historyAssertions=[],manifestId=null,now=nowIso,attempts=RECEIPT_MAX_ATTEMPTS,compatBump=true}={}){
 checkSha(archiveSha);
 if(!Number.isInteger(chunk)||chunk<0||chunk>10000)throw refuse('invalid_chunk');
 if(!Array.isArray(historyAssertions))throw refuse('invalid_history_scope');
 if(!manifestId)throw refuse('manifest_required');
 const db=handle(env),at=now();
 return transact(db,async()=>{
  const out=await readBatch(db,[[markerRow,['C']],
   ['SELECT * FROM personal_import_intent WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]],
   ['SELECT lid,state,planned_json,identity_kind,admit,tmdb,film_id,verdict FROM personal_import_chunk_item WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]],
   ['SELECT lid,fact_kind FROM personal_import_chunk_item_fact WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]],
   ['SELECT * FROM personal_import_receipt WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]]]);
  const histories=[];
  for(const assertion of historyAssertions)histories.push(await historyHolds(db,assertion));
  const pin=await manifestPin(db,manifestId);
  const admissionItems=out[2].results.filter(item=>Number(item.admit)===1);
  const plans=new Map();
  for(const item of admissionItems)plans.set(item.lid,await planFor(env,item.tmdb,item.lid));
  const unsettled=await admissionUnsettled(db,admissionItems.map(item=>item.lid));
  const linkItems=out[2].results.filter(item=>item.state==='applied'&&item.identity_kind==='inferred'&&Number(item.admit)!==1);
  const lineage=new Map(),tmdbClaims=new Map();
  if(linkItems.length||admissionItems.length){
   const extra=await readBatch(db,[
    ['SELECT legacy_key,film_id FROM personal_lineage WHERE legacy_key IN (SELECT \'lb-\'||value FROM json_each(?))',[JSON.stringify(linkItems.map(item=>item.lid))]],
    ['SELECT film_id,value FROM film_external_id WHERE scheme=\'tmdb\' AND trusted=1 AND conflicting=0 AND value IN (SELECT value FROM json_each(?))',[JSON.stringify([...new Set(out[2].results.map(item=>item.tmdb).filter(Boolean))])]]]);
   for(const row of extra[0].results||[])lineage.set(row.legacy_key,row.film_id);
   for(const row of extra[1].results||[]){if(!tmdbClaims.has(row.value))tmdbClaims.set(row.value,new Set());tmdbClaims.get(row.value).add(row.film_id);}
  }
  return {marker:out[0].results?.[0]??null,intent:first([out[1]]),items:out[2].results||[],itemFacts:out[3].results||[],receipt:first([out[4]]),manifestPin:pin.pin,manifestReason:pin.reason,histories,plans,unsettled,lineage,tmdbClaims};
 },state=>{
  const marker=openMarker(state.marker);
  if(!state.intent)return {value:{outcome:'absent'}};
  if(state.receipt)return {value:{outcome:'already',replay:true,receipt:state.receipt}};
  const planned=state.items.filter(item=>item.state==='planned').map(item=>item.lid);
  if(planned.length)return {value:{outcome:'refused',reason:'items_incomplete',planned}};
  const unproven=[];
  for(const item of state.items){
   if(item.state!=='applied')continue;
   const want=relationalKinds(JSON.parse(item.planned_json).facts).sort().join(',');
   const got=state.itemFacts.filter(row=>row.lid===item.lid).map(row=>row.fact_kind).sort().join(',');
   if(want!==got)unproven.push(item.lid);
  }
  if(unproven.length)return {value:{outcome:'refused',reason:'items_unproven',items:unproven}};
  // The retained verdict must still classify exactly so against current admission evidence at seal time, under the
  // planner's own target resolution — a changed verdict, a held/redirected target or a moved claim cannot seal.
  const verdictMissing=[],verdictBad=[],linkBad=[];
  for(const item of state.items){
   if(Number(item.admit)===1){
    if(!item.verdict){verdictMissing.push(item.lid);continue;}
    const plan=state.plans.get(item.lid)??null;
    const cls=!plan||plan.outcome==='held'||plan.outcome==='redirect'?null:planClassOf(plan.outcome);
    if(state.unsettled.has('admission:lid:'+item.lid)||!cls||cls==='absent'||cls!==verdictClass(item.verdict)||(item.film_id&&plan.id&&item.film_id!==plan.id))verdictBad.push(item.lid);
   }else if(item.identity_kind==='inferred'&&item.state==='applied'){
    const claimFilms=state.tmdbClaims.get(item.tmdb);
    if(!item.film_id||!claimFilms?.has(item.film_id)||state.lineage.get('lb-'+item.lid)!==item.film_id)linkBad.push(item.lid);
   }
  }
  if(verdictMissing.length)return {value:{outcome:'refused',reason:'verdict_missing',items:verdictMissing}};
  if(verdictBad.length)return {value:{outcome:'refused',reason:'verdict_evidence_missing',items:verdictBad}};
  if(linkBad.length)return {value:{outcome:'refused',reason:'link_evidence_missing',items:linkBad}};
  // Every admission-affecting item (inferred identity or an admit) must carry its own reconciled history assertion
  // under its retained admission operation key; a seal without the applicable guards is refused whole.
  const missing=state.items.filter(item=>Number(item.admit)===1)
   .filter(item=>!historyAssertions.some(assertion=>assertion.origin===RATED_ADMISSION_ORIGIN&&assertion.operationKey==='admission:lid:'+item.lid))
   .map(item=>item.lid);
  if(missing.length)return {value:{outcome:'refused',reason:'applicable_guard_missing',items:missing}};
  if(state.histories.some(ok=>!ok))return {value:{outcome:'refused',reason:'history_moved'}};
  if(!state.manifestPin)return {value:{outcome:'refused',reason:state.manifestReason||'manifest_incomplete'}};
  const conflicts=state.items.filter(item=>item.state==='conflict').length;
  const batch=[stageCAssertion(marker),...historyAssertions.map(assertion=>historyStatement(assertion)),manifestGuardStatement(state.manifestPin),
   ...(state.items.some(item=>item.film_id)||state.items.some(item=>item.verdict)?sealIdentityGuards(archiveSha,chunk,state.items.filter(item=>item.film_id&&item.tmdb&&state.tmdbClaims.get(item.tmdb)?.has(item.film_id)).map(item=>item.lid)):[])];
  batch.push(['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_import_receipt WHERE archive_sha256=? AND chunk_no=?) THEN 1 ELSE 0 END WHERE id=1',[archiveSha,chunk]],['INSERT INTO personal_import_receipt (archive_sha256,chunk_no,items_hash,committed_at,item_count,conflict_count) VALUES (?,?,?,?,?,?)',[archiveSha,chunk,state.intent.items_hash,at,state.items.length,conflicts]]);
  batch.push(...compat(compatBump));
  return {batch,value:{outcome:'sealed',receipt:{archive_sha256:archiveSha,chunk_no:chunk,items_hash:state.intent.items_hash,committed_at:at,item_count:state.items.length,conflict_count:conflicts}}};
 },{attempts});
}
export async function readImportChunk(env,archiveSha,chunk){
 checkSha(archiveSha);
 const db=handle(env);
 const out=await readBatch(db,[[markerRow,['C']],
  ['SELECT * FROM personal_import_intent WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]],
  ['SELECT * FROM personal_import_chunk_item WHERE archive_sha256=? AND chunk_no=? ORDER BY lid',[archiveSha,chunk]],
  ['SELECT * FROM personal_import_chunk_item_fact WHERE archive_sha256=? AND chunk_no=? ORDER BY lid,fact_kind',[archiveSha,chunk]],
  ['SELECT * FROM personal_import_receipt WHERE archive_sha256=? AND chunk_no=?',[archiveSha,chunk]]]);
 openMarker(out[0].results?.[0]??null);
 return {intent:first([out[1]]),items:out[2].results||[],facts:out[3].results||[],receipt:first([out[4]])};
}

// ---- executor mode, sync run lease, orchestration control ----
// An absent executor row is the retained absent document: mode `external`, epoch 0.
const EXECUTOR_DEFAULT=Object.freeze({id:1,mode:'external',from_mode:null,target_mode:null,epoch:0,drain:null,drain_checked_at:null,changed_at:null,completed_at:null,rev:0});
export async function readExecutor(env){
 const {authority,row}=await authorityRow(handle(env),'SELECT * FROM personal_executor WHERE id=1',[]);
 return authority==='doc'?{...EXECUTOR_DEFAULT}:(row??{...EXECUTOR_DEFAULT});
}
// The authority a control-plane reader serves, named by the marker alone, read in ONE batch with the row so a
// hold/generation change between batches can never return rows from a no-longer-admitted authority: rows only
// while Stage C stands open at its flip generation; the absent-document defaults only before any flip is recorded
// (or the schema is absent); a recorded flip that is held or moved is a typed refusal, never a silent default.
async function authorityRow(db,sql,params){
 let out;
 try{out=await readBatch(db,[[markerRow,['C']],[sql,params]]);}
 catch(error){if(error instanceof PersonalControlError&&error.code==='stage_not_open')return {authority:'doc',row:null};throw error;}
 const mrow=out[0].results?.[0]??null,marker=markerState(mrow);
 if(marker.open)return {authority:'rows',row:first([out[1]])};
 if(mrow&&mrow.flip_generation!=null)throw refuse(marker.reason,marker.detail);
 return {authority:'doc',row:null};
}
const executorEpochGuard=epoch=>['UPDATE personal_guard SET ok=CASE WHEN ((NOT EXISTS (SELECT 1 FROM personal_executor WHERE id=1) AND ?=0) OR EXISTS (SELECT 1 FROM personal_executor WHERE id=1 AND epoch=? AND mode=\'external\')) THEN 1 ELSE 0 END WHERE id=1',[epoch,epoch]];
// The owner's executor mode switch, retained transitions (ADR 0089/0090): `close_admission` opens a switch at epoch+1 (the retired `cloudflare` executor can no longer be entered), `complete`
// lands on the target at the same epoch only with a verified drain — an unverified attempt records its drain state and refuses, exactly as the document form does.
export async function switchExecutor(env,{action,target=null,expectedRev,drain=null,now=nowIso,compatBump=true}={}){
 if(!['close_admission','complete'].includes(action))throw refuse('invalid_action',action);
 if(!Number.isInteger(expectedRev)||expectedRev<0)throw refuse('invalid_revision');
 const db=handle(env),at=now();
 return transact(db,async()=>{
  const out=await readBatch(db,[[markerRow,['C']],['SELECT * FROM personal_executor WHERE id=1',[]]]);
  return {marker:out[0].results?.[0]??null,row:first([out[1]])};
 },state=>{
  const marker=openMarker(state.marker),current=state.row??EXECUTOR_DEFAULT;
  if(Number(current.rev)!==expectedRev)return {value:{outcome:'stale_revision',mode:current.mode,epoch:Number(current.epoch),rev:Number(current.rev)}};
  const guard=stageCAssertion(marker);
  const write=sets=>state.row
   ?[guard,revGuard('personal_executor','id=1 AND rev=?',[expectedRev]),['UPDATE personal_executor SET '+sets.sql+',rev=rev+1 WHERE id=1 AND rev=?',[...sets.params,expectedRev]],...compat(compatBump)]
   :[guard,['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_executor WHERE id=1) THEN 1 ELSE 0 END WHERE id=1',[]],['INSERT INTO personal_executor (id,mode,from_mode,target_mode,epoch,drain,drain_checked_at,changed_at,completed_at,rev) VALUES (1,?,?,?,?,?,?,?,?,1)',sets.insert],...compat(compatBump)];
  if(action==='close_admission'){
   if(target==='cloudflare')return {value:{outcome:'refused',reason:'legacy_executor_retired',mode:current.mode,epoch:Number(current.epoch)}};
   if(!['external','cloudflare'].includes(target))throw refuse('invalid_target',target);
   if(current.mode==='switching')return {value:{outcome:'refused',reason:'switch_open',mode:current.mode,epoch:Number(current.epoch)}};
   if(current.mode===target)return {value:{outcome:'refused',reason:'already_in_mode',mode:current.mode,epoch:Number(current.epoch)}};
   const epoch=Number(current.epoch)+1;
   return {batch:write({sql:'mode=\'switching\',from_mode=?,target_mode=?,epoch=?,drain=NULL,drain_checked_at=NULL,changed_at=?,completed_at=NULL',params:[current.mode,target,epoch,at],insert:['switching',current.mode,target,epoch,null,null,at,null]}),value:{outcome:'switched',mode:'switching',target,epoch,rev:expectedRev+1}};
  }
  if(current.mode!=='switching')return {value:{outcome:'refused',reason:'not_switching',mode:current.mode,epoch:Number(current.epoch)}};
  if(current.target_mode==='cloudflare')return {value:{outcome:'refused',reason:'legacy_executor_retired',mode:current.mode,epoch:Number(current.epoch)}};
  if(drain!=='verified'){
   if(drain&&drain!==current.drain)return {batch:write({sql:'drain=?,drain_checked_at=?',params:[drain,at],insert:[current.mode,current.from_mode,current.target_mode,Number(current.epoch),drain,at,current.changed_at,null]}),value:{outcome:'refused',reason:'drain_not_verified',drain,mode:current.mode,epoch:Number(current.epoch),rev:expectedRev+1,recorded:true}};
   return {value:{outcome:'refused',reason:'drain_not_verified',drain:current.drain,mode:current.mode,epoch:Number(current.epoch)}};
  }
  const targetMode=current.target_mode;
  return {batch:write({sql:'mode=?,from_mode=?,target_mode=NULL,epoch=?,drain=\'verified\',changed_at=?,completed_at=?',params:[targetMode,current.from_mode,Number(current.epoch),current.changed_at,at],insert:[targetMode,current.from_mode,null,Number(current.epoch),'verified',current.drain_checked_at,current.changed_at,at]}),value:{outcome:'completed',mode:targetMode,epoch:Number(current.epoch),rev:expectedRev+1}};
 });
}
const RUN_COLS='run_id,trigger,state,phase,epoch,lease_step,lease_expires_at,publication_mode,diary_pages_read,checkpoint_diary_next_page,checkpoint_diary_mode,outcome,cause,interrupted_phase,isolation_json,last_error_at,last_error_phase,last_error_message,started_at,updated_at,finished_at,closed_at,rev';
async function runRead(db,runId){
 const out=await readBatch(db,[[markerRow,['C']],['SELECT '+RUN_COLS+' FROM personal_sync_run WHERE run_id=?',[runId]],['SELECT mode,epoch,rev FROM personal_executor WHERE id=1',[]],['SELECT run_id FROM personal_sync_run WHERE state=\'running\' ORDER BY started_at,run_id LIMIT 1',[]]]);
 return {marker:out[0].results?.[0]??null,run:first([out[1]]),executor:first([out[2]]),activeRun:first([out[3]])};
}
const effectiveEpoch=executor=>executor?Number(executor.epoch):0;
const effectiveMode=executor=>executor?executor.mode:'external';
export async function readRun(env,runId){
 checkText(runId,80,'runId');
 const state=await runRead(handle(env),runId);openMarker(state.marker);return state.run;
}
export async function currentRun(env){
 const db=handle(env);
 const out=await readBatch(db,[[markerRow,['C']],['SELECT '+RUN_COLS+' FROM personal_sync_run ORDER BY started_at DESC,run_id DESC LIMIT 1',[]]]);
 openMarker(out[0].results?.[0]??null);return first([out[1]]);
}
// Start one run under the executor epoch read (an absent executor row is epoch 0). A stale epoch fences the whole write; a replayed start answers `already_run`.
export async function startRun(env,{runId,trigger=null,epoch,now=nowIso,publicationMode=null,compatBump=true}={}){
 checkText(runId,80,'runId');checkText(trigger,40,'trigger');
 if(!Number.isInteger(epoch)||epoch<0)throw refuse('invalid_epoch');
 if(publicationMode!==null&&publicationMode!==2)throw refuse('invalid_publication_mode');
 const db=handle(env),at=now();
 return transact(db,()=>runRead(db,runId),state=>{
  const marker=openMarker(state.marker);
  if(state.run)return {value:{outcome:'already_run',replay:true,runId,rev:Number(state.run.rev),state:state.run.state}};
  if(state.activeRun)return {value:{outcome:'run_active',runId:state.activeRun.run_id}};
  if(effectiveEpoch(state.executor)!==epoch)return {value:{outcome:'epoch_fence',executorEpoch:effectiveEpoch(state.executor)}};
  if(effectiveMode(state.executor)!=='external')return {value:{outcome:'mode_fence',mode:effectiveMode(state.executor),executorEpoch:effectiveEpoch(state.executor)}};
  return {batch:[stageCAssertion(marker),executorEpochGuard(epoch),['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_sync_run WHERE state=\'running\') THEN 1 ELSE 0 END WHERE id=1',[]],['INSERT INTO personal_sync_run (run_id,trigger,state,phase,epoch,lease_step,lease_expires_at,publication_mode,diary_pages_read,started_at,updated_at,rev) VALUES (?,?,\'running\',\'diary\',?,NULL,NULL,?,0,?,?,1)',[runId,trigger,epoch,publicationMode,at,at]],...compat(compatBump)],value:{outcome:'started',runId,rev:1}};
 });
}
// Acquire the one step lease of a run (the retained `lease.step` compare-and-swap): a live lease answers `busy` with its expiry, an expired one is free, the owner's own replay answers
// `already_owner`, and every later write of the step is bound to this revision and epoch.
export async function acquireRunLease(env,{runId,stepId,epoch,leaseMs=RUN_LEASE_MS,now=nowIso,compatBump=true}={}){
 checkText(runId,80,'runId');checkText(stepId,80,'stepId');
 if(!Number.isInteger(epoch)||epoch<0)throw refuse('invalid_epoch');
 if(!Number.isInteger(leaseMs)||leaseMs<=0)throw refuse('invalid_lease');
 const db=handle(env),at=now(),atMs=isoMs(at),expires=toIso(atMs+leaseMs);
 return transact(db,()=>runRead(db,runId),state=>{
  const marker=openMarker(state.marker),run=state.run;
  if(!run)return {value:{outcome:'absent'}};
  if(run.state!=='running')return {value:{outcome:'run_closed',state:run.state}};
  if(Number(run.epoch)!==epoch||effectiveEpoch(state.executor)!==epoch)return {value:{outcome:'epoch_fence',runEpoch:Number(run.epoch),executorEpoch:effectiveEpoch(state.executor)}};
  const leaseLive=run.lease_expires_at&&Date.parse(run.lease_expires_at)>atMs;
  if(run.lease_step&&run.lease_expires_at&&Date.parse(run.lease_expires_at)<=atMs)return {value:{outcome:'run_stale',rev:Number(run.rev)}};
  if(run.lease_step===stepId&&leaseLive)return {value:{outcome:'already_owner',replay:true,expiresAt:run.lease_expires_at,rev:Number(run.rev)}};
  if(leaseLive)return {value:{outcome:'busy',retryAt:run.lease_expires_at,rev:Number(run.rev)}};
  return {batch:[stageCAssertion(marker),executorEpochGuard(epoch),revGuard('personal_sync_run','run_id=? AND rev=?',[runId,Number(run.rev)]),['UPDATE personal_sync_run SET lease_step=?,lease_expires_at=?,updated_at=?,rev=rev+1 WHERE run_id=? AND rev=? AND epoch=?',[stepId,expires,at,runId,Number(run.rev),epoch]],...compat(compatBump)],value:{outcome:'leased',stepId,expiresAt:expires,rev:Number(run.rev)+1}};
 });
}
function runPatch(row,patch){
 const sets=[],params=[];
 if(patch.phase!==undefined){if(!['diary','removal'].includes(patch.phase))throw refuse('invalid_phase',patch.phase);sets.push('phase=?');params.push(patch.phase);}
 if(patch.checkpointDiaryNextPage!==undefined){if(patch.checkpointDiaryNextPage!==null&&(!Number.isInteger(patch.checkpointDiaryNextPage)||patch.checkpointDiaryNextPage<1))throw refuse('invalid_checkpoint');sets.push('checkpoint_diary_next_page=?');params.push(patch.checkpointDiaryNextPage);}
 if(patch.checkpointDiaryMode!==undefined){checkText(patch.checkpointDiaryMode,40,'checkpointDiaryMode');sets.push('checkpoint_diary_mode=?');params.push(patch.checkpointDiaryMode);}
 if(patch.diaryPagesRead!==undefined){if(!Number.isInteger(patch.diaryPagesRead)||patch.diaryPagesRead<0)throw refuse('invalid_checkpoint');sets.push('diary_pages_read=?');params.push(patch.diaryPagesRead);}
 if(patch.outcome!==undefined){checkText(patch.outcome,200,'outcome');sets.push('outcome=?');params.push(patch.outcome);}
 if(patch.cause!==undefined){checkText(patch.cause,200,'cause');sets.push('cause=?');params.push(patch.cause);}
 if(patch.isolation!==undefined){const json=patch.isolation===null?null:JSON.stringify(patch.isolation);if(json&&json.length>4000)throw refuse('invalid_isolation');sets.push('isolation_json=?');params.push(json);}
 if(patch.lastError!==undefined){
  if(patch.lastError===null){sets.push('last_error_at=NULL,last_error_phase=NULL,last_error_message=NULL');}
  else{checkIso(patch.lastError.at,'lastError.at');checkText(patch.lastError.phase??null,40,'lastError.phase');checkText(String(patch.lastError.message??'').slice(0,160),160,'lastError.message');sets.push('last_error_at=?,last_error_phase=?,last_error_message=?');params.push(patch.lastError.at,patch.lastError.phase??null,String(patch.lastError.message??'').slice(0,160));}
 }
 return {sets,params};
}
// The only writes a step makes to its run record (the retained lease-owner rule): the lease must still be this step's and unexpired, the revision and the executor epoch must still hold, or the
// write is refused whole (`not_owner` / `lease_lost` / `epoch_fence`) and the step replans. Release and finish are the same guarded shape with the lease cleared.
export async function writeRunRecord(env,{runId,stepId,epoch,patch={},now=nowIso,compatBump=true}={}){
 checkText(runId,80,'runId');checkText(stepId,80,'stepId');runPatch({},patch);
 const db=handle(env);
 return transact(db,()=>runRead(db,runId),state=>{
  const atNow=now(),marker=openMarker(state.marker),run=state.run;
  if(!run)return {value:{outcome:'absent'}};
  if(run.lease_step!==stepId)return {value:{outcome:'not_owner',rev:Number(run.rev)}};
  if(!run.lease_expires_at||Date.parse(run.lease_expires_at)<=isoMs(atNow))return {value:{outcome:'lease_lost',rev:Number(run.rev)}};
  if(Number(run.epoch)!==epoch||effectiveEpoch(state.executor)!==epoch)return {value:{outcome:'epoch_fence',rev:Number(run.rev)}};
  const {sets,params}=runPatch(run,patch);
  return {batch:[stageCAssertion(marker),executorEpochGuard(epoch),revGuard('personal_sync_run','run_id=? AND rev=?',[runId,Number(run.rev)]),['UPDATE personal_sync_run SET '+[...sets,'updated_at=?','rev=rev+1'].join(',')+' WHERE run_id=? AND rev=? AND lease_step=? AND epoch=?',[...params,atNow,runId,Number(run.rev),stepId,epoch]],...compat(compatBump)],value:{outcome:'written',rev:Number(run.rev)+1}};
 });
}
export async function releaseRunLease(env,{runId,stepId,epoch,patch={},now=nowIso,compatBump=true}={}){
 checkText(runId,80,'runId');checkText(stepId,80,'stepId');runPatch({},patch);
 const db=handle(env);
 return transact(db,()=>runRead(db,runId),state=>{
  const atNow=now(),marker=openMarker(state.marker),run=state.run;
  if(!run)return {value:{outcome:'absent'}};
  if(run.lease_step===null)return {value:{outcome:'already_released',rev:Number(run.rev)}};
  if(run.lease_step!==stepId)return {value:{outcome:'not_owner',rev:Number(run.rev)}};
  if(!run.lease_expires_at||Date.parse(run.lease_expires_at)<=isoMs(atNow))return {value:{outcome:'lease_lost',rev:Number(run.rev)}};
  if(Number(run.epoch)!==epoch||effectiveEpoch(state.executor)!==epoch)return {value:{outcome:'epoch_fence',rev:Number(run.rev)}};
  const {sets,params}=runPatch(run,patch);
  const setSql=['lease_step=NULL','lease_expires_at=NULL',...sets,'updated_at=?','rev=rev+1'].join(',');
  return {batch:[stageCAssertion(marker),executorEpochGuard(epoch),revGuard('personal_sync_run','run_id=? AND rev=?',[runId,Number(run.rev)]),['UPDATE personal_sync_run SET '+setSql+' WHERE run_id=? AND rev=? AND lease_step=? AND epoch=?',[...params,atNow,runId,Number(run.rev),stepId,epoch]],...compat(compatBump)],value:{outcome:'released',rev:Number(run.rev)+1}};
 });
}
export async function finishRun(env,{runId,stepId,epoch,state='finished',outcome=null,cause=null,now=nowIso,compatBump=true}={}){
 checkText(runId,80,'runId');checkText(stepId,80,'stepId');
 if(!['finished','error'].includes(state))throw refuse('invalid_run_state',state);
 checkText(outcome,200,'outcome');checkText(cause,200,'cause');
 const db=handle(env),at=now();
 return transact(db,()=>runRead(db,runId),stateRow=>{
  const marker=openMarker(stateRow.marker),run=stateRow.run;
  if(!run)return {value:{outcome:'absent'}};
  if(run.state!=='running')return {value:{outcome:'already_closed',state:run.state,rev:Number(run.rev)}};
  if(run.lease_step!==stepId)return {value:{outcome:'not_owner',rev:Number(run.rev)}};
  if(!run.lease_expires_at||Date.parse(run.lease_expires_at)<=isoMs(now()))return {value:{outcome:'lease_lost',rev:Number(run.rev)}};
  if(Number(run.epoch)!==epoch||effectiveEpoch(stateRow.executor)!==epoch)return {value:{outcome:'epoch_fence',rev:Number(run.rev)}};
  return {batch:[stageCAssertion(marker),executorEpochGuard(epoch),revGuard('personal_sync_run','run_id=? AND rev=?',[runId,Number(run.rev)]),['UPDATE personal_sync_run SET state=?,phase=\'done\',lease_step=NULL,lease_expires_at=NULL,outcome=?,cause=?,finished_at=?,updated_at=?,rev=rev+1 WHERE run_id=? AND rev=? AND lease_step=? AND epoch=?',[state,outcome,cause,at,at,runId,Number(run.rev),stepId,epoch]],...compat(compatBump)],value:{outcome:'finished',state,rev:Number(run.rev)+1}};
 });
}
// Close a run whose step never reported (the retained interrupted close): revision compare-and-swap only, the cause and interrupted phase recorded, state `unknown` — never a success.
export async function closeRunUnknown(env,{runId,expectedRev,cause,interruptedPhase=null,isolation=null,now=nowIso,compatBump=true}={}){
 checkText(runId,80,'runId');checkText(cause,200,'cause');checkText(interruptedPhase,40,'interruptedPhase');
 const isolationJson=isolation===null||isolation===undefined?null:JSON.stringify(isolation);
 if(isolationJson&&isolationJson.length>4000)throw refuse('invalid_isolation');
 const db=handle(env),at=now();
 return transact(db,()=>runRead(db,runId),state=>{
  const marker=openMarker(state.marker),run=state.run;
  if(!run)return {value:{outcome:'absent'}};
  if(run.state!=='running')return {value:{outcome:'already_closed',state:run.state,rev:Number(run.rev)}};
  if(Number(run.rev)!==expectedRev)return {value:{outcome:'stale_revision',rev:Number(run.rev)}};
  if(run.lease_expires_at&&Date.parse(run.lease_expires_at)>isoMs(now()))return {value:{outcome:'lease_live',retryAt:run.lease_expires_at,rev:Number(run.rev)}};
  return {batch:[stageCAssertion(marker),revGuard('personal_sync_run','run_id=? AND rev=?',[runId,expectedRev]),['UPDATE personal_sync_run SET state=\'unknown\',phase=\'done\',lease_step=NULL,lease_expires_at=NULL,cause=?,interrupted_phase=?,isolation_json=COALESCE(?,isolation_json),closed_at=?,updated_at=?,rev=rev+1 WHERE run_id=? AND rev=?',[cause,interruptedPhase,isolationJson,at,at,runId,expectedRev]],...compat(compatBump)],value:{outcome:'closed_unknown',rev:expectedRev+1}};
 });
}
const ORCH_COLS='id,run_key,series,instance_id,epoch,phase,run_id,checkpoint_json,budget_consecutive,budget_total,budget_fingerprint,budget_last_failure_at,cooldown_until,quarantine_json,failure_json,last_durable_progress_at,next_wake_at,last_step,done_at,rev,updated_at';
const orchDefault=()=>({id:1,run_key:null,series:0,instance_id:null,epoch:null,phase:'idle',run_id:null,checkpoint_json:null,budget_consecutive:0,budget_total:0,budget_fingerprint:null,budget_last_failure_at:null,cooldown_until:null,quarantine_json:null,failure_json:null,last_durable_progress_at:null,next_wake_at:null,last_step:null,done_at:null,rev:0,updated_at:null});
export async function readOrchestration(env){
 const {authority,row}=await authorityRow(handle(env),'SELECT '+ORCH_COLS+' FROM personal_orchestration WHERE id=1',[]);
 return authority==='doc'?orchDefault():(row??orchDefault());
}
async function orchRead(db){
 const out=await readBatch(db,[[markerRow,['C']],['SELECT '+ORCH_COLS+' FROM personal_orchestration WHERE id=1',[]]]);
 return {marker:out[0].results?.[0]??null,row:first([out[1]])};
}
function orchWriteBatch(state,marker,{sets,params,insertRow,at,compatBump}){
 const guard=stageCAssertion(marker);
 if(!state.row)return [guard,['UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_orchestration WHERE id=1) THEN 1 ELSE 0 END WHERE id=1',[]],['INSERT INTO personal_orchestration ('+ORCH_COLS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',insertRow],...compat(compatBump)];
 return [guard,revGuard('personal_orchestration','id=1 AND rev=?',[Number(state.row.rev)]),['UPDATE personal_orchestration SET '+sets.join(',')+',rev=rev+1,updated_at=? WHERE id=1 AND rev=?',[...params,at,Number(state.row.rev)]],...compat(compatBump)];
}
// Charge one failure against the retained orchestration budget (consecutive 5 / total 12, cooldowns and quarantine scopes decided by the shared policy code, never re-derived here). The budget,
// cooldown and quarantine land in the one control row; `failureClass` refuses an unknown code before anything is written.
export async function recordOrchestrationFailure(env,{expectedRev,code,phase=null,checkpoint=null,now=nowIso,random,compatBump=true}={}){
 if(!Number.isInteger(expectedRev)||expectedRev<0)throw refuse('invalid_revision');
 failureClass(code); // typed refusal of an unknown code, before any read or write
 const db=handle(env),at=now(),nowMs=isoMs(at);
 return transact(db,()=>orchRead(db),state=>{
  const marker=openMarker(state.marker),current=state.row??orchDefault();
  if(Number(current.rev)!==expectedRev)return {value:{outcome:'stale_revision',rev:Number(current.rev)}};
  const budget={consecutive:Number(current.budget_consecutive),total:Number(current.budget_total),fingerprint:current.budget_fingerprint,lastFailureAt:current.budget_last_failure_at};
  const result=applyFailure(budget,{code},{now:nowMs,phase,checkpoint,...(random?{random}:{})});
  const failureJson=JSON.stringify({code,at});
  if(!state.row){
   const row=[1,current.run_key,current.series,current.instance_id,current.epoch,current.phase,current.run_id,current.checkpoint_json,result.budget.consecutive,result.budget.total,result.budget.fingerprint,result.budget.lastFailureAt,result.cooldownUntil,result.quarantine?JSON.stringify(result.quarantine):null,failureJson,current.last_durable_progress_at,current.next_wake_at,current.last_step,current.done_at,1,at];
   return {batch:orchWriteBatch(state,marker,{insertRow:row,at,compatBump,sets:[],params:[]}),value:{outcome:'charged',budget:result.budget,cooldownUntil:result.cooldownUntil,quarantine:result.quarantine,rev:1}};
  }
  const sets=['budget_consecutive=?','budget_total=?','budget_fingerprint=?','budget_last_failure_at=?','cooldown_until=?','quarantine_json=?','failure_json=?'];
  const params=[result.budget.consecutive,result.budget.total,result.budget.fingerprint,result.budget.lastFailureAt,result.cooldownUntil,result.quarantine?JSON.stringify(result.quarantine):null,failureJson];
  return {batch:orchWriteBatch(state,marker,{sets,params,at,compatBump}),value:{outcome:'charged',budget:result.budget,cooldownUntil:result.cooldownUntil,quarantine:result.quarantine,rev:expectedRev+1}};
 });
}
// Durable progress resets only the consecutive counter (the retained policy rule); total resets with a new run key through `clearOrchestrationQuarantine`/the workflow's own record.
export async function recordOrchestrationProgress(env,{expectedRev,now=nowIso,compatBump=true}={}){
 if(!Number.isInteger(expectedRev)||expectedRev<0)throw refuse('invalid_revision');
 const db=handle(env),at=now();
 return transact(db,()=>orchRead(db),state=>{
  const marker=openMarker(state.marker),current=state.row??orchDefault();
  if(Number(current.rev)!==expectedRev)return {value:{outcome:'stale_revision',rev:Number(current.rev)}};
  const budget=applyProgress({consecutive:Number(current.budget_consecutive),total:Number(current.budget_total),fingerprint:current.budget_fingerprint,lastFailureAt:current.budget_last_failure_at});
  const sets=['budget_consecutive=?','last_durable_progress_at=?'],params=[budget.consecutive,at];
  const insertRow=[1,current.run_key,current.series,current.instance_id,current.epoch,current.phase,current.run_id,current.checkpoint_json,budget.consecutive,budget.total,current.budget_fingerprint,current.budget_last_failure_at,current.cooldown_until,current.quarantine_json,current.failure_json,at,current.next_wake_at,current.last_step,current.done_at,1,at];
  return {batch:orchWriteBatch(state,marker,{sets,params,insertRow,at,compatBump}),value:{outcome:'progress',budget,rev:expectedRev+1}};
 });
}
// The owner's quarantine clear of the control record (the retained explicit action that runs no step): quarantine, failure record and cooldown clear and the budget empties, in one revision-guarded
// write. Clearing a run's isolation is a lease-owner run write (`writeRunRecord` patch `isolation: null`); the two never silently stand for each other.
export async function clearOrchestrationQuarantine(env,{expectedRev,now=nowIso,compatBump=true}={}){
 if(!Number.isInteger(expectedRev)||expectedRev<0)throw refuse('invalid_revision');
 const db=handle(env),at=now(),empty=emptyBudget();
 return transact(db,()=>orchRead(db),state=>{
  const marker=openMarker(state.marker),current=state.row??orchDefault();
  if(Number(current.rev)!==expectedRev)return {value:{outcome:'stale_revision',rev:Number(current.rev)}};
  const sets=['quarantine_json=NULL','failure_json=NULL','cooldown_until=NULL','budget_consecutive=?','budget_total=?','budget_fingerprint=?','budget_last_failure_at=?'];
  const params=[empty.consecutive,empty.total,empty.fingerprint,empty.lastFailureAt];
  const insertRow=[1,current.run_key,current.series,current.instance_id,current.epoch,current.phase,current.run_id,current.checkpoint_json,empty.consecutive,empty.total,empty.fingerprint,empty.lastFailureAt,null,null,null,current.last_durable_progress_at,current.next_wake_at,current.last_step,current.done_at,1,at];
  return {batch:orchWriteBatch(state,marker,{sets,params,insertRow,at,compatBump}),value:{outcome:'cleared',rev:expectedRev+1}};
 });
}
export {BUDGET_CAPS};
