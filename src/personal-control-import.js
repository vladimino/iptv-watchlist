// AIR-911 (ADR 0246 G2, Stage C). The create-only baseline IMPORT PACKAGE of the legacy Personal control and import state,
// built from one verified freeze (src/personal-control-freeze.js), plus the readback classifier, the chunk runner and the
// freeze-to-freeze DELTA planner that G3 consumes. OFFLINE and INERT: nothing in the Worker imports this module and no script
// runs it against production; the only callers are tests (scratch D1 over the real migration chain) and a future owner-approved
// L3 operator. Building a package performs no I/O; running a chunk needs an explicit database handle and is exercised on
// scratch databases only.
//
// Create-only. Every statement is a plain INSERT. Each batch starts with one guard that passes only while Personal stage C has
// no recorded flip (the marker row absent, or closed and never flipped) and the legacy ratings authority is d1/open. The
// I5b OPEN writers are not used: they require Stage C OPEN; G2 is the pre-flip import.
//
// Sealed chunks are reconstructed from receipt.entries (intent documents list lids and itemsHash, not planned items). Unsealed
// intents stay pending. migration.json and chunks/*.candidates.json have no table and are excluded. Reservations, in-flight
// candidates, running leases and provenance timestamps are preserved, not reset.
import {canonicalJson,sectionDigest} from './personal-baseline.js';
import {DOCUMENT_KEYS} from './personal-control-freeze.js';
import {diaryClassOf} from './personal-control.js';

export const IMPORT_PACKAGE_VERSION=1;
export const DEFAULT_CHUNK_STATEMENTS=40;
export const MAX_CHUNK_STATEMENTS=90;

export class PersonalControlImportError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalControlImportError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalControlImportError(code,detail);
const text=(a,b)=>(a<b?-1:a>b?1:0);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const HEX64=/^[0-9a-f]{64}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const SLUG=/^[a-z0-9-]{1,200}$/;
const TMDB=/^[1-9]\d{0,11}$/;
const CHECK_ID=/^[A-Za-z0-9_-]{1,80}$/;
const FILM_ID=/^film:[^\s]{1,190}$/;
const CLASSES=new Set(['transport','not_now','gone','definite','settled','intent']);
const CANDIDATE_STATES=new Set(['pending','admitting','verified','needs_review','removed']);
const FACT_KINDS=new Set(['rating','watched']);
const FACT_OUTCOMES=new Set(['new','replaces','unchanged','older']);
const ORIGINS=new Set(['archive_name','owner_declared']);
const EXECUTOR_MODES=new Set(['external','switching','cloudflare']);
const DRAIN=new Set(['verified','lease_live','unreadable']);
const RUN_STATES=new Set(['running','finished','error','unknown']);
const RUN_PHASES=new Set(['diary','removal','done']);
const ORCH_PHASES=new Set(['idle','starting','running','waiting','done','stopped']);
const RATED_CANDIDATES=/^letterboxd\/imports\/([0-9a-f]{64})\/rated-candidates\.json$/;
const CHUNK_INTENT=/^letterboxd\/imports\/([0-9a-f]{64})\/chunks\/(\d{1,6})\.intent\.json$/;
const CHUNK_RECEIPT=/^letterboxd\/imports\/([0-9a-f]{64})\/chunks\/(\d{1,6})\.receipt\.json$/;
const CHUNK_CANDIDATES=/^letterboxd\/imports\/[0-9a-f]{64}\/chunks\/\d{1,6}\.candidates\.json$/;
const MOVED_DOCUMENT_KEY=/^letterboxd\/imports\/[0-9a-f]{64}\/(?:rated-candidates\.json|chunks\/\d{1,6}\.(?:intent|receipt|candidates)\.json)$/;
const CHUNK_KINDS=['archives','candidates','intents','items','receipts','diary_identity','diary_backlog','documents_manifest','executor','orchestration','sync_run'];

export const GUARD_SQL="INSERT INTO personal_guard (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM personal_guard WHERE id=1) AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND (state<>'closed' OR flip_generation IS NOT NULL)) AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open') THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok";

const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const isIso=value=>typeof value==='string'&&ISO.test(value)&&Number.isFinite(Date.parse(value));
const toIso=(value,field)=>{
 if(value==null||value==='')return null;
 if(isIso(value))return value.length===20?value.replace(/Z$/,'.000Z'):value;
 const ms=Date.parse(value);
 if(!Number.isFinite(ms))throw refuse('plan_invalid',field||String(value));
 return new Date(ms).toISOString();
};
const optIso=(value,field)=>{try{return toIso(value,field);}catch{return undefined;}};
const jsonOrNull=value=>{
 if(value==null)return null;
 if(typeof value==='string')return value.length&&value.length<=4000?value:undefined;
 const text=JSON.stringify(value);
 return text.length&&text.length<=4000?text:undefined;
};
const sha256Hex=async text=>{
 const bytes=new TextEncoder().encode(text);
 return [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
};

function exclude(list,key,reason){list.push({key,reason});}
function pending(list,kind,key,reason){list.push({kind,key,reason});}
function touch(seen,key){if(key)seen.add(key);}
function lidsEqual(a,b){if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length)return false;const left=[...a].map(String).sort(text),right=[...b].map(String).sort(text);return left.every((lid,i)=>lid===right[i]);}

function diaryEntry(lid,raw){
 if(!LID.test(lid)||!isObject(raw))return {error:'malformed_diary_entry'};
 const reason=typeof raw.reason==='string'&&raw.reason.length&&raw.reason.length<=64?raw.reason:null;
 if(!reason)return {error:'malformed_diary_entry'};
 const stored=typeof raw.class==='string'&&CLASSES.has(raw.class)?raw.class:diaryClassOf(reason);
 const slug=raw.slug==null||raw.slug===''?null:(typeof raw.slug==='string'&&SLUG.test(raw.slug)?raw.slug:undefined);
 if(slug===undefined)return {error:'malformed_diary_entry'};
 const tmdb=raw.tmdb==null||raw.tmdb===''?null:(typeof raw.tmdb==='string'&&TMDB.test(raw.tmdb)?raw.tmdb:undefined);
 if(tmdb===undefined)return {error:'malformed_diary_entry'};
 const attempts=Number.isInteger(raw.attempts)&&raw.attempts>=0?raw.attempts:0;
 const streak=Number.isInteger(raw.streak)&&raw.streak>=0?raw.streak:0;
 const queuedAt=toIso(raw.queuedAt||raw.queued_at,'queuedAt');
 const nextAttemptAt=raw.nextAttemptAt==null&&raw.next_attempt_at==null?null:toIso(raw.nextAttemptAt??raw.next_attempt_at,'nextAttemptAt');
 const lastAttemptAt=raw.lastAttemptAt==null&&raw.last_attempt_at==null?null:toIso(raw.lastAttemptAt??raw.last_attempt_at,'lastAttemptAt');
 const reservation=isObject(raw.reservation)?raw.reservation:null;
 const checkId=raw.checkId??raw.check_id??null;
 const reservationCheckId=reservation?.checkId??raw.reservation_check_id??null;
 const reservationUntil=reservation?.until??raw.reservation_until??null;
 const route=reservation?.route??raw.route??null;
 if(route!=null&&route!=='ratings_diary'&&route!=='watchlist_admission')return {error:'malformed_diary_entry'};
 if((reservationCheckId==null)!==(reservationUntil==null))return {error:'malformed_diary_entry'};
 if(reservationCheckId!=null&&(typeof reservationCheckId!=='string'||!CHECK_ID.test(reservationCheckId)))return {error:'malformed_diary_entry'};
 if(checkId!=null&&(typeof checkId!=='string'||!CHECK_ID.test(checkId)))return {error:'malformed_diary_entry'};
 const requeued=isObject(raw.requeued)?raw.requeued:null;
 const requeuedBy=requeued?.by??raw.requeued_by??null;
 const requeuedAt=requeued?.at??raw.requeued_at??null;
 const requeuedWhy=requeued?.why??raw.requeued_why??null;
 if(requeuedBy!=null&&(typeof requeuedBy!=='string'||!requeuedBy.length||requeuedBy.length>100))return {error:'malformed_diary_entry'};
 if(requeuedWhy!=null&&(typeof requeuedWhy!=='string'||!requeuedWhy.length||requeuedWhy.length>200))return {error:'malformed_diary_entry'};
 return {lid,slug,tmdb,reason,class:stored,attempts,streak,queuedAt,nextAttemptAt,lastAttemptAt,route:route??null,
  requeuedBy:requeuedBy??null,requeuedAt:requeuedAt==null?null:toIso(requeuedAt,'requeuedAt'),requeuedWhy:requeuedWhy??null,
  checkId:checkId??null,reservationCheckId:reservationCheckId??null,reservationUntil:reservationUntil==null?null:toIso(reservationUntil,'reservationUntil')};
}
function backlogEntry(lid,raw){
 if(!LID.test(lid)||!isObject(raw))return {error:'malformed_diary_backlog'};
 const slug=raw.slug==null||raw.slug===''?null:(typeof raw.slug==='string'&&SLUG.test(raw.slug)?raw.slug:undefined);
 if(slug===undefined)return {error:'malformed_diary_backlog'};
 const queuedAt=toIso(raw.queuedAt||raw.queued_at,'queuedAt');
 const attempts=Number.isInteger(raw.attempts)&&raw.attempts>=0?raw.attempts:0;
 const requeued=isObject(raw.requeued)?raw.requeued:null;
 const requeuedBy=requeued?.by??raw.requeued_by??null;
 const requeuedAt=requeued?.at??raw.requeued_at??null;
 if(requeuedBy!=null&&(typeof requeuedBy!=='string'||!requeuedBy.length||requeuedBy.length>100))return {error:'malformed_diary_backlog'};
 return {lid,slug,queuedAt,attempts,requeuedBy:requeuedBy??null,requeuedAt:requeuedAt==null?null:toIso(requeuedAt,'requeuedAt')};
}
function candidateRow(archiveSha,code,raw){
 if(!LID.test(code)||!isObject(raw))return {error:'malformed_candidate'};
 if(!CANDIDATE_STATES.has(raw.state))return {error:'malformed_candidate'};
 const observedAt=toIso(raw.observedAt||raw.observed_at,'observedAt');
 const rating=raw.rating==null?null:raw.rating;
 if(rating!=null&&(typeof rating!=='number'||rating<0.5||rating>5||rating*2!==Math.round(rating*2)))return {error:'malformed_candidate'};
 const year=raw.year==null?null:raw.year;
 if(year!=null&&(!Number.isInteger(year)||year<0))return {error:'malformed_candidate'};
 const tmdbOf=v=>v==null||v===''?null:(typeof v==='string'&&TMDB.test(v)?v:undefined);
 const historicalTmdb=tmdbOf(raw.historicalTmdb??raw.historical_tmdb);
 const tmdb=tmdbOf(raw.tmdb);
 const intendedTmdb=tmdbOf(raw.intendedTmdb??raw.intended_tmdb);
 if(historicalTmdb===undefined||tmdb===undefined||intendedTmdb===undefined)return {error:'malformed_candidate'};
 const filmId=raw.filmId??raw.film_id??null;
 if(filmId!=null&&(typeof filmId!=='string'||!FILM_ID.test(filmId)))return {error:'malformed_candidate'};
 const proof=raw.proofDigest??raw.proof_digest??null;
 if(proof!=null&&(typeof proof!=='string'||!HEX64.test(proof)))return {error:'malformed_candidate'};
 const chunk=raw.chunk==null?null:raw.chunk;
 if(chunk!=null&&(!Number.isInteger(chunk)||chunk<0))return {error:'malformed_candidate'};
 const sourceAttempts=Number.isInteger(raw.sourceAttempts)?raw.sourceAttempts:(Number.isInteger(raw.source_attempts)?raw.source_attempts:0);
 if(sourceAttempts<0)return {error:'malformed_candidate'};
 const enrichment=jsonOrNull(raw.enrichment??raw.enrichmentJson??raw.enrichment_json);
 if(enrichment===undefined)return {error:'malformed_candidate'};
 const registeredAt=toIso(raw.registeredAt||raw.registered_at||observedAt,'registeredAt');
 if(raw.state==='verified'&&tmdb==null&&filmId==null)return {error:'verified_without_resolvable_identity'};
 const reason=raw.reason==null?null:String(raw.reason).slice(0,200);
 const name=raw.name==null?null:String(raw.name).slice(0,300);
 const filmPath=raw.filmPath??raw.film_path??null;
 const kind=raw.kind==null?null:String(raw.kind).slice(0,40);
 const sourceReason=raw.sourceReason??raw.source_reason??null;
 return {archiveSha256:archiveSha,code,state:raw.state,reason,rating,observedAt,name,year,historicalTmdb,tmdb,intendedTmdb,
  filmId,filmPath:filmPath==null?null:String(filmPath).slice(0,400),kind:kind||null,proofDigest:proof,chunk,registeredAt,
  sourceAttempts,sourceReason:sourceReason==null?null:String(sourceReason).slice(0,60),enrichmentJson:enrichment};
}

function planDiary(docs,excluded,seen){
 const key=DOCUMENT_KEYS.diaryIdentity,doc=docs[key];
 const identity=[],backlog=[];
 if(doc==null)return {identity,backlog};
 touch(seen,key);
 if(!isObject(doc)||doc.schemaVersion!==1||!isObject(doc.films)){exclude(excluded,key,'malformed_diary_identity');return {identity,backlog};}
 const films=doc.films,back=isObject(doc.backlog)&&!Array.isArray(doc.backlog)?doc.backlog:{};
 const seenLids=new Set();
 for(const lid of Object.keys(films).sort(text)){
  const row=diaryEntry(lid,films[lid]);
  if(row.error){exclude(excluded,key+'#'+lid,row.error);continue;}
  if(Object.hasOwn(back,lid))throw refuse('freeze_inconsistent','diary lid in both films and backlog: '+lid);
  identity.push(row);seenLids.add(lid);
 }
 for(const lid of Object.keys(back).sort(text)){
  if(seenLids.has(lid))throw refuse('freeze_inconsistent','diary lid in both films and backlog: '+lid);
  const row=backlogEntry(lid,back[lid]);
  if(row.error){exclude(excluded,key+'#backlog:'+lid,row.error);continue;}
  backlog.push(row);
 }
 return {identity,backlog};
}
function planArchives(docs,excluded,seen){
 const archives=[],candidates=[];
 for(const key of Object.keys(docs).sort(text)){
  const m=key.match(RATED_CANDIDATES);if(!m)continue;
  touch(seen,key);
  const sha=m[1],doc=docs[key];
  if(!isObject(doc)||typeof doc.archiveSha256!=='string'||doc.archiveSha256!==sha||!HEX64.test(sha)){exclude(excluded,key,'malformed_rated_candidates');continue;}
  const generatedAt=optIso(doc.generatedAt,'generatedAt');
  if(!generatedAt){exclude(excluded,key,'malformed_rated_candidates');continue;}
  const revision=Number.isInteger(doc.revision)&&doc.revision>=0?doc.revision:0;
  const checkpoint=isObject(doc.checkpoint)?doc.checkpoint:{};
  const cursor=checkpoint.cursor==null?null:checkpoint.cursor;
  if(cursor!=null&&(typeof cursor!=='string'||!LID.test(cursor))){exclude(excluded,key,'malformed_checkpoint');continue;}
  const stopped=jsonOrNull(checkpoint.stopped??null);
  if(stopped===undefined){exclude(excluded,key,'malformed_checkpoint');continue;}
  archives.push({archiveSha256:sha,generatedAt,revision,checkpointCursor:cursor,checkpointStoppedJson:stopped});
  const map=isObject(doc.candidates)?doc.candidates:{};
  for(const code of Object.keys(map).sort(text)){
   const row=candidateRow(sha,code,map[code]);
   if(row.error){exclude(excluded,key+'#'+code,row.error);continue;}
   candidates.push(row);
  }
 }
 return {archives,candidates};
}
function chunkNo(raw){const n=Number(raw);return Number.isInteger(n)&&n>=0&&n<=10000?n:null;}
async function planChunks(docs,excluded,pendingList,seen){
 const intents=[],items=[],itemFacts=[],receipts=[];
 const intentBy=new Map(),receiptBy=new Map(),matchedReceipt=new Set();
 for(const key of Object.keys(docs).sort(text)){
  if(CHUNK_CANDIDATES.test(key)){touch(seen,key);exclude(excluded,key,'candidates_json_no_table');continue;}
  let m=key.match(CHUNK_INTENT);
  if(m){touch(seen,key);intentBy.set(m[1]+'|'+m[2],{key,sha:m[1],chunk:m[2],doc:docs[key]});continue;}
  m=key.match(CHUNK_RECEIPT);
  if(m){touch(seen,key);receiptBy.set(m[1]+'|'+m[2],{key,sha:m[1],chunk:m[2],doc:docs[key]});}
 }
 for(const [id,intent] of [...intentBy.entries()].sort(([a],[b])=>text(a,b))){
  const doc=intent.doc,n=chunkNo(intent.chunk);
  if(!isObject(doc)||n==null||doc.archiveSha256!==intent.sha||!HEX64.test(doc.itemsHash||'')){exclude(excluded,intent.key,'malformed_intent');continue;}
  const origin=isObject(doc.origin)?doc.origin:{};
  const originAt=optIso(origin.generatedAt||doc.originGeneratedAt,'origin.generatedAt');
  const originSrc=origin.generatedAtSource||doc.originGeneratedSource;
  if(!originAt||!ORIGINS.has(originSrc)){exclude(excluded,intent.key,'malformed_intent');continue;}
  const openedAt=optIso(doc.openedAt,'openedAt');
  if(!openedAt){exclude(excluded,intent.key,'malformed_intent');continue;}
  const receipt=receiptBy.get(id);
  if(!receipt){pending(pendingList,'intent',intent.key,'unsealed_intent');continue;}
  const rdoc=receipt.doc;
  if(!isObject(rdoc)||rdoc.archiveSha256!==intent.sha||rdoc.itemsHash!==doc.itemsHash||!Array.isArray(rdoc.entries)||!rdoc.entries.length){exclude(excluded,receipt.key,'malformed_receipt');exclude(excluded,intent.key,'malformed_receipt');continue;}
  const committedAt=optIso(rdoc.committedAt,'committedAt');
  if(!committedAt){exclude(excluded,receipt.key,'malformed_receipt');continue;}
  const intentLids=Array.isArray(doc.films)?doc.films.map(String):null;
  const receiptLids=rdoc.entries.map(e=>e?.lid).filter(lid=>lid!=null);
  if(!lidsEqual(intentLids,receiptLids)){exclude(excluded,intent.key,'intent_receipt_lid_mismatch');exclude(excluded,receipt.key,'intent_receipt_lid_mismatch');continue;}
  const seenLids=new Set();let conflicts=0,bad=false;
  const plannedItems=[];
  for(const entry of rdoc.entries){
   if(!isObject(entry)||!LID.test(entry.lid)||seenLids.has(entry.lid)){exclude(excluded,receipt.key+'#'+(entry?.lid||'?'),'malformed_receipt_entry');bad=true;continue;}
   seenLids.add(entry.lid);
   const conflict=!!entry.conflict;if(conflict)conflicts++;
   const filmId=entry.filmId&&FILM_ID.test(entry.filmId)?entry.filmId:null;
   const planned={lid:entry.lid,reconstructedFrom:'receipt',factKey:entry.factKey??null,conflict,filmId};
   const plannedJson=JSON.stringify(planned);
   if(!plannedJson.length||new TextEncoder().encode(plannedJson).length>4000){exclude(excluded,receipt.key+'#'+entry.lid,'planned_json_too_large');bad=true;continue;}
   const itemDigest=await sha256Hex(plannedJson);
   plannedItems.push({archiveSha256:intent.sha,chunkNo:n,lid:entry.lid,tmdb:null,identityKind:null,admit:0,filmId,verdict:conflict?'conflict':null,
    plannedJson,itemDigest,state:conflict?'conflict':'applied',outcome:conflict?'conflict':'applied',entry});
  }
  if(bad||plannedItems.length!==rdoc.entries.length){exclude(excluded,intent.key,'sealed_chunk_incomplete');continue;}
  const itemCount=plannedItems.length;
  if(itemCount<1||itemCount>200){exclude(excluded,intent.key,'invalid_item_count');continue;}
  intents.push({archiveSha256:intent.sha,chunkNo:n,itemsHash:doc.itemsHash,originGeneratedAt:originAt,originGeneratedSource:originSrc,itemCount,openedAt});
  for(const item of plannedItems){
   items.push(item);
   const observations=Array.isArray(item.entry.observations)?item.entry.observations:[];
   const outcomes=Array.isArray(item.entry.outcomes)?item.entry.outcomes:[];
   const outcomeOf=fact=>{const hit=outcomes.find(o=>o&&o.fact===fact);return hit&&FACT_OUTCOMES.has(hit.outcome)?hit.outcome:null;};
   for(const obs of observations){
    if(!isObject(obs)||!FACT_KINDS.has(obs.fact)||typeof obs.observationId!=='string'||!HEX64.test(obs.observationId))continue;
    const outcome=outcomeOf(obs.fact);if(!outcome)continue;
    itemFacts.push({archiveSha256:intent.sha,chunkNo:n,lid:item.lid,factKind:obs.fact,observationId:obs.observationId,outcome});
   }
  }
  receipts.push({archiveSha256:intent.sha,chunkNo:n,itemsHash:doc.itemsHash,committedAt,itemCount,conflictCount:conflicts});
  matchedReceipt.add(id);
 }
 for(const [id,leftover] of receiptBy)if(!matchedReceipt.has(id))exclude(excluded,leftover.key,'receipt_without_intent');
 return {intents,items,itemFacts,receipts};
}
async function planManifest(docs,excluded,seen){
 const key=DOCUMENT_KEYS.documentsManifest,doc=docs[key];
 if(doc==null)return {manifest:null,keys:[],translated:false};
 touch(seen,key);
 if(!isObject(doc)||doc.schemaVersion!==1||doc.complete!==true||!Array.isArray(doc.keys)){exclude(excluded,key,'malformed_documents_manifest');return {manifest:null,keys:[],translated:false};}
 const extracted=[];
 for(const entry of doc.keys){
  const documentKey=typeof entry==='string'?entry:(isObject(entry)&&typeof entry.key==='string'?entry.key:null);
  if(!documentKey||!MOVED_DOCUMENT_KEY.test(documentKey)){exclude(excluded,key+'#'+(documentKey||'?'),'manifest_key_not_moved');continue;}
  extracted.push(documentKey);
 }
 const sorted=[...new Set(extracted)].sort(text);
 const digest=await sha256Hex(JSON.stringify(sorted));
 const translated=typeof doc.inventorySha256==='string'&&doc.inventorySha256!==digest;
 const manifestId=typeof doc.manifestId==='string'&&doc.manifestId.length&&doc.manifestId.length<=200?doc.manifestId:'documents-manifest';
 return {manifest:{manifestId,schemaVersion:1,complete:1,documentCount:sorted.length,inventorySha256:digest},keys:sorted.map(documentKey=>({manifestId,documentKey})),translated};
}
function planExecutor(docs,excluded,seen){
 const key=DOCUMENT_KEYS.executor,doc=docs[key];
 if(doc==null)return null;
 touch(seen,key);
 if(!isObject(doc)||!EXECUTOR_MODES.has(doc.mode)||!Number.isInteger(doc.epoch)||doc.epoch<0){exclude(excluded,key,'malformed_executor');return null;}
 if(doc.mode==='switching'&&!EXECUTOR_MODES.has(doc.target||doc.target_mode)){exclude(excluded,key,'malformed_executor');return null;}
 const drain=doc.drain==null?null:doc.drain;
 if(drain!=null&&!DRAIN.has(drain)){exclude(excluded,key,'malformed_executor');return null;}
 return {mode:doc.mode,fromMode:EXECUTOR_MODES.has(doc.from||doc.from_mode)?(doc.from||doc.from_mode):null,
  targetMode:EXECUTOR_MODES.has(doc.target||doc.target_mode)?(doc.target||doc.target_mode):null,epoch:doc.epoch,drain,
  drainCheckedAt:doc.drainCheckedAt==null?null:toIso(doc.drainCheckedAt,'drainCheckedAt'),
  changedAt:doc.changedAt==null?null:toIso(doc.changedAt,'changedAt'),
  completedAt:doc.completedAt==null?null:toIso(doc.completedAt,'completedAt')};
}
function planOrchestration(docs,excluded,seen){
 const key=DOCUMENT_KEYS.orchestration,doc=docs[key];
 if(doc==null)return null;
 touch(seen,key);
 if(!isObject(doc)||doc.schemaVersion!==1||!isObject(doc.budget)||!Number.isInteger(doc.budget.consecutive)||!Number.isInteger(doc.budget.total)){exclude(excluded,key,'malformed_orchestration');return null;}
 const phase=ORCH_PHASES.has(doc.phase)?doc.phase:'idle';
 const checkpoint=jsonOrNull(doc.checkpoint??null);if(checkpoint===undefined){exclude(excluded,key,'malformed_orchestration');return null;}
 const quarantine=jsonOrNull(doc.quarantine??null);if(quarantine===undefined){exclude(excluded,key,'malformed_orchestration');return null;}
 const failure=jsonOrNull(doc.failure??null);if(failure===undefined){exclude(excluded,key,'malformed_orchestration');return null;}
 return {runKey:doc.runKey==null?null:String(doc.runKey).slice(0,200),series:Number.isInteger(doc.series)&&doc.series>=0?doc.series:0,
  instanceId:doc.instanceId==null?null:String(doc.instanceId).slice(0,200),epoch:Number.isInteger(doc.epoch)&&doc.epoch>=0?doc.epoch:null,
  phase,runId:doc.runId==null?null:String(doc.runId).slice(0,80),checkpointJson:checkpoint,
  budgetConsecutive:doc.budget.consecutive,budgetTotal:doc.budget.total,
  budgetFingerprint:doc.budget.fingerprint==null?null:String(doc.budget.fingerprint).slice(0,400),
  budgetLastFailureAt:doc.budget.lastFailureAt==null?null:toIso(doc.budget.lastFailureAt,'budget.lastFailureAt'),
  cooldownUntil:doc.cooldownUntil==null?null:toIso(doc.cooldownUntil,'cooldownUntil'),quarantineJson:quarantine,failureJson:failure,
  lastDurableProgressAt:doc.lastDurableProgressAt==null?null:toIso(doc.lastDurableProgressAt,'lastDurableProgressAt'),
  nextWakeAt:doc.nextWakeAt==null?null:toIso(doc.nextWakeAt,'nextWakeAt'),
  lastStep:doc.lastStep==null?null:String(doc.lastStep).slice(0,200),doneAt:doc.doneAt==null?null:toIso(doc.doneAt,'doneAt')};
}
function planRun(docs,excluded,seen){
 const key=DOCUMENT_KEYS.run,doc=docs[key];
 if(doc==null)return null;
 touch(seen,key);
 if(!isObject(doc)||typeof doc.runId!=='string'||!doc.runId.length||doc.runId.length>80){exclude(excluded,key,'malformed_run');return null;}
 let state=RUN_STATES.has(doc.state)?doc.state:null;
 if(!state){exclude(excluded,key,'malformed_run');return null;}
 let phase=RUN_PHASES.has(doc.phase)?doc.phase:null;
 if(state!=='running'&&phase!=='done'&&state!=='unknown')phase='done';
 if(!phase){exclude(excluded,key,'malformed_run');return null;}
 const lease=isObject(doc.lease)?doc.lease:{};
 const leaseStep=lease.step??doc.lease_step??null;
 const leaseExpires=lease.expiresAt??doc.lease_expires_at??null;
 if((leaseStep==null)!==(leaseExpires==null)){exclude(excluded,key,'malformed_run_lease');return null;}
 if(state!=='running'&&leaseStep!=null){exclude(excluded,key,'malformed_run_lease');return null;}
 const startedAt=optIso(doc.startedAt,'startedAt');
 if(!startedAt){exclude(excluded,key,'malformed_run');return null;}
 const isolation=jsonOrNull(doc.isolation??null);if(isolation===undefined){exclude(excluded,key,'malformed_run');return null;}
 const err=isObject(doc.lastError)?doc.lastError:null;
 return {runId:doc.runId,trigger:doc.trigger==null?null:String(doc.trigger).slice(0,40),state,phase,
  epoch:Number.isInteger(doc.epoch)&&doc.epoch>=0?doc.epoch:0,
  leaseStep:leaseStep==null?null:String(leaseStep).slice(0,80),leaseExpiresAt:leaseExpires==null?null:toIso(leaseExpires,'lease.expiresAt'),
  publicationMode:doc.publicationMode===2?2:null,
  diaryPagesRead:Number.isInteger(doc.diaryPagesRead)&&doc.diaryPagesRead>=0?doc.diaryPagesRead:0,
  checkpointDiaryNextPage:Number.isInteger(doc.checkpoint?.diaryNextPage)&&doc.checkpoint.diaryNextPage>=1?doc.checkpoint.diaryNextPage:null,
  checkpointDiaryMode:doc.checkpoint?.diaryMode==null?null:String(doc.checkpoint.diaryMode).slice(0,40),
  outcome:doc.outcome==null?null:String(doc.outcome).slice(0,200),cause:doc.cause==null?null:String(doc.cause).slice(0,200),
  interruptedPhase:doc.interruptedPhase==null?null:String(doc.interruptedPhase).slice(0,40),isolationJson:isolation,
  lastErrorAt:err?.at==null?null:toIso(err.at,'lastError.at'),lastErrorPhase:err?.phase==null?null:String(err.phase).slice(0,40),
  lastErrorMessage:err?.message==null?null:String(err.message).slice(0,160),
  startedAt,finishedAt:doc.finishedAt==null?null:toIso(doc.finishedAt,'finishedAt'),closedAt:doc.closedAt==null?null:toIso(doc.closedAt,'closedAt')};
}

export async function planControlBaseline(bundle){
 if(!bundle||!isObject(bundle.manifest)||!isObject(bundle.documents)||bundle.manifest.complete!==true)throw refuse('plan_invalid','not a control freeze bundle');
 const docs=bundle.documents,excluded=[],pendingList=[],seen=new Set();
 if(docs[DOCUMENT_KEYS.migration]!=null){touch(seen,DOCUMENT_KEYS.migration);exclude(excluded,DOCUMENT_KEYS.migration,'migration_json_no_table');}
 const diary=planDiary(docs,excluded,seen);
 const rated=planArchives(docs,excluded,seen);
 const chunks=await planChunks(docs,excluded,pendingList,seen);
 const manifest=await planManifest(docs,excluded,seen);
 const executor=planExecutor(docs,excluded,seen);
 const orchestration=planOrchestration(docs,excluded,seen);
 const run=planRun(docs,excluded,seen);
 for(const key of Object.keys(docs).sort(text))if(!seen.has(key))exclude(excluded,key,'unclassified_control_document');
 const runs=run?[run]:[];
 const imported=diary.identity.length+diary.backlog.length+rated.archives.length+rated.candidates.length+chunks.intents.length+
  chunks.items.length+chunks.itemFacts.length+chunks.receipts.length+(manifest.manifest?1:0)+manifest.keys.length+(executor?1:0)+(orchestration?1:0)+runs.length;
 const accounting={input:imported+excluded.length+pendingList.length,imported,duplicate:0,excluded:excluded.length,pending:pendingList.length};
 if(accounting.input!==accounting.imported+accounting.duplicate+accounting.excluded+accounting.pending)throw refuse('plan_invalid','accounting');
 const plan={tool:'personal-control-baseline',readOnly:true,liveExecution:false,manifestId:bundle.manifest.id,
  accounting,diaryIdentity:diary.identity,diaryBacklog:diary.backlog,archives:rated.archives,candidates:rated.candidates,
  intents:chunks.intents,items:chunks.items.map(({entry,...rest})=>rest),itemFacts:chunks.itemFacts,receipts:chunks.receipts,
  manifest:manifest.manifest,manifestKeys:manifest.keys,manifestDigestTranslated:manifest.translated===true,
  executor,orchestration,runs,excluded,pending:pendingList};
 plan.digest=await sectionDigest((({digest,...rest})=>rest)(plan));
 return plan;
}
export async function verifyPlan(plan){
 if(!plan||typeof plan!=='object'||plan.tool!=='personal-control-baseline'||plan.readOnly!==true||plan.liveExecution!==false)throw refuse('plan_invalid','not a control dry-run plan');
 if(typeof plan.digest!=='string'||!HEX64.test(plan.digest))throw refuse('plan_invalid','digest');
 const {digest,...rest}=plan;
 if(await sectionDigest(rest)!==digest)throw refuse('plan_digest_mismatch');
 const a=plan.accounting;
 if(!a||a.input!==a.imported+a.duplicate+a.excluded+a.pending)throw refuse('plan_invalid','accounting');
 for(const field of ['diaryIdentity','diaryBacklog','archives','candidates','intents','items','itemFacts','receipts','manifestKeys','runs','excluded','pending'])if(!Array.isArray(plan[field]))throw refuse('plan_invalid',field);
 return true;
}

const item=(table,key,expect,sql,params)=>({table,key,expect,sql,params});
const diaryItem=r=>item('personal_diary_identity',{lid:r.lid},
 {slug:r.slug,tmdb:r.tmdb,reason:r.reason,class:r.class,attempts:r.attempts,streak:r.streak,queued_at:r.queuedAt,next_attempt_at:r.nextAttemptAt,last_attempt_at:r.lastAttemptAt,route:r.route,requeued_by:r.requeuedBy,requeued_at:r.requeuedAt,requeued_why:r.requeuedWhy,check_id:r.checkId,reservation_check_id:r.reservationCheckId,reservation_until:r.reservationUntil,rev:1},
 'INSERT INTO personal_diary_identity (lid,slug,tmdb,reason,class,attempts,streak,queued_at,next_attempt_at,last_attempt_at,route,requeued_by,requeued_at,requeued_why,check_id,reservation_check_id,reservation_until,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
 at=>[r.lid,r.slug,r.tmdb,r.reason,r.class,r.attempts,r.streak,r.queuedAt,r.nextAttemptAt,r.lastAttemptAt,r.route,r.requeuedBy,r.requeuedAt,r.requeuedWhy,r.checkId,r.reservationCheckId,r.reservationUntil,1,at]);
const backlogItem=r=>item('personal_diary_backlog',{lid:r.lid},{slug:r.slug,queued_at:r.queuedAt,attempts:r.attempts,requeued_by:r.requeuedBy,requeued_at:r.requeuedAt,rev:1},
 'INSERT INTO personal_diary_backlog (lid,slug,queued_at,attempts,requeued_by,requeued_at,rev,updated_at) VALUES (?,?,?,?,?,?,1,?)',
 at=>[r.lid,r.slug,r.queuedAt,r.attempts,r.requeuedBy,r.requeuedAt,at]);
const archiveItem=r=>item('personal_rated_archive',{archive_sha256:r.archiveSha256},{generated_at:r.generatedAt,revision:r.revision,checkpoint_cursor:r.checkpointCursor,checkpoint_stopped_json:r.checkpointStoppedJson},
 'INSERT INTO personal_rated_archive (archive_sha256,generated_at,revision,checkpoint_cursor,checkpoint_stopped_json,updated_at) VALUES (?,?,?,?,?,?)',
 at=>[r.archiveSha256,r.generatedAt,r.revision,r.checkpointCursor,r.checkpointStoppedJson,at]);
const candidateItem=r=>item('personal_rated_candidate',{archive_sha256:r.archiveSha256,code:r.code},
 {state:r.state,reason:r.reason,rating:r.rating,observed_at:r.observedAt,name:r.name,year:r.year,historical_tmdb:r.historicalTmdb,tmdb:r.tmdb,intended_tmdb:r.intendedTmdb,film_id:r.filmId,film_path:r.filmPath,kind:r.kind,proof_digest:r.proofDigest,chunk:r.chunk,registered_at:r.registeredAt,source_attempts:r.sourceAttempts,source_reason:r.sourceReason,enrichment_json:r.enrichmentJson,rev:1},
 'INSERT INTO personal_rated_candidate (archive_sha256,code,state,reason,rating,observed_at,name,year,historical_tmdb,tmdb,intended_tmdb,film_id,film_path,kind,proof_digest,chunk,registered_at,source_attempts,source_reason,enrichment_json,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)',
 at=>[r.archiveSha256,r.code,r.state,r.reason,r.rating,r.observedAt,r.name,r.year,r.historicalTmdb,r.tmdb,r.intendedTmdb,r.filmId,r.filmPath,r.kind,r.proofDigest,r.chunk,r.registeredAt,r.sourceAttempts,r.sourceReason,r.enrichmentJson,at]);
const intentItem=r=>item('personal_import_intent',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo},
 {items_hash:r.itemsHash,origin_generated_at:r.originGeneratedAt,origin_generated_source:r.originGeneratedSource,item_count:r.itemCount,opened_at:r.openedAt},
 'INSERT INTO personal_import_intent (archive_sha256,chunk_no,items_hash,origin_generated_at,origin_generated_source,item_count,opened_at) VALUES (?,?,?,?,?,?,?)',
 ()=>[r.archiveSha256,r.chunkNo,r.itemsHash,r.originGeneratedAt,r.originGeneratedSource,r.itemCount,r.openedAt]);
const chunkItem=r=>item('personal_import_chunk_item',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo,lid:r.lid},
 {tmdb:r.tmdb,identity_kind:r.identityKind,admit:r.admit,film_id:r.filmId,verdict:r.verdict,planned_json:r.plannedJson,item_digest:r.itemDigest,state:r.state,outcome:r.outcome,rev:1},
 'INSERT INTO personal_import_chunk_item (archive_sha256,chunk_no,lid,tmdb,identity_kind,admit,film_id,verdict,planned_json,item_digest,state,outcome,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?)',
 at=>[r.archiveSha256,r.chunkNo,r.lid,r.tmdb,r.identityKind,r.admit,r.filmId,r.verdict,r.plannedJson,r.itemDigest,r.state,r.outcome,at]);
const factItem=r=>item('personal_import_chunk_item_fact',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo,lid:r.lid,fact_kind:r.factKind},
 {observation_id:r.observationId,outcome:r.outcome},
 'INSERT INTO personal_import_chunk_item_fact (archive_sha256,chunk_no,lid,fact_kind,observation_id,outcome) VALUES (?,?,?,?,?,?)',
 ()=>[r.archiveSha256,r.chunkNo,r.lid,r.factKind,r.observationId,r.outcome]);
const receiptItem=r=>item('personal_import_receipt',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo},
 {items_hash:r.itemsHash,committed_at:r.committedAt,item_count:r.itemCount,conflict_count:r.conflictCount},
 'INSERT INTO personal_import_receipt (archive_sha256,chunk_no,items_hash,committed_at,item_count,conflict_count) VALUES (?,?,?,?,?,?)',
 ()=>[r.archiveSha256,r.chunkNo,r.itemsHash,r.committedAt,r.itemCount,r.conflictCount]);
const manifestItem=r=>item('personal_documents_manifest',{manifest_id:r.manifestId},
 {schema_version:r.schemaVersion,complete:r.complete,document_count:r.documentCount,inventory_sha256:r.inventorySha256,rev:1},
 'INSERT INTO personal_documents_manifest (manifest_id,schema_version,complete,document_count,inventory_sha256,created_at,rev) VALUES (?,?,?,?,?,?,1)',
 at=>[r.manifestId,r.schemaVersion,r.complete,r.documentCount,r.inventorySha256,at]);
const manifestKeyItem=r=>item('personal_documents_manifest_key',{manifest_id:r.manifestId,document_key:r.documentKey},{},
 'INSERT INTO personal_documents_manifest_key (manifest_id,document_key) VALUES (?,?)',()=>[r.manifestId,r.documentKey]);
const executorItem=r=>item('personal_executor',{id:1},
 {mode:r.mode,from_mode:r.fromMode,target_mode:r.targetMode,epoch:r.epoch,drain:r.drain,drain_checked_at:r.drainCheckedAt,changed_at:r.changedAt,completed_at:r.completedAt,rev:1},
 'INSERT INTO personal_executor (id,mode,from_mode,target_mode,epoch,drain,drain_checked_at,changed_at,completed_at,rev) VALUES (1,?,?,?,?,?,?,?,?,1)',
 ()=>[r.mode,r.fromMode,r.targetMode,r.epoch,r.drain,r.drainCheckedAt,r.changedAt,r.completedAt]);
const orchItem=r=>item('personal_orchestration',{id:1},
 {run_key:r.runKey,series:r.series,instance_id:r.instanceId,epoch:r.epoch,phase:r.phase,run_id:r.runId,checkpoint_json:r.checkpointJson,budget_consecutive:r.budgetConsecutive,budget_total:r.budgetTotal,budget_fingerprint:r.budgetFingerprint,budget_last_failure_at:r.budgetLastFailureAt,cooldown_until:r.cooldownUntil,quarantine_json:r.quarantineJson,failure_json:r.failureJson,last_durable_progress_at:r.lastDurableProgressAt,next_wake_at:r.nextWakeAt,last_step:r.lastStep,done_at:r.doneAt,rev:1},
 'INSERT INTO personal_orchestration (id,run_key,series,instance_id,epoch,phase,run_id,checkpoint_json,budget_consecutive,budget_total,budget_fingerprint,budget_last_failure_at,cooldown_until,quarantine_json,failure_json,last_durable_progress_at,next_wake_at,last_step,done_at,rev,updated_at) VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)',
 at=>[r.runKey,r.series,r.instanceId,r.epoch,r.phase,r.runId,r.checkpointJson,r.budgetConsecutive,r.budgetTotal,r.budgetFingerprint,r.budgetLastFailureAt,r.cooldownUntil,r.quarantineJson,r.failureJson,r.lastDurableProgressAt,r.nextWakeAt,r.lastStep,r.doneAt,at]);
const runItem=r=>item('personal_sync_run',{run_id:r.runId},
 {trigger:r.trigger,state:r.state,phase:r.phase,epoch:r.epoch,lease_step:r.leaseStep,lease_expires_at:r.leaseExpiresAt,publication_mode:r.publicationMode,diary_pages_read:r.diaryPagesRead,checkpoint_diary_next_page:r.checkpointDiaryNextPage,checkpoint_diary_mode:r.checkpointDiaryMode,outcome:r.outcome,cause:r.cause,interrupted_phase:r.interruptedPhase,isolation_json:r.isolationJson,last_error_at:r.lastErrorAt,last_error_phase:r.lastErrorPhase,last_error_message:r.lastErrorMessage,started_at:r.startedAt,finished_at:r.finishedAt,closed_at:r.closedAt,rev:1},
 'INSERT INTO personal_sync_run (run_id,trigger,state,phase,epoch,lease_step,lease_expires_at,publication_mode,diary_pages_read,checkpoint_diary_next_page,checkpoint_diary_mode,outcome,cause,interrupted_phase,isolation_json,last_error_at,last_error_phase,last_error_message,started_at,updated_at,finished_at,closed_at,rev) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
 at=>[r.runId,r.trigger,r.state,r.phase,r.epoch,r.leaseStep,r.leaseExpiresAt,r.publicationMode,r.diaryPagesRead,r.checkpointDiaryNextPage,r.checkpointDiaryMode,r.outcome,r.cause,r.interruptedPhase,r.isolationJson,r.lastErrorAt,r.lastErrorPhase,r.lastErrorMessage,r.startedAt,at,r.finishedAt,r.closedAt]);

export function importSections(plan){
 const factsByItem=new Map();
 for(const f of plan.itemFacts){
  const k=f.archiveSha256+'|'+f.chunkNo+'|'+f.lid;
  if(!factsByItem.has(k))factsByItem.set(k,[]);
  factsByItem.get(k).push(f);
 }
 const itemUnits=plan.items.map(it=>{
  const unit=[chunkItem(it)];
  for(const f of factsByItem.get(it.archiveSha256+'|'+it.chunkNo+'|'+it.lid)||[])unit.push(factItem(f));
  return unit;
 });
 const manifestUnits=[];
 if(plan.manifest){
  manifestUnits.push([manifestItem(plan.manifest)]);
  for(const k of plan.manifestKeys)manifestUnits.push([manifestKeyItem(k)]);
 }
 return [
  ['archives',plan.archives.map(r=>[archiveItem(r)])],
  ['candidates',plan.candidates.map(r=>[candidateItem(r)])],
  ['intents',plan.intents.map(r=>[intentItem(r)])],
  ['items',itemUnits],
  ['receipts',plan.receipts.map(r=>[receiptItem(r)])],
  ['diary_identity',plan.diaryIdentity.map(r=>[diaryItem(r)])],
  ['diary_backlog',plan.diaryBacklog.map(r=>[backlogItem(r)])],
  ['documents_manifest',manifestUnits],
  ['executor',plan.executor?[ [executorItem(plan.executor)] ]:[]],
  ['orchestration',plan.orchestration?[ [orchItem(plan.orchestration)] ]:[]],
  ['sync_run',plan.runs.map(r=>[runItem(r)])],
 ];
}
export async function assembleChunks(sections,{at,chunkStatements}){
 const chunks=[];
 for(const [kind,units] of sections){
  let current=null;
  const flush=()=>{if(current&&current.items.length)chunks.push(current);current=null;};
  for(const unit of units){
   if(unit.length+1>chunkStatements)throw refuse('invalid_chunk_size','a unit exceeds the chunk size');
   if(!current||current.items.length+unit.length>chunkStatements-1){flush();current={kind,items:[]};}
   current.items.push(...unit);
  }
  flush();
 }
 const built=[];
 for(const [index,chunk] of chunks.entries()){
  const statements=[[GUARD_SQL,[]],...chunk.items.map(it=>[it.sql,it.params(at)])];
  const items=chunk.items.map(({table,key,expect})=>({table,key,expect}));
  const body={no:index,kind:chunk.kind,statements,items};
  built.push({...body,digest:await sectionDigest(body)});
 }
 return built;
}
export const packageCommitment=({planDigest,manifestId,manifestDigest,at,chunkStatements,chunks})=>
 sectionDigest({version:IMPORT_PACKAGE_VERSION,planDigest,manifestId,manifestDigest,at,chunkStatements,chunks:chunks.map(c=>({no:c.no,kind:c.kind,digest:c.digest}))});

export async function buildImportPackage(plan,{at,chunkStatements=DEFAULT_CHUNK_STATEMENTS,manifestDigest=null}={}){
 await verifyPlan(plan);
 if(typeof at!=='string'||!ISO.test(at)||Number.isNaN(Date.parse(at)))throw refuse('invalid_at','an ISO instant is required (it is part of the package digest)');
 if(!Number.isInteger(chunkStatements)||chunkStatements<6||chunkStatements>MAX_CHUNK_STATEMENTS)throw refuse('invalid_chunk_size',`6..${MAX_CHUNK_STATEMENTS}`);
 if(manifestDigest!==null&&!HEX64.test(manifestDigest))throw refuse('invalid_manifest_digest');
 const built=await assembleChunks(importSections(plan),{at,chunkStatements});
 const counts={archives:plan.archives.length,candidates:plan.candidates.length,intents:plan.intents.length,items:plan.items.length,itemFacts:plan.itemFacts.length,
  receipts:plan.receipts.length,diaryIdentity:plan.diaryIdentity.length,diaryBacklog:plan.diaryBacklog.length,manifest:plan.manifest?1:0,manifestKeys:plan.manifestKeys.length,
  executor:plan.executor?1:0,orchestration:plan.orchestration?1:0,runs:plan.runs.length};
 const rows=built.reduce((n,c)=>n+c.items.length,0);
 if(rows!==plan.accounting.imported)throw refuse('package_accounting_mismatch','rows');
 const notImported={excluded:plan.accounting.excluded,pending:plan.accounting.pending,duplicates:plan.accounting.duplicate,migrationJson:'no_table',candidatesJson:'no_table',unsealedIntents:'pending'};
 const bytes=built.map(c=>canonicalJson(c.statements).length);
 const pkg={tool:'personal-control-import',version:IMPORT_PACKAGE_VERSION,createOnly:true,liveExecution:false,
  planDigest:plan.digest,manifestId:plan.manifestId,manifestDigest,at,chunkStatements,
  accounting:{input:plan.accounting,counts,rows,chunks:built.length,notImported,
   budget:{maxStatementsPerChunk:Math.max(0,...built.map(c=>c.statements.length)),maxChunkBytes:Math.max(0,...bytes),totalBytes:bytes.reduce((a,b)=>a+b,0)}},
  chunks:built};
 pkg.packageDigest=await packageCommitment({planDigest:pkg.planDigest,manifestId:pkg.manifestId,manifestDigest,at,chunkStatements,chunks:built});
 return pkg;
}
export async function verifyPackage(pkg,plan){
 if(!pkg||pkg.tool!=='personal-control-import'||pkg.createOnly!==true||!Array.isArray(pkg.chunks))throw refuse('package_invalid');
 if(!plan)throw refuse('plan_required','a package is verified against the pinned plan it was built from');
 for(const chunk of pkg.chunks){
  const {digest,...body}=chunk;
  if(await sectionDigest(body)!==digest)throw refuse('chunk_digest_mismatch',String(chunk.no));
 }
 await verifyPlan(plan);
 if(plan.digest!==pkg.planDigest)throw refuse('package_plan_mismatch');
 let regenerated;
 try{regenerated=await buildImportPackage(plan,{at:pkg.at,chunkStatements:pkg.chunkStatements,manifestDigest:pkg.manifestDigest??null});}
 catch(error){throw refuse('package_invalid','parameters: '+error.message);}
 if(canonicalJson(regenerated)!==canonicalJson(pkg)){
  const bad=regenerated.chunks.findIndex((c,i)=>canonicalJson(c)!==canonicalJson(pkg.chunks[i]));
  throw refuse('package_content_mismatch',bad>=0?'chunk '+bad:'envelope');
 }
 return true;
}

const same=(a,b)=>(a===null||a===undefined?null:a)===(b===null||b===undefined?null:b);
const selectFor=it=>{
 const cols=Object.keys(it.expect),keys=Object.keys(it.key);
 const select=cols.length?cols.join(','):Object.keys(it.key).join(',');
 return ['SELECT '+select+' FROM '+it.table+' WHERE '+keys.map(k=>k+'=?').join(' AND '),keys.map(k=>it.key[k])];
};
function slots(out,count,what){
 if(!Array.isArray(out)||out.length!==count)throw refuse('readback_malformed',what+': response cardinality');
 return out.map((slot,i)=>{
  if(!slot||typeof slot!=='object'||slot.success===false||!Array.isArray(slot.results)||slot.results.length>1)throw refuse('readback_malformed',what+': response slot '+i);
  const row=slot.results[0]??null;
  if(row!==null&&(typeof row!=='object'||Array.isArray(row)))throw refuse('readback_malformed',what+': row '+i);
  return row;
 });
}
export async function classifyChunk(db,chunk){
 const out=slots(await db.batch(chunk.items.map(it=>{const [sql,params]=selectFor(it);return db.prepare(sql).bind(...params);})),chunk.items.length,'chunk '+chunk.no);
 let present=0,absent=0;const conflicts=[];
 chunk.items.forEach((it,i)=>{
  const row=out[i];
  if(!row){absent++;return;}
  const different=Object.keys(it.expect).filter(c=>!same(row[c],it.expect[c]));
  if(!different.length){present++;return;}
  conflicts.push({table:it.table,key:it.key,columns:different});
 });
 const state=conflicts.length?'conflict':present===chunk.items.length?'applied':absent===chunk.items.length?'absent':'partial';
 return {state,present,absent,settled:0,conflicts};
}
async function missingFilms(db,chunk){
 const ids=[...new Set(chunk.items.flatMap(i=>[i.key.film_id,i.expect.film_id]).filter(Boolean))];
 if(!ids.length)return [];
 const rows=(await db.prepare('SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all()).results||[];
 const have=new Set(rows.map(r=>r.id));
 return ids.filter(id=>!have.has(id)).sort(text);
}
export async function createImportRun(pkg,plan,{packageDigest}={}){
 if(typeof packageDigest!=='string'||!HEX64.test(packageDigest))throw refuse('approved_digest_required','the approved package digest pin');
 if(!pkg||pkg.packageDigest!==packageDigest)throw refuse('package_digest_mismatch','not the approved package');
 await verifyPackage(pkg,plan);
 const verified=JSON.parse(canonicalJson(pkg));
 const count=verified.chunks.length;
 const refusal=(chunk,state)=>refuse('chunk_'+state.state,JSON.stringify({chunk:chunk.no,present:state.present,absent:state.absent,conflicts:state.conflicts.slice(0,5)}));
 const done=(no,outcome)=>({chunk:no,digest:verified.chunks[no].digest,outcome,rows:verified.chunks[no].items.length});
 async function preflight(db){
  const states=[];let firstAbsent=count;
  for(let no=0;no<count;no++){
   const state=await classifyChunk(db,verified.chunks[no]);
   if(state.state==='applied'){if(firstAbsent<count)throw refuse('out_of_order',JSON.stringify({chunk:no,state:'applied_after_absent',firstAbsent}));}
   else if(state.state==='absent'){if(firstAbsent===count)firstAbsent=no;}
   else throw refusal(verified.chunks[no],state);
   states.push(state.state);
  }
  return {states,firstAbsent};
 }
 async function write(db,no,onReceipt=null){
  const chunk=verified.chunks[no];
  const missing=await missingFilms(db,chunk);
  if(missing.length)throw refuse('film_missing',missing.slice(0,5).join(','));
  let failure=null;
  try{await db.batch(chunk.statements.map(([sql,params])=>db.prepare(sql).bind(...params)));}catch(error){failure=error;}
  const receipt=outcome=>{if(onReceipt)onReceipt({chunk:no,digest:chunk.digest,outcome,rows:chunk.items.length});};
  let after;
  try{after=await classifyChunk(db,chunk);}
  catch(error){receipt('chunk_outcome_unknown');throw refuse('chunk_outcome_unknown',JSON.stringify({chunk:no,write:failure?'errored':'returned',readback:error.code??String(error?.message??error)}));}
  if(after.state==='applied'){const outcome=failure?'applied_after_error':'applied';receipt(outcome);return done(no,outcome);}
  if(failure&&after.state==='absent'&&failure.outcomeUncertain===true){receipt('chunk_outcome_unknown');throw refuse('chunk_outcome_unknown',JSON.stringify({chunk:no,write:'errored',readback:'absent_after_uncertain_transport'}));}
  if(failure&&after.state==='absent'){receipt('chunk_failed');throw refuse('chunk_failed',String(failure?.cause?.message??failure?.message??failure));}
  receipt('chunk_'+after.state);
  throw refusal(chunk,after);
 }
 async function runChunk(db,no,{onReceipt=null}={}){
  if(!Number.isInteger(no)||no<0||no>=count)throw refuse('chunk_out_of_range',String(no));
  const {states}=await preflight(db);
  for(let i=0;i<no;i++)if(states[i]!=='applied')throw refuse('out_of_order',JSON.stringify({chunk:no,prefix:i,state:states[i]}));
  if(states[no]==='applied')return done(no,'already_applied');
  return write(db,no,onReceipt);
 }
 async function resume(db,{stopAfter=Infinity,onReceipt=null}={}){
  const {states,firstAbsent}=await preflight(db);
  const results=states.slice(0,firstAbsent).map((_,no)=>done(no,'already_applied'));
  let written=0;
  for(let no=firstAbsent;no<count&&written<stopAfter;no++){results.push(await write(db,no,onReceipt));written++;}
  return results;
 }
 return {packageDigest,chunks:count,runChunk,resume,runAll:db=>resume(db)};
}

const TABLES=['personal_rated_archive','personal_rated_candidate','personal_import_intent','personal_import_chunk_item','personal_import_chunk_item_fact','personal_import_receipt','personal_diary_identity','personal_diary_backlog','personal_documents_manifest','personal_documents_manifest_key','personal_executor','personal_orchestration','personal_sync_run'];
const countRow=async(db,table)=>{
 const row=await db.prepare('SELECT COUNT(*) AS n FROM '+table).first();
 if(!row||typeof row!=='object'||!Number.isInteger(row.n)||row.n<0)throw refuse('readback_malformed','count of '+table);
 return row.n;
};
export async function verifyImported(db,pkg){
 if(!pkg||!Array.isArray(pkg.chunks))throw refuse('package_invalid','chunks are required');
 const counts={};let applied=0;const bad=[];
 for(const chunk of pkg.chunks){
  const state=await classifyChunk(db,chunk);
  if(state.state==='applied'){applied++;for(const it of chunk.items)counts[it.table]=(counts[it.table]||0)+1;}
  else bad.push({chunk:chunk.no,state:state.state,present:state.present,absent:state.absent,conflicts:state.conflicts.slice(0,5)});
 }
 const extraRows={};
 for(const table of TABLES){
  const n=await countRow(db,table);
  if(n!==(counts[table]||0))extraRows[table]=n-(counts[table]||0);
 }
 const complete=bad.length===0&&Object.keys(extraRows).length===0;
 return {complete,chunks:pkg.chunks.length,applied,settled:0,counts,extraRows,bad};
}

const keyed=(list,keyOf)=>new Map(list.map(x=>[keyOf(x),x]));
function diffRows(base,next,keyOf){
 const a=keyed(base,keyOf),b=keyed(next,keyOf);
 const out={unchanged:0,added:[],changed:[],removed:[]};
 for(const [key,row] of b){
  const old=a.get(key);
  if(!old){out.added.push(key);continue;}
  if(canonicalJson(old)===canonicalJson(row)){out.unchanged++;continue;}
  out.changed.push(key);
 }
 for(const key of a.keys())if(!b.has(key))out.removed.push(key);
 for(const k of ['added','changed','removed'])out[k].sort(text);
 return out;
}
export async function planControlDelta(basePlan,nextPlan){
 await verifyPlan(basePlan);await verifyPlan(nextPlan);
 const rows={
  diaryIdentity:diffRows(basePlan.diaryIdentity,nextPlan.diaryIdentity,r=>r.lid),
  diaryBacklog:diffRows(basePlan.diaryBacklog,nextPlan.diaryBacklog,r=>r.lid),
  archives:diffRows(basePlan.archives,nextPlan.archives,r=>r.archiveSha256),
  candidates:diffRows(basePlan.candidates,nextPlan.candidates,r=>r.archiveSha256+'|'+r.code),
  intents:diffRows(basePlan.intents,nextPlan.intents,r=>r.archiveSha256+'|'+r.chunkNo),
  items:diffRows(basePlan.items,nextPlan.items,r=>r.archiveSha256+'|'+r.chunkNo+'|'+r.lid),
  itemFacts:diffRows(basePlan.itemFacts,nextPlan.itemFacts,r=>r.archiveSha256+'|'+r.chunkNo+'|'+r.lid+'|'+r.factKind),
  receipts:diffRows(basePlan.receipts,nextPlan.receipts,r=>r.archiveSha256+'|'+r.chunkNo),
  manifestKeys:diffRows(basePlan.manifestKeys,nextPlan.manifestKeys,r=>r.manifestId+'|'+r.documentKey),
  executor:diffRows(basePlan.executor?[basePlan.executor]:[],nextPlan.executor?[nextPlan.executor]:[],()=>'1'),
  orchestration:diffRows(basePlan.orchestration?[basePlan.orchestration]:[],nextPlan.orchestration?[nextPlan.orchestration]:[],()=>'1'),
  runs:diffRows(basePlan.runs,nextPlan.runs,r=>r.runId),
  manifest:diffRows(basePlan.manifest?[basePlan.manifest]:[],nextPlan.manifest?[nextPlan.manifest]:[],()=>'1'),
  pending:diffRows(basePlan.pending,nextPlan.pending,r=>r.kind+'|'+r.key),
  excluded:diffRows(basePlan.excluded,nextPlan.excluded,r=>r.key+'|'+r.reason),
 };
 const promoted=[];
 if(rows.pending.removed.length){
  const still=[];
  for(const key of rows.pending.removed){
   const [kind,...rest]=key.split('|');
   const docKey=rest.join('|');
   const m=kind==='intent'?docKey.match(CHUNK_INTENT):null;
   const sha=m?.[1],no=m?Number(m[2]):NaN;
   if(m&&nextPlan.intents.some(i=>i.archiveSha256===sha&&Number(i.chunkNo)===no)&&nextPlan.receipts.some(r=>r.archiveSha256===sha&&Number(r.chunkNo)===no))promoted.push(key);
   else still.push(key);
  }
  rows.pending.removed=still;
  rows.pending.promoted=promoted;
 }
 const blockers=[];
 for(const [name,d] of Object.entries(rows)){
  if(d.removed.length)blockers.push({table:name,reason:'removed_since_baseline',keys:d.removed.slice(0,20)});
 }
 const summary=Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,{unchanged:v.unchanged,added:v.added.length,changed:v.changed.length,removed:v.removed.length,...(Array.isArray(v.promoted)?{promoted:v.promoted.length}:{})}]));
 const delta={tool:'personal-control-delta',version:1,readOnly:true,liveExecution:false,basePlanDigest:basePlan.digest,nextPlanDigest:nextPlan.digest,
  rows:summary,detail:rows,blockers,safeForCatchUp:blockers.length===0};
 delta.digest=await sectionDigest(delta);
 return delta;
}
export {CHUNK_KINDS};
