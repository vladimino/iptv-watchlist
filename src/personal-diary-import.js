// AIR-906 (ADR 0246 G2, Stage B). The create-only baseline IMPORT PACKAGE of Diary history, the removal queue
// and the Diary cursor, built from one verified freeze (src/personal-diary-freeze.js), plus the readback
// classifier, the chunk runner and the freeze-to-freeze DELTA planner that G3 consumes. OFFLINE and INERT:
// nothing in the Worker imports this module. Callers are tests (scratch D1 over the real migration chain) and a
// dormant owner-gated operator that still needs an exact L3 GO before any production write. Building a package
// performs no I/O; running a chunk needs an explicit database handle.
//
// Create-only. Viewing, lookup, ref and cursor statements are plain INSERTs. `personal_removal_control` is
// seeded by migration 0073, so its one statement is a compare-and-swap UPDATE that writes only while the row
// is still the unused seed; a matching already-imported control row classifies as applied. Each batch starts
// with one guard that passes only while Stage A is open at its flip generation, Stage B has no recorded flip
// (the marker row absent, or closed and never flipped) and the legacy ratings authority is d1/open. The I4 OPEN
// writers and the I4 pre-flip seams (`importViewingHistory`, `importDiaryCursor`) are not used here: G2 is
// the create-only package runner.
//
// Facts stay Stage A. This package writes no `personal_fact` row and never derives a fact from a viewing.
// Order is viewings, then the removal queue, then the cursor LAST. An unattributed or conflicting viewing is
// pending and is not stored (`personal_viewing.film_id` is required). The removal queue never mints a Film:
// an unresolved lookup is imported with `film_id` null.
import {canonicalJson,sectionDigest} from './personal-baseline.js';
import {DOCUMENT_KEYS} from './personal-diary-freeze.js';

export const IMPORT_PACKAGE_VERSION=1;
export const DEFAULT_CHUNK_STATEMENTS=40;
export const MAX_CHUNK_STATEMENTS=90;
export const MIN_CHUNK_STATEMENTS=24;

export class PersonalDiaryImportError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalDiaryImportError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalDiaryImportError(code,detail);
const text=(a,b)=>(a<b?-1:a>b?1:0);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const HEX64=/^[0-9a-f]{64}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const FILM_ID=/^film:[^\s]{1,190}$/;
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const VIEWING_ID=/^\d{1,20}$/;
const EVENT_KEY=/^(?:events\/items\/\d{13}-[A-Za-z0-9_-]{1,160}|events\/pub\/[A-Za-z0-9_.:-]{1,120})\.json$/;
const LOOKUP_STATES=new Set(['pending','rated','not_rated','gave_up','expired','conflict','not_found']);
const PAUSED_BY=new Set(['blocked','rate_limited','upstream_cooldown']);
const REF_ISSUES=new Set(['event_missing','film_not_in_event','event_unrated','event_identity']);
const CHUNK_KINDS=['viewings','removal_lookups','removal_control','cursor'];
const CONTROL_SEED=Object.freeze({rev:1,dropped_refs:0,paused_until:null,paused_by:null,legacy_link_json:null,updated_at:'1970-01-01T00:00:00.000Z'});

export const GUARD_SQL="INSERT INTO personal_guard (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM personal_guard WHERE id=1) AND EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND state='open' AND flip_generation IS NOT NULL AND generation=flip_generation) AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='B' AND (state<>'closed' OR flip_generation IS NOT NULL)) AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open') THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok";

const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const isIso=value=>typeof value==='string'&&ISO.test(value)&&Number.isFinite(Date.parse(value));
const isDate=value=>typeof value==='string'&&DATE.test(value)&&new Date(Date.parse(value+'T00:00:00Z')).toISOString().slice(0,10)===value;
const halfStar=value=>typeof value==='number'&&value>=0.5&&value<=5&&value*2===Math.round(value*2);
const toIso=(value,field)=>{
 if(value==null||value==='')return null;
 if(isIso(value))return value.length===20?value.replace(/Z$/,'.000Z'):value;
 const ms=Date.parse(value);
 if(!Number.isFinite(ms))throw refuse('plan_invalid',field||String(value));
 return new Date(ms).toISOString();
};
const jsonText=value=>{
 if(value==null)return null;
 const out=JSON.stringify(value);
 return out.length&&out.length<=4000?out:undefined;
};
const fitJsonArray=value=>{
 if(!Array.isArray(value))return undefined;
 const out=JSON.stringify(value);
 return out.length>=2&&out.length<=4000?out:undefined;
};

function exclude(list,key,reason){list.push({key,reason});}
function pending(list,kind,key,reason){list.push({kind,key,reason});}

function checkClaims(claims){
 if(!Array.isArray(claims))throw refuse('plan_invalid','claims is not a list');
 const byId=new Map(),rows=new Set();
 for(const row of claims){
  if(!isObject(row)||typeof row.filmId!=='string'||!FILM_ID.test(row.filmId)||!['letterboxd','tmdb'].includes(row.scheme)||typeof row.value!=='string'||!row.value.length||row.value.length>100)throw refuse('plan_invalid','claim row');
  if(![0,1].includes(Number(row.trusted))||![0,1].includes(Number(row.conflicting)))throw refuse('plan_invalid','claim flags');
  const id=row.scheme+':'+row.value,rowKey=row.filmId+'|'+id;
  if(rows.has(rowKey))throw refuse('plan_invalid','duplicate claim '+rowKey);
  rows.add(rowKey);
  if(!byId.has(id))byId.set(id,{trusted:new Set(),conflicting:new Set()});
  const entry=byId.get(id);
  if(Number(row.trusted)===1&&Number(row.conflicting)===0)entry.trusted.add(row.filmId);
  if(Number(row.conflicting)===1)entry.conflicting.add(row.filmId);
 }
 const attribute=({lid=null,tmdb=null})=>{
  const films=new Set();
  for(const [scheme,value] of [['letterboxd',lid],['tmdb',tmdb]]){
   if(value==null)continue;
   const entry=byId.get(scheme+':'+value);
   if(!entry)continue;
   if(entry.conflicting.size)return {status:'conflict',reason:'conflicting_claim'};
   for(const film of entry.trusted)films.add(film);
  }
  if(films.size>1)return {status:'conflict',reason:'competing_claims'};
  if(films.size===1)return {status:'attributed',filmId:[...films][0]};
  return {status:'pending',reason:'unattributed'};
 };
 return {attribute};
}

function planViewing(key,raw,claims,viewings,pendingList,excluded,seenKeys,dup){
 const itemKey=DOCUMENT_KEYS.diaryHistory+'#'+key;
 if(!isObject(raw)||typeof raw.key!=='string'||raw.key!==key||!raw.key.length||raw.key.length>400){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(!['viewing_id','identity_date'].includes(raw.keyBasis)){exclude(excluded,itemKey,'malformed_viewing');return;}
 const lid=raw.identity?.type==='letterboxd_lid'&&typeof raw.identity.value==='string'?raw.identity.value:null;
 if(lid!=null&&!LID.test(lid)){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(raw.watchedDate!=null&&!isDate(raw.watchedDate)){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(!(raw.ratingAtEntry==null||halfStar(raw.ratingAtEntry))){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(![true,false,'unknown'].includes(raw.rewatch)){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(raw.viewingId!=null&&(typeof raw.viewingId!=='string'||!VIEWING_ID.test(raw.viewingId))){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(raw.keyBasis==='viewing_id'&&!raw.viewingId){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(raw.keyBasis==='identity_date'&&!raw.watchedDate){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(!isIso(raw.firstObservedAt)||!isIso(raw.observedAt)){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(!Number.isInteger(raw.page)||raw.page<1){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(!Number.isInteger(raw.viewings)||raw.viewings<1){exclude(excluded,itemKey,'malformed_viewing');return;}
 if(raw.keyBasis==='identity_date'&&(!Number.isInteger(raw.rewatchRows)||raw.rewatchRows<0||!Number.isInteger(raw.rewatchUnknownRows)||raw.rewatchUnknownRows<0)){exclude(excluded,itemKey,'malformed_viewing');return;}
 const ratings=fitJsonArray(raw.ratingsAtEntry??[raw.ratingAtEntry??null]);
 const aliases=fitJsonArray(raw.aliases??[]);
 const changes=fitJsonArray(raw.changes??[]);
 if(ratings===undefined||aliases===undefined||changes===undefined){exclude(excluded,itemKey,'malformed_viewing');return;}
 const attr=claims.attribute({lid});
 if(attr.status==='pending'){pending(pendingList,'viewing',itemKey,attr.reason);return;}
 if(attr.status==='conflict'){pending(pendingList,'viewing',itemKey,attr.reason);return;}
 const rowKey=attr.filmId+'\0'+raw.key;
 if(seenKeys.has(rowKey)){dup.count++;return;}
 seenKeys.add(rowKey);
 viewings.push({
  filmId:attr.filmId,viewingKey:raw.key,keyBasis:raw.keyBasis,viewingId:raw.viewingId??null,watchedDate:raw.watchedDate??null,
  viewings:raw.viewings,viewingsCertain:raw.viewingsCertain===true?1:0,ratingAtEntry:raw.ratingAtEntry??null,ratingsAtEntryJson:ratings,
  rewatch:raw.rewatch===true?'true':raw.rewatch===false?'false':'unknown',rewatchRows:raw.keyBasis==='identity_date'?raw.rewatchRows: (raw.rewatchRows??null),
  rewatchUnknownRows:raw.keyBasis==='identity_date'?raw.rewatchUnknownRows:(raw.rewatchUnknownRows??null),identityLid:lid,
  aliasesJson:aliases,changesJson:changes,firstObservedAt:toIso(raw.firstObservedAt,'firstObservedAt'),observedAt:toIso(raw.observedAt,'observedAt'),
  page:raw.page,sourceKey:itemKey,
 });
}

function planCursor(doc,excluded){
 if(doc==null)return null;
 if(!isObject(doc)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 const coverage=isObject(doc.coverage)?doc.coverage:{};
 const newest=coverage.newestWatchedDate??null,oldest=coverage.oldestWatchedDate??null;
 if(newest!=null&&!isDate(newest)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 if(oldest!=null&&!isDate(oldest)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 if(doc.resumePage!=null&&(!Number.isInteger(doc.resumePage)||doc.resumePage<2)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 for(const field of ['lastAttemptAt','lastSuccessAt','lastFailureAt']){
  if(doc[field]!=null){
   try{if(!toIso(doc[field],field)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}}
   catch{exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
  }
 }
 if(doc.lastOutcome!=null&&(typeof doc.lastOutcome!=='string'||!doc.lastOutcome.length||doc.lastOutcome.length>40)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 if(doc.stopReason!=null&&(typeof doc.stopReason!=='string'||!doc.stopReason.length||doc.stopReason.length>200)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 const counts=doc.counts==null?null:jsonText(doc.counts);
 if(counts===undefined){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 const writer=isObject(doc.writer)?doc.writer:null;
 const runId=writer?.runId==null?null:String(writer.runId);
 const step=writer?.step==null?null:String(writer.step);
 if(runId!=null&&(!runId.length||runId.length>100)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 if(step!=null&&(!step.length||step.length>100)){exclude(excluded,DOCUMENT_KEYS.diaryState,'malformed_cursor');return null;}
 const reached=coverage.reachedEnd===true;
 return {
  newestWatchedDate:newest,oldestWatchedDate:oldest,reachedEnd:reached?1:0,
  resumePage:reached?null:(doc.resumePage??null),windowRecent:coverage.window==='recent'?1:0,
  lastAttemptAt:doc.lastAttemptAt==null?null:toIso(doc.lastAttemptAt,'lastAttemptAt'),
  lastSuccessAt:doc.lastSuccessAt==null?null:toIso(doc.lastSuccessAt,'lastSuccessAt'),
  lastFailureAt:doc.lastFailureAt==null?null:toIso(doc.lastFailureAt,'lastFailureAt'),
  lastOutcome:doc.lastOutcome??null,stopReason:doc.stopReason??null,countsJson:counts,
  writerRunId:runId,writerStep:step,
 };
}

function planRef(lid,raw){
 if(!isObject(raw)||typeof raw.eventKey!=='string'||!EVENT_KEY.test(raw.eventKey))return {error:'malformed_removal_ref'};
 const sourceRunId=raw.sourceRunId==null||raw.sourceRunId===''?null:(typeof raw.sourceRunId==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(raw.sourceRunId)?raw.sourceRunId:undefined);
 if(sourceRunId===undefined)return {error:'malformed_removal_ref'};
 let at=null;
 if(raw.at!=null&&raw.at!==''){
  try{at=toIso(raw.at,'ref.at');}catch{return {error:'malformed_removal_ref'};}
 }
 const resolved=raw.resolved===true?1:0;
 let checkedAt=null;
 if(raw.checkedAt!=null&&raw.checkedAt!==''){
  try{checkedAt=toIso(raw.checkedAt,'ref.checkedAt');}catch{return {error:'malformed_removal_ref'};}
 }
 const issue=raw.issue==null||raw.issue===''?null:(typeof raw.issue==='string'&&REF_ISSUES.has(raw.issue)?raw.issue:undefined);
 if(issue===undefined)return {error:'malformed_removal_ref'};
 return {lid,eventKey:raw.eventKey,sourceRunId,at,resolved,checkedAt,issue};
}

function planLookup(lid,raw,claims,excluded){
 const itemKey=DOCUMENT_KEYS.removalQueue+'#'+lid;
 if(!LID.test(lid)||!isObject(raw))return {error:'malformed_removal_lookup'};
 const url=typeof raw.url==='string'&&raw.url.length&&raw.url.length<=300?raw.url:null;
 if(!url)return {error:'malformed_removal_lookup'};
 const state=typeof raw.state==='string'&&LOOKUP_STATES.has(raw.state)?raw.state:null;
 if(!state)return {error:'malformed_removal_lookup'};
 const attempts=Number.isInteger(raw.attempts)&&raw.attempts>=0?raw.attempts:null;
 if(attempts==null)return {error:'malformed_removal_lookup'};
 let enqueuedAt,nextAttemptAt=null,lastAttemptAt=null,checkedAt=null,claimAt=null;
 try{
  enqueuedAt=toIso(raw.enqueuedAt,'enqueuedAt');
  if(!enqueuedAt)return {error:'malformed_removal_lookup'};
  nextAttemptAt=raw.nextAttemptAt==null||raw.nextAttemptAt===''?null:toIso(raw.nextAttemptAt,'nextAttemptAt');
  lastAttemptAt=raw.lastAttemptAt==null||raw.lastAttemptAt===''?null:toIso(raw.lastAttemptAt,'lastAttemptAt');
  checkedAt=raw.checkedAt==null||raw.checkedAt===''?null:toIso(raw.checkedAt,'checkedAt');
  const claim=isObject(raw.claim)?raw.claim:null;
  claimAt=claim?.at==null||claim.at===''?null:toIso(claim.at,'claim.at');
 }catch{return {error:'malformed_removal_lookup'};}
 const lastResult=raw.lastResult==null||raw.lastResult===''?null:(typeof raw.lastResult==='string'&&raw.lastResult.length&&raw.lastResult.length<=40?raw.lastResult:undefined);
 if(lastResult===undefined)return {error:'malformed_removal_lookup'};
 const lastError=raw.lastError==null||raw.lastError===''?null:(typeof raw.lastError==='string'&&raw.lastError.length&&raw.lastError.length<=120?raw.lastError:undefined);
 if(lastError===undefined)return {error:'malformed_removal_lookup'};
 const rating=raw.rating==null?null:(halfStar(raw.rating)?raw.rating:undefined);
 if(rating===undefined)return {error:'malformed_removal_lookup'};
 const claim=isObject(raw.claim)?raw.claim:null;
 const claimToken=claim?.token==null||claim.token===''?null:(typeof claim.token==='string'&&claim.token.length&&claim.token.length<=100?claim.token:undefined);
 if(claimToken===undefined)return {error:'malformed_removal_lookup'};
 if((claimToken==null)!==(claimAt==null))return {error:'malformed_removal_lookup'};
 const legacy=raw.legacy===true||(!Array.isArray(raw.refs)&&raw.legacy!==false)?1:0;
 const legacyLink=raw.legacyLink==null?null:jsonText(raw.legacyLink);
 if(legacyLink===undefined)return {error:'malformed_removal_lookup'};
 const attr=claims.attribute({lid});
 const filmId=attr.status==='attributed'?attr.filmId:null;
 const refs=[];
 if(Array.isArray(raw.refs)){
  const seen=new Set();
  for(const ref of raw.refs){
   const planned=planRef(lid,ref);
   if(planned.error)return {error:planned.error};
   if(seen.has(planned.eventKey))return {error:'duplicate_removal_ref'};
   seen.add(planned.eventKey);
   refs.push(planned);
  }
  if(refs.length>20)return {error:'malformed_removal_lookup'};
 }
 return {lookup:{lid,filmId,url,state,attempts,enqueuedAt,nextAttemptAt,lastAttemptAt,lastResult,lastError,rating,checkedAt,claimToken,claimAt,legacy,legacyLinkJson:legacyLink,sourceKey:itemKey},refs};
}

function planRemoval(doc,claims,excluded){
 if(doc==null)return {control:null,lookups:[],refs:[]};
 if(!isObject(doc)||!isObject(doc.films)||(doc.schemaVersion!==1&&doc.schemaVersion!==2)){exclude(excluded,DOCUMENT_KEYS.removalQueue,'malformed_removal_queue');return {control:null,lookups:[],refs:[]};}
 const lookups=[],refs=[];
 for(const lid of Object.keys(doc.films).sort(text)){
  const planned=planLookup(lid,doc.films[lid],claims,excluded);
  if(planned.error){exclude(excluded,DOCUMENT_KEYS.removalQueue+'#'+lid,planned.error);continue;}
  lookups.push(planned.lookup);
  refs.push(...planned.refs);
 }
 const dropped=Number.isInteger(doc.droppedRefs)&&doc.droppedRefs>=0?doc.droppedRefs:0;
 let pausedUntil=null;
 if(doc.pausedUntil!=null&&doc.pausedUntil!==''){
  try{pausedUntil=typeof doc.pausedUntil==='number'?new Date(doc.pausedUntil).toISOString():toIso(doc.pausedUntil,'pausedUntil');}
  catch{exclude(excluded,DOCUMENT_KEYS.removalQueue,'malformed_removal_control');return {control:null,lookups,refs};}
 }
 const pausedBy=doc.pausedBy==null||doc.pausedBy===''?null:(typeof doc.pausedBy==='string'&&PAUSED_BY.has(doc.pausedBy)?doc.pausedBy:undefined);
 if(pausedBy===undefined){exclude(excluded,DOCUMENT_KEYS.removalQueue,'malformed_removal_control');return {control:null,lookups,refs};}
 const legacyLink=doc.legacyLink==null?null:jsonText(doc.legacyLink);
 if(legacyLink===undefined){exclude(excluded,DOCUMENT_KEYS.removalQueue,'malformed_removal_control');return {control:null,lookups,refs};}
 const control={droppedRefs:dropped,pausedUntil,pausedBy,legacyLinkJson:legacyLink,sourceKey:DOCUMENT_KEYS.removalQueue};
 return {control,lookups,refs};
}

export async function planDiaryBaseline(bundle){
 if(!bundle||!isObject(bundle.manifest)||!isObject(bundle.documents)||bundle.manifest.complete!==true)throw refuse('plan_invalid','not a diary freeze bundle');
 const docs=bundle.documents,excluded=[],pendingList=[],seen=new Set();
 let historyDuplicates=0;
 const claims=checkClaims(docs.claims??[]);
 seen.add('claims');
 const viewings=[];
 const history=docs[DOCUMENT_KEYS.diaryHistory];
 if(history!=null){
  seen.add(DOCUMENT_KEYS.diaryHistory);
  if(!isObject(history)||!isObject(history.entries))exclude(excluded,DOCUMENT_KEYS.diaryHistory,'malformed_history');
  else{
   const seenKeys=new Set(),dup={count:0};
   for(const key of Object.keys(history.entries).sort(text))planViewing(key,history.entries[key],claims,viewings,pendingList,excluded,seenKeys,dup);
   historyDuplicates=dup.count;
  }
 }
 const cursorDoc=docs[DOCUMENT_KEYS.diaryState];
 if(cursorDoc!=null)seen.add(DOCUMENT_KEYS.diaryState);
 const cursor=planCursor(cursorDoc??null,excluded);
 const removalDoc=docs[DOCUMENT_KEYS.removalQueue];
 if(removalDoc!=null)seen.add(DOCUMENT_KEYS.removalQueue);
 const removal=planRemoval(removalDoc??null,claims,excluded);
 for(const key of Object.keys(docs).sort(text))if(!seen.has(key))exclude(excluded,key,'unclassified_diary_document');
 const imported=viewings.length+removal.lookups.length+removal.refs.length+(removal.control?1:0)+(cursor?1:0);
 const accounting={input:imported+historyDuplicates+excluded.length+pendingList.length,imported,duplicate:historyDuplicates,excluded:excluded.length,pending:pendingList.length};
 if(accounting.input!==accounting.imported+accounting.duplicate+accounting.excluded+accounting.pending)throw refuse('plan_invalid','accounting');
 const plan={tool:'personal-diary-baseline',readOnly:true,liveExecution:false,manifestId:bundle.manifest.id,
  accounting,viewings,lookups:removal.lookups,refs:removal.refs,control:removal.control,cursor,excluded,pending:pendingList,
  notImported:{facts:'stage_a',unattributedViewings:'pending_not_stored'}};
 plan.digest=await sectionDigest((({digest,...rest})=>rest)(plan));
 return plan;
}
export async function verifyPlan(plan){
 if(!plan||typeof plan!=='object'||plan.tool!=='personal-diary-baseline'||plan.readOnly!==true||plan.liveExecution!==false)throw refuse('plan_invalid','not a diary dry-run plan');
 if(typeof plan.digest!=='string'||!HEX64.test(plan.digest))throw refuse('plan_invalid','digest');
 const {digest,...rest}=plan;
 if(await sectionDigest(rest)!==digest)throw refuse('plan_digest_mismatch');
 const a=plan.accounting;
 if(!a||a.input!==a.imported+a.duplicate+a.excluded+a.pending)throw refuse('plan_invalid','accounting');
 for(const field of ['viewings','lookups','refs','excluded','pending'])if(!Array.isArray(plan[field]))throw refuse('plan_invalid',field);
 return true;
}

const item=(table,key,expect,sql,params,extra={})=>({table,key,expect,sql,params,...extra});
const viewingItem=r=>item('personal_viewing',{film_id:r.filmId,viewing_key:r.viewingKey},
 {key_basis:r.keyBasis,viewing_id:r.viewingId,watched_date:r.watchedDate,viewings:r.viewings,viewings_certain:r.viewingsCertain,
  rating_at_entry:r.ratingAtEntry,ratings_at_entry_json:r.ratingsAtEntryJson,rewatch:r.rewatch,rewatch_rows:r.rewatchRows,rewatch_unknown_rows:r.rewatchUnknownRows,
  identity_lid:r.identityLid,aliases_json:r.aliasesJson,changes_json:r.changesJson,first_observed_at:r.firstObservedAt,observed_at:r.observedAt,page:r.page,rev:1},
 'INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
 at=>[r.filmId,r.viewingKey,r.keyBasis,r.viewingId,r.watchedDate,r.viewings,r.viewingsCertain,r.ratingAtEntry,r.ratingsAtEntryJson,r.rewatch,r.rewatchRows,r.rewatchUnknownRows,r.identityLid,r.aliasesJson,r.changesJson,r.firstObservedAt,r.observedAt,r.page,1,at]);
const lookupItem=r=>item('personal_removal_lookup',{lid:r.lid},
 {film_id:r.filmId,url:r.url,state:r.state,attempts:r.attempts,enqueued_at:r.enqueuedAt,next_attempt_at:r.nextAttemptAt,last_attempt_at:r.lastAttemptAt,
  last_result:r.lastResult,last_error:r.lastError,rating:r.rating,checked_at:r.checkedAt,claim_token:r.claimToken,claim_at:r.claimAt,legacy:r.legacy,legacy_link_json:r.legacyLinkJson,rev:1},
 'INSERT INTO personal_removal_lookup (lid,film_id,url,state,attempts,enqueued_at,next_attempt_at,last_attempt_at,last_result,last_error,rating,checked_at,claim_token,claim_at,legacy,legacy_link_json,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
 at=>[r.lid,r.filmId,r.url,r.state,r.attempts,r.enqueuedAt,r.nextAttemptAt,r.lastAttemptAt,r.lastResult,r.lastError,r.rating,r.checkedAt,r.claimToken,r.claimAt,r.legacy,r.legacyLinkJson,1,at]);
const refItem=r=>item('personal_removal_ref',{lid:r.lid,event_key:r.eventKey},
 {source_run_id:r.sourceRunId,at:r.at,resolved:r.resolved,checked_at:r.checkedAt,issue:r.issue},
 'INSERT INTO personal_removal_ref (lid,event_key,source_run_id,at,resolved,checked_at,issue) VALUES (?,?,?,?,?,?,?)',
 ()=>[r.lid,r.eventKey,r.sourceRunId,r.at,r.resolved,r.checkedAt,r.issue]);
const controlItem=r=>item('personal_removal_control',{id:1},
 {rev:2,dropped_refs:r.droppedRefs,paused_until:r.pausedUntil,paused_by:r.pausedBy,legacy_link_json:r.legacyLinkJson},
 'UPDATE personal_removal_control SET rev=2,dropped_refs=?,paused_until=?,paused_by=?,legacy_link_json=?,updated_at=? WHERE id=1 AND rev=1 AND dropped_refs=0 AND paused_until IS NULL AND paused_by IS NULL AND legacy_link_json IS NULL AND updated_at=?',
 at=>[r.droppedRefs,r.pausedUntil,r.pausedBy,r.legacyLinkJson,at,CONTROL_SEED.updated_at],
 {seed:CONTROL_SEED});
const cursorItem=r=>item('personal_diary_cursor',{id:1},
 {rev:1,newest_watched_date:r.newestWatchedDate,oldest_watched_date:r.oldestWatchedDate,reached_end:r.reachedEnd,resume_page:r.resumePage,
  window_recent:r.windowRecent,last_attempt_at:r.lastAttemptAt,last_success_at:r.lastSuccessAt,last_failure_at:r.lastFailureAt,
  last_outcome:r.lastOutcome,stop_reason:r.stopReason,counts_json:r.countsJson,writer_run_id:r.writerRunId,writer_step:r.writerStep},
 'INSERT INTO personal_diary_cursor (id,rev,newest_watched_date,oldest_watched_date,reached_end,resume_page,window_recent,last_attempt_at,last_success_at,last_failure_at,last_outcome,stop_reason,counts_json,writer_run_id,writer_step,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
 at=>[1,1,r.newestWatchedDate,r.oldestWatchedDate,r.reachedEnd,r.resumePage,r.windowRecent,r.lastAttemptAt,r.lastSuccessAt,r.lastFailureAt,r.lastOutcome,r.stopReason,r.countsJson,r.writerRunId,r.writerStep,at]);

export function importSections(plan){
 const refsByLid=new Map();
 for(const ref of plan.refs){
  if(!refsByLid.has(ref.lid))refsByLid.set(ref.lid,[]);
  refsByLid.get(ref.lid).push(ref);
 }
 const lookupUnits=plan.lookups.map(lookup=>{
  const unit=[lookupItem(lookup)];
  for(const ref of refsByLid.get(lookup.lid)||[])unit.push(refItem(ref));
  return unit;
 });
 return [
  ['viewings',plan.viewings.map(r=>[viewingItem(r)])],
  ['removal_lookups',lookupUnits],
  ['removal_control',plan.control?[[controlItem(plan.control)]]:[]],
  ['cursor',plan.cursor?[[cursorItem(plan.cursor)]]:[]],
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
  const items=chunk.items.map(({table,key,expect,seed})=>({table,key,expect,...(seed?{seed}:{})}));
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
 if(!Number.isInteger(chunkStatements)||chunkStatements<MIN_CHUNK_STATEMENTS||chunkStatements>MAX_CHUNK_STATEMENTS)throw refuse('invalid_chunk_size',`${MIN_CHUNK_STATEMENTS}..${MAX_CHUNK_STATEMENTS}`);
 if(manifestDigest!==null&&!HEX64.test(manifestDigest))throw refuse('invalid_manifest_digest');
 const built=await assembleChunks(importSections(plan),{at,chunkStatements});
 const counts={viewings:plan.viewings.length,lookups:plan.lookups.length,refs:plan.refs.length,control:plan.control?1:0,cursor:plan.cursor?1:0};
 const rows=built.reduce((n,c)=>n+c.items.length,0);
 if(rows!==plan.accounting.imported)throw refuse('package_accounting_mismatch','rows');
 const kinds=built.map(c=>c.kind);
 if(kinds.includes('cursor')&&kinds.at(-1)!=='cursor')throw refuse('package_order','cursor must be last');
 const notImported={excluded:plan.accounting.excluded,pending:plan.accounting.pending,duplicates:plan.accounting.duplicate,facts:'stage_a',unattributedViewings:'pending_not_stored'};
 const bytes=built.map(c=>canonicalJson(c.statements).length);
 const pkg={tool:'personal-diary-import',version:IMPORT_PACKAGE_VERSION,createOnly:true,liveExecution:false,
  planDigest:plan.digest,manifestId:plan.manifestId,manifestDigest,at,chunkStatements,
  accounting:{input:plan.accounting,counts,rows,chunks:built.length,notImported,
   budget:{maxStatementsPerChunk:Math.max(0,...built.map(c=>c.statements.length)),maxChunkBytes:Math.max(0,...bytes),totalBytes:bytes.reduce((a,b)=>a+b,0)}},
  chunks:built};
 pkg.packageDigest=await packageCommitment({planDigest:pkg.planDigest,manifestId:pkg.manifestId,manifestDigest,at,chunkStatements,chunks:built});
 return pkg;
}
export async function verifyPackage(pkg,plan){
 if(!pkg||pkg.tool!=='personal-diary-import'||pkg.createOnly!==true||!Array.isArray(pkg.chunks))throw refuse('package_invalid');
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
 const cols=[...Object.keys(it.expect),...(it.seed?Object.keys(it.seed).filter(k=>!(k in it.expect)):[])];
 const keys=Object.keys(it.key);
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
const matches=(row,expect)=>Object.keys(expect).every(c=>same(row[c],expect[c]));
export async function classifyChunk(db,chunk){
 const out=slots(await db.batch(chunk.items.map(it=>{const [sql,params]=selectFor(it);return db.prepare(sql).bind(...params);})),chunk.items.length,'chunk '+chunk.no);
 let present=0,absent=0;const conflicts=[];
 chunk.items.forEach((it,i)=>{
  const row=out[i];
  if(it.table==='personal_removal_control'){
   if(!row){conflicts.push({table:it.table,key:it.key,columns:['missing_seed']});return;}
   if(matches(row,it.expect)){present++;return;}
   if(it.seed&&matches(row,it.seed)){absent++;return;}
   conflicts.push({table:it.table,key:it.key,columns:Object.keys(it.expect).filter(c=>!same(row[c],it.expect[c]))});
   return;
  }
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

const INSERT_TABLES=['personal_viewing','personal_removal_lookup','personal_removal_ref','personal_diary_cursor'];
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
 for(const table of INSERT_TABLES){
  const n=await countRow(db,table);
  if(n!==(counts[table]||0))extraRows[table]=n-(counts[table]||0);
 }
 const control=await countRow(db,'personal_removal_control');
 if(control!==1)extraRows.personal_removal_control=control-1;
 const facts=await countRow(db,'personal_fact');
 const complete=bad.length===0&&Object.keys(extraRows).length===0;
 return {complete,chunks:pkg.chunks.length,applied,settled:0,counts,extraRows,bad,factsUnchangedByThisRead:facts};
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
// The delta core. `base` is the imported side as plan-shaped rows; `next` is a later frozen plan the caller has verified
// (`verifyPlan`) except when a recovered consumer has already projected both sides onto imported columns. A plan is one
// source of `base` (`planDiaryDelta`); rows recovered from the I4 tables are another. Pending/excluded are compared only
// when they were recovered (`pendingRecovered`); I4 does not store them, so a recovered base records that honestly and
// does not invent keys. Vanished imported lookups and refs are applied catch-up (fenced DELETE), not blockers.
// Vanished imported viewings, control, cursor, pending and excluded keys still block. `extra` is merged into the
// delta header (recovered commitment), never into the original path.
export async function diaryDeltaFromSides(base,next,{basePlanDigest,pendingRecovered=true,excludedRecovered=true,extra}={}){
 const rows={
  viewings:diffRows(base.viewings,next.viewings,r=>r.filmId+'|'+r.viewingKey),
  lookups:diffRows(base.lookups,next.lookups,r=>r.lid),
  refs:diffRows(base.refs,next.refs,r=>r.lid+'|'+r.eventKey),
  control:diffRows(base.control?[base.control]:[],next.control?[next.control]:[],()=>'1'),
  cursor:diffRows(base.cursor?[base.cursor]:[],next.cursor?[next.cursor]:[],()=>'1'),
 };
 if(pendingRecovered){
  rows.pending=diffRows(base.pending||[],next.pending||[],r=>r.kind+'|'+r.key);
  const promoted=[];
  if(rows.pending.removed.length){
   const still=[];
   const imported=new Set((next.viewings||[]).map(v=>v.sourceKey));
   for(const key of rows.pending.removed){
    const docKey=key.slice(key.indexOf('|')+1);
    if(imported.has(docKey))promoted.push(key);
    else still.push(key);
   }
   rows.pending.removed=still;
   rows.pending.promoted=promoted;
  }
 }else rows.pending={unchanged:0,added:[],changed:[],removed:[],unrecovered:true};
 if(excludedRecovered)rows.excluded=diffRows(base.excluded||[],next.excluded||[],r=>r.key+'|'+r.reason);
 else rows.excluded={unchanged:0,added:[],changed:[],removed:[],unrecovered:true};
 const blockers=[];
 const appliedRemovals=new Set(['lookups','refs']);
 for(const [name,d] of Object.entries(rows)){
  if(d.removed.length&&!appliedRemovals.has(name))blockers.push({table:name,reason:'removed_since_baseline',keys:d.removed.slice(0,20)});
 }
 const summary=Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,{unchanged:v.unchanged,added:v.added.length,changed:v.changed.length,removed:v.removed.length,...(Array.isArray(v.promoted)?{promoted:v.promoted.length}:{}),...(v.unrecovered?{unrecovered:true}:{})}]));
 const delta={tool:'personal-diary-delta',version:1,readOnly:true,liveExecution:false,basePlanDigest,nextPlanDigest:next.digest,
  rows:summary,detail:rows,blockers,safeForCatchUp:blockers.length===0,...(extra||{})};
 delta.digest=await sectionDigest(delta);
 return delta;
}
export async function planDiaryDelta(basePlan,nextPlan){
 await verifyPlan(basePlan);await verifyPlan(nextPlan);
 return diaryDeltaFromSides({
  viewings:basePlan.viewings,lookups:basePlan.lookups,refs:basePlan.refs,control:basePlan.control,cursor:basePlan.cursor,
  pending:basePlan.pending,excluded:basePlan.excluded,
 },nextPlan,{basePlanDigest:basePlan.digest});
}
export {CHUNK_KINDS,CONTROL_SEED,viewingItem,lookupItem,refItem,controlItem,cursorItem};
