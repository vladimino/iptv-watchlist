// ADR 0246 Stage B Worker seam. Before any recorded B flip every function returns not-handled and the
// document path is unchanged. After the flip, open-at-generation is the I4 row path. A recorded flip that
// is not open fails closed and does not fall back to documents. The Worker must not write a fenced B
// document once the flip is recorded. Unattributed or conflicting viewings stay pending and are not stored.
import {database} from './film-person-authority.js';

const STAGE_SQL="SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='B'";
const HISTORY_KEY='letterboxd/diary/history.json';
const STATE_KEY='letterboxd/diary/state.json';
const QUEUE_KEY='enrichment/removal-rating-lookups.json';
const PAGE=500;
const STATEMENT_CAP=900;
const VIEWING_COLUMNS='film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at';
const CURSOR_COLUMNS='id,rev,newest_watched_date,oldest_watched_date,reached_end,resume_page,window_recent,last_attempt_at,last_success_at,last_failure_at,last_outcome,stop_reason,counts_json,writer_run_id,writer_step,updated_at';
const LOOKUP_COLUMNS='lid,film_id,url,state,attempts,enqueued_at,next_attempt_at,last_attempt_at,last_result,last_error,rating,checked_at,claim_token,claim_at,legacy,legacy_link_json,rev,updated_at';
const STAGE_OPEN="EXISTS (SELECT 1 FROM personal_stage WHERE stage='B' AND state='open' AND generation=flip_generation)";
const FILM_ID=/^film:[^\s]{1,190}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const LOOKUP_STATES=new Set(['pending','rated','not_rated','gave_up','expired','conflict','not_found']);
const PAUSED_BY=new Set(['blocked','rate_limited','upstream_cooldown']);
const REF_ISSUES=new Set(['event_missing','film_not_in_event','event_unrated','event_identity']);
const EVENT_KEY=/^(?:events\/items\/\d{13}-[A-Za-z0-9_-]{1,160}|events\/pub\/[A-Za-z0-9_.:-]{1,120})\.json$/;

function failed(code,cause){const error=new Error(code);error.code=code;if(cause)error.cause=cause;return error;}
function iso24(value){
 if(value==null||value==='')return null;
 if(typeof value==='number'&&Number.isFinite(value))return new Date(value).toISOString();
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
function parseJson(text,fallback=null){
 if(text==null||text==='')return fallback;
 try{return JSON.parse(text);}catch(error){throw failed('ratings_domain_unavailable',error);}
}

export function isStageBKey(key){
 return key===HISTORY_KEY||key===STATE_KEY||key===QUEUE_KEY;
}

export async function stageBMarker(env){
 const db=database(env);
 if(!db)return {authority:'legacy',reason:'no_database'};
 try{
  const row=await one(db,STAGE_SQL);
  if(!row||row.flip==null)return {authority:'legacy'};
  if(row.state==='open'&&Number(row.generation)===Number(row.flip))return {authority:'d1',generation:Number(row.generation)};
  return {authority:'unavailable',reason:'stage_not_open'};
 }catch(error){
  if(error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded')throw error;
  if(/no such table/i.test(String(error?.message||error)))return {authority:'legacy'};
  return {authority:'unavailable',reason:'stage_unreadable'};
 }
}

function viewingRowToEntry(row){
 const entry={key:row.viewing_key,keyBasis:row.key_basis,viewingId:row.viewing_id,identity:row.identity_lid?{type:'letterboxd_lid',value:row.identity_lid}:null,aliases:parseJson(row.aliases_json,[]),watchedDate:row.watched_date,viewings:row.viewings,viewingsCertain:Number(row.viewings_certain)===1,ratingAtEntry:row.rating_at_entry,ratingsAtEntry:parseJson(row.ratings_at_entry_json,[]),rewatch:row.rewatch==='true'?true:row.rewatch==='false'?false:'unknown',firstObservedAt:row.first_observed_at,observedAt:row.observed_at,page:row.page,changes:parseJson(row.changes_json,[])};
 entry.filmId=row.film_id;
 if(row.rewatch_rows!=null){entry.rewatchRows=row.rewatch_rows;entry.rewatchUnknownRows=row.rewatch_unknown_rows;}
 return entry;
}
function fitArray(values,field){
 const out=Array.isArray(values)?[...values]:[];
 while(out.length>1&&JSON.stringify(out).length>4000)out.shift();
 if(JSON.stringify(out).length>4000)throw failed('ratings_domain_unavailable');
 return out;
}
function entryColumns(entry){
 if(!entry||typeof entry!=='object'||typeof entry.key!=='string'||!entry.key.length||entry.key.length>400)throw failed('ratings_domain_unavailable');
 if(!['viewing_id','identity_date'].includes(entry.keyBasis))throw failed('ratings_domain_unavailable');
 const viewingId=entry.viewingId==null||entry.viewingId===''?null:String(entry.viewingId);
 if(entry.keyBasis==='viewing_id'&&(!viewingId||!/^\d{1,20}$/.test(viewingId)))throw failed('ratings_domain_unavailable');
 const watched=entry.watchedDate==null||entry.watchedDate===''?null:String(entry.watchedDate);
 if(entry.keyBasis==='identity_date'&&(!watched||watched.length!==10))throw failed('ratings_domain_unavailable');
 const first=iso24(entry.firstObservedAt),observed=iso24(entry.observedAt);
 if(!first||!observed)throw failed('ratings_domain_unavailable');
 if(!Number.isInteger(entry.page)||entry.page<1)throw failed('ratings_domain_unavailable');
 const viewings=Number.isInteger(entry.viewings)&&entry.viewings>=1?entry.viewings:1;
 const rating=entry.ratingAtEntry==null?null:Number(entry.ratingAtEntry);
 const lid=entry.identity?.type==='letterboxd_lid'&&LID.test(String(entry.identity.value||''))?String(entry.identity.value):null;
 return {
  key_basis:entry.keyBasis,viewing_id:entry.keyBasis==='viewing_id'?viewingId:null,watched_date:watched,viewings,
  viewings_certain:entry.viewingsCertain===true?1:0,rating_at_entry:rating,
  ratings_at_entry_json:JSON.stringify(fitArray(entry.ratingsAtEntry??[rating],'ratings')),
  rewatch:entry.rewatch===true?'true':entry.rewatch===false?'false':'unknown',
  rewatch_rows:entry.keyBasis==='identity_date'?(Number.isInteger(entry.rewatchRows)?entry.rewatchRows:0):(Number.isInteger(entry.rewatchRows)?entry.rewatchRows:null),
  rewatch_unknown_rows:entry.keyBasis==='identity_date'?(Number.isInteger(entry.rewatchUnknownRows)?entry.rewatchUnknownRows:0):(Number.isInteger(entry.rewatchUnknownRows)?entry.rewatchUnknownRows:null),
  identity_lid:lid,aliases_json:JSON.stringify(fitArray(entry.aliases??[],'aliases')),
  changes_json:JSON.stringify(fitArray(entry.changes??[],'changes')),
  first_observed_at:first,observed_at:observed,page:entry.page
 };
}
function viewingParams(filmId,entry,rev,at){
 const c=entryColumns(entry);
 return [filmId,entry.key,c.key_basis,c.viewing_id,c.watched_date,c.viewings,c.viewings_certain,c.rating_at_entry,c.ratings_at_entry_json,c.rewatch,c.rewatch_rows,c.rewatch_unknown_rows,c.identity_lid,c.aliases_json,c.changes_json,c.first_observed_at,c.observed_at,c.page,rev,at];
}
function sameJson(left,right){return JSON.stringify(parseJson(left,[]))===JSON.stringify(parseJson(right,[]));}
function sameViewing(row,entry){
 const cols=entryColumns(entry);
 return viewingRowToEntry(row).key===entry.key
  &&row.key_basis===cols.key_basis&&(row.viewing_id??null)===(cols.viewing_id??null)&&(row.watched_date??null)===(cols.watched_date??null)
  &&Number(row.viewings)===cols.viewings&&Number(row.viewings_certain)===cols.viewings_certain
  &&(row.rating_at_entry??null)===(cols.rating_at_entry??null)&&sameJson(row.ratings_at_entry_json,cols.ratings_at_entry_json)
  &&row.rewatch===cols.rewatch&&(row.rewatch_rows??null)===(cols.rewatch_rows??null)&&(row.rewatch_unknown_rows??null)===(cols.rewatch_unknown_rows??null)
  &&(row.identity_lid??null)===(cols.identity_lid??null)&&sameJson(row.aliases_json,cols.aliases_json)&&sameJson(row.changes_json,cols.changes_json)
  &&iso24(row.first_observed_at)===cols.first_observed_at&&iso24(row.observed_at)===cols.observed_at&&Number(row.page)===cols.page;
}

async function pageViewings(db){
 const rows=[];
 let film='',key='';
 for(;;){
  const page=await many(db,'SELECT '+VIEWING_COLUMNS+' FROM personal_viewing WHERE film_id>? OR (film_id=? AND viewing_key>?) ORDER BY film_id,viewing_key LIMIT ?',[film,film,key,PAGE]);
  rows.push(...page);
  if(page.length<PAGE)break;
  film=page[page.length-1].film_id;key=page[page.length-1].viewing_key;
 }
 return rows;
}

async function readHistory(db){
 const rows=await pageViewings(db);
 const entries={};
 const seen=new Set();
 for(const row of rows){
  if(seen.has(row.viewing_key))throw failed('ratings_domain_unavailable');
  seen.add(row.viewing_key);
  entries[row.viewing_key]=viewingRowToEntry(row);
 }
 const value={schemaVersion:1,entries};
 return {value,etag:await digest(JSON.stringify(value)),rows};
}

async function claimFilm(db,lid){
 if(!lid||!LID.test(lid))return null;
 const rows=await many(db,"SELECT film_id AS filmId,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[lid]);
 const own=rows.filter(row=>Number(row.trusted)===1&&Number(row.conflicting)===0);
 if(rows.some(row=>!(Number(row.trusted)===1&&Number(row.conflicting)===0&&row.filmId===own[0]?.filmId)))return null;
 if(own.length!==1||!FILM_ID.test(own[0].filmId))return null;
 return own[0].filmId;
}

async function writeHistory(db,previousEtag,value,guards){
 const current=await readHistory(db);
 if((current.etag??null)!==(previousEtag??null))return {saved:null,refused:true};
 if(value==null)return {saved:null,refused:true};
 if(!value||typeof value!=='object'||Array.isArray(value)||!value.entries||typeof value.entries!=='object'||Array.isArray(value.entries))throw failed('ratings_domain_unavailable');
 const now=new Date().toISOString();
 const before=new Map(current.rows.map(row=>[row.viewing_key,row]));
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 const wanted=new Map(),days=new Map();
 for(const [key,raw] of Object.entries(value.entries)){
  if(!raw||typeof raw!=='object')throw failed('ratings_domain_unavailable');
  const entry={...raw,key:typeof raw.key==='string'&&raw.key?raw.key:key};
  if(entry.key!==key)throw failed('ratings_domain_unavailable');
  const prior=before.get(key);
  // ADR 0275 decision 4: a feed viewing names its Film by `filmId`, with or without a lid.
  let filmId=prior?prior.film_id:FILM_ID.test(String(entry.filmId??''))?entry.filmId:await claimFilm(db,entry.identity?.value??null);
  if(!filmId)continue;
  wanted.set(key,{filmId,entry,prior});
 }
 for(const [key,row] of before){
  if(!wanted.has(key)){
   statements.push(['DELETE FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?',[row.film_id,key,Number(row.rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 for(const {filmId,entry,prior} of wanted.values()){
  if(!prior){
   statements.push(['INSERT INTO personal_viewing ('+VIEWING_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',viewingParams(filmId,entry,1,now)]);
   if(entry.keyBasis==='viewing_id'&&entry.watchedDate)days.set(filmId+'\u0000'+entry.watchedDate,[filmId,entry.watchedDate]);
   continue;
  }
  if(prior.film_id!==filmId)throw failed('ratings_domain_unavailable');
  if(sameViewing(prior,entry))continue;
  const cols=entryColumns(entry);
  statements.push(['UPDATE personal_viewing SET key_basis=?,viewing_id=?,watched_date=?,viewings=?,viewings_certain=?,rating_at_entry=?,ratings_at_entry_json=?,rewatch=?,rewatch_rows=?,rewatch_unknown_rows=?,identity_lid=?,aliases_json=?,changes_json=?,first_observed_at=?,observed_at=?,page=?,rev=rev+1,updated_at=? WHERE film_id=? AND viewing_key=? AND rev=?',
   [cols.key_basis,cols.viewing_id,cols.watched_date,cols.viewings,cols.viewings_certain,cols.rating_at_entry,cols.ratings_at_entry_json,cols.rewatch,cols.rewatch_rows,cols.rewatch_unknown_rows,cols.identity_lid,cols.aliases_json,cols.changes_json,cols.first_observed_at,cols.observed_at,cols.page,now,filmId,entry.key,Number(prior.rev)]]);
  statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
 }
 if(statements.length>STATEMENT_CAP)throw failed('ratings_domain_unavailable');
 statements.push(...guards);
 // AIR-1079: a new feed viewing was merged against the day entries read above (ADR 0292 section 5: it takes one over). The archive import may add one before this batch
 // commits; the count of the day then differs and the batch is refused, so the read is merged again. Checked before any write of this batch.
 const unchanged=[...days.values()].map(([filmId,date])=>['UPDATE ratings_domain_cas SET ok=CASE WHEN COALESCE((SELECT SUM(viewings) FROM personal_viewing WHERE film_id=? AND watched_date=? AND key_basis=\'identity_date\'),0)=? THEN 1 ELSE 0 END WHERE id=1',
  [filmId,date,current.rows.filter(row=>row.film_id===filmId&&row.watched_date===date&&row.key_basis==='identity_date').reduce((sum,row)=>sum+Number(row.viewings),0)]]);
 statements.splice(1,0,...unchanged);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readHistory(db);
 return {saved:stored.etag?{etag:stored.etag}:null};
}

function cursorRowToState(row){
 if(!row)return null;
 return {schemaVersion:2,coverage:{newestWatchedDate:row.newest_watched_date,oldestWatchedDate:row.oldest_watched_date,reachedEnd:Number(row.reached_end)===1,...(Number(row.window_recent)===1?{window:'recent'}:{})},resumePage:row.resume_page,lastAttemptAt:row.last_attempt_at,lastSuccessAt:row.last_success_at,lastFailureAt:row.last_failure_at,lastOutcome:row.last_outcome,stopReason:row.stop_reason,counts:row.counts_json?parseJson(row.counts_json):null,writer:row.writer_run_id||row.writer_step?{runId:row.writer_run_id,step:row.writer_step}:null};
}
async function readCursor(db){
 const row=await one(db,'SELECT '+CURSOR_COLUMNS+' FROM personal_diary_cursor WHERE id=1');
 const value=cursorRowToState(row);
 return {value,etag:value?await digest(JSON.stringify(value)):null,rev:row?Number(row.rev):0,stored:!!row};
}
function cursorColumns(state){
 if(!state||typeof state!=='object'||Array.isArray(state))throw failed('ratings_domain_unavailable');
 const coverage=state.coverage&&typeof state.coverage==='object'?state.coverage:{};
 const newest=coverage.newestWatchedDate==null||coverage.newestWatchedDate===''?null:String(coverage.newestWatchedDate);
 const oldest=coverage.oldestWatchedDate==null||coverage.oldestWatchedDate===''?null:String(coverage.oldestWatchedDate);
 if(newest&&newest.length!==10)throw failed('ratings_domain_unavailable');
 if(oldest&&oldest.length!==10)throw failed('ratings_domain_unavailable');
 const reached=coverage.reachedEnd===true?1:0;
 const resume=reached?null:(state.resumePage==null?null:state.resumePage);
 if(resume!=null&&(!Number.isInteger(resume)||resume<2))throw failed('ratings_domain_unavailable');
 const counts=state.counts==null?null:JSON.stringify(state.counts);
 if(counts&&(counts.length<2||counts.length>4000))throw failed('ratings_domain_unavailable');
 const runId=state.writer?.runId==null?null:String(state.writer.runId);
 const step=state.writer?.step==null?null:String(state.writer.step);
 if(runId&&(!runId.length||runId.length>100))throw failed('ratings_domain_unavailable');
 if(step&&(!step.length||step.length>100))throw failed('ratings_domain_unavailable');
 const outcome=state.lastOutcome==null||state.lastOutcome===''?null:String(state.lastOutcome);
 const stop=state.stopReason==null||state.stopReason===''?null:String(state.stopReason);
 if(outcome&&(!outcome.length||outcome.length>40))throw failed('ratings_domain_unavailable');
 if(stop&&(!stop.length||stop.length>200))throw failed('ratings_domain_unavailable');
 return [newest,oldest,reached,resume,coverage.window==='recent'?1:0,iso24(state.lastAttemptAt),iso24(state.lastSuccessAt),iso24(state.lastFailureAt),outcome,stop,counts,runId,step];
}
async function writeCursor(db,previousEtag,value,guards){
 const current=await readCursor(db);
 if((current.etag??null)!==(previousEtag??null))return {saved:null,refused:true};
 const now=new Date().toISOString();
 const cols=cursorColumns(value);
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 if(!current.stored){
  statements.push(['INSERT INTO personal_diary_cursor ('+CURSOR_COLUMNS+') VALUES (1,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[...cols,now]]);
 }else{
  statements.push(['UPDATE personal_diary_cursor SET rev=rev+1,newest_watched_date=?,oldest_watched_date=?,reached_end=?,resume_page=?,window_recent=?,last_attempt_at=?,last_success_at=?,last_failure_at=?,last_outcome=?,stop_reason=?,counts_json=?,writer_run_id=?,writer_step=?,updated_at=? WHERE id=1 AND rev=?',[...cols,now,current.rev]]);
  statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
 }
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readCursor(db);
 return {saved:stored.etag?{etag:stored.etag}:null};
}

function lookupDoc(row,refs){
 const entry={url:row.url,state:row.state,attempts:Number(row.attempts)||0,enqueuedAt:row.enqueued_at,nextAttemptAt:row.next_attempt_at,lastAttemptAt:row.last_attempt_at,lastResult:row.last_result,claim:row.claim_token?{token:row.claim_token,at:row.claim_at}:null};
 if(row.last_error)entry.lastError=row.last_error;
 if(row.rating!=null)entry.rating=Number(row.rating);
 if(row.checked_at)entry.checkedAt=row.checked_at;
 if(Number(row.legacy)===1)entry.legacy=true;
 if(row.legacy_link_json)entry.legacyLink=parseJson(row.legacy_link_json);
 if(row.film_id)entry.filmId=row.film_id;
 entry.refs=(refs||[]).map(ref=>({eventKey:ref.event_key,sourceRunId:ref.source_run_id,at:ref.at,resolved:Number(ref.resolved)===1,...(ref.checked_at?{checkedAt:ref.checked_at}:{}),...(ref.issue?{issue:ref.issue}:{})}));
 return entry;
}
async function pageLookups(db){
 const rows=[];
 let lid='';
 for(;;){
  const page=await many(db,'SELECT '+LOOKUP_COLUMNS+' FROM personal_removal_lookup WHERE lid>? ORDER BY lid LIMIT ?',[lid,PAGE]);
  rows.push(...page);
  if(page.length<PAGE)break;
  lid=page[page.length-1].lid;
 }
 return rows;
}
async function pageRefs(db){
 const rows=[];
 let lid='',event='';
 for(;;){
  const page=await many(db,'SELECT lid,event_key,source_run_id,at,resolved,checked_at,issue FROM personal_removal_ref WHERE lid>? OR (lid=? AND event_key>?) ORDER BY lid,event_key LIMIT ?',[lid,lid,event,PAGE]);
  rows.push(...page);
  if(page.length<PAGE)break;
  lid=page[page.length-1].lid;event=page[page.length-1].event_key;
 }
 return rows;
}
async function readQueue(db){
 const control=await one(db,'SELECT id,rev,dropped_refs,paused_until,paused_by,legacy_link_json,updated_at FROM personal_removal_control WHERE id=1');
 if(!control)throw failed('ratings_domain_unavailable');
 const lookups=await pageLookups(db);
 const refs=await pageRefs(db);
 const byLid=new Map();
 for(const ref of refs){
  if(!byLid.has(ref.lid))byLid.set(ref.lid,[]);
  byLid.get(ref.lid).push(ref);
 }
 const films={};
 for(const row of lookups)films[row.lid]=lookupDoc(row,byLid.get(row.lid)||[]);
 const value={schemaVersion:2,films,droppedRefs:Number(control.dropped_refs)||0};
 if(control.paused_until)value.pausedUntil=control.paused_until;
 if(control.paused_by)value.pausedBy=control.paused_by;
 if(control.legacy_link_json)value.legacyLink=parseJson(control.legacy_link_json);
 // An untouched control row is an empty queue with no etag yet. The rows have no version-1 form, so it reads as an
 // empty version 2 queue: an enqueue keeps its event reference instead of taking the retired version-1 path.
 const seed=Number(control.rev)===1&&Number(control.dropped_refs)===0&&!control.paused_until&&!control.paused_by&&!control.legacy_link_json&&!lookups.length;
 return {value,etag:seed?null:await digest(JSON.stringify(value)),control,lookups,refs};
}
function jsonCap(value){
 if(value==null)return null;
 const text=JSON.stringify(value);
 if(text.length<2||text.length>4000)throw failed('ratings_domain_unavailable');
 return text;
}
function lookupColumns(lid,raw,filmId){
 if(!LID.test(lid)||!raw||typeof raw!=='object')throw failed('ratings_domain_unavailable');
 const url=typeof raw.url==='string'&&raw.url.length&&raw.url.length<=300?raw.url:null;
 if(!url)throw failed('ratings_domain_unavailable');
 const state=LOOKUP_STATES.has(raw.state)?raw.state:null;
 if(!state)throw failed('ratings_domain_unavailable');
 const attempts=Number.isInteger(raw.attempts)&&raw.attempts>=0?raw.attempts:null;
 if(attempts==null)throw failed('ratings_domain_unavailable');
 const enqueued=iso24(raw.enqueuedAt);
 if(!enqueued)throw failed('ratings_domain_unavailable');
 const claim=raw.claim&&typeof raw.claim==='object'?raw.claim:null;
 const claimToken=claim?.token==null||claim.token===''?null:String(claim.token);
 const claimAt=claimToken?iso24(claim.at):null;
 if((claimToken==null)!==(claimAt==null))throw failed('ratings_domain_unavailable');
 if(claimToken&&(!claimToken.length||claimToken.length>100))throw failed('ratings_domain_unavailable');
 const rating=raw.rating==null?null:Number(raw.rating);
 return {
  lid,filmId,url,state,attempts,enqueued,
  next:raw.nextAttemptAt==null||raw.nextAttemptAt===''?null:iso24(raw.nextAttemptAt),
  last:raw.lastAttemptAt==null||raw.lastAttemptAt===''?null:iso24(raw.lastAttemptAt),
  lastResult:raw.lastResult==null||raw.lastResult===''?null:String(raw.lastResult).slice(0,40),
  lastError:raw.lastError==null||raw.lastError===''?null:String(raw.lastError).slice(0,120),
  rating,checked:raw.checkedAt==null||raw.checkedAt===''?null:iso24(raw.checkedAt),
  claimToken,claimAt,legacy:raw.legacy===true||(!Array.isArray(raw.refs)&&raw.legacy!==false)?1:0,
  legacyLink:raw.legacyLink==null?null:jsonCap(raw.legacyLink)
 };
}
function refColumns(raw){
 if(!raw||typeof raw!=='object'||typeof raw.eventKey!=='string'||!EVENT_KEY.test(raw.eventKey))throw failed('ratings_domain_unavailable');
 const source=raw.sourceRunId==null||raw.sourceRunId===''?null:String(raw.sourceRunId);
 if(source&&(!/^[A-Za-z0-9_-]{1,100}$/.test(source)))throw failed('ratings_domain_unavailable');
 const issue=raw.issue==null||raw.issue===''?null:raw.issue;
 if(issue&&!REF_ISSUES.has(issue))throw failed('ratings_domain_unavailable');
 return {eventKey:raw.eventKey,sourceRunId:source,at:raw.at==null||raw.at===''?null:iso24(raw.at),resolved:raw.resolved===true?1:0,checkedAt:raw.checkedAt==null||raw.checkedAt===''?null:iso24(raw.checkedAt),issue};
}
async function writeQueue(db,previousEtag,value,guards){
 const current=await readQueue(db);
 if((current.etag??null)!==(previousEtag??null))return {saved:null,refused:true};
 if(!value||typeof value!=='object'||Array.isArray(value)||!value.films||typeof value.films!=='object'||Array.isArray(value.films))throw failed('ratings_domain_unavailable');
 if(value.schemaVersion!==1&&value.schemaVersion!==2)throw failed('ratings_domain_unavailable');
 const now=new Date().toISOString();
 const dropped=Number.isInteger(value.droppedRefs)&&value.droppedRefs>=0?value.droppedRefs:0;
 const pausedUntil=value.pausedUntil==null||value.pausedUntil===''?null:iso24(value.pausedUntil);
 if(value.pausedUntil!=null&&value.pausedUntil!==''&&!pausedUntil)throw failed('ratings_domain_unavailable');
 const pausedBy=value.pausedBy==null||value.pausedBy===''?null:value.pausedBy;
 if(pausedBy&&!PAUSED_BY.has(pausedBy))throw failed('ratings_domain_unavailable');
 const legacyLink=value.legacyLink==null?null:jsonCap(value.legacyLink);
 const statements=[['UPDATE ratings_domain_cas SET ok=CASE WHEN '+STAGE_OPEN+' THEN 1 ELSE 0 END WHERE id=1',[]]];
 const before=new Map(current.lookups.map(row=>[row.lid,row]));
 const beforeRefs=new Map();
 for(const ref of current.refs){
  if(!beforeRefs.has(ref.lid))beforeRefs.set(ref.lid,new Map());
  beforeRefs.get(ref.lid).set(ref.event_key,ref);
 }
 for(const lid of before.keys()){
  if(!Object.hasOwn(value.films,lid)){
   statements.push(['DELETE FROM personal_removal_lookup WHERE lid=? AND rev=?',[lid,Number(before.get(lid).rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
 }
 for(const [lid,raw] of Object.entries(value.films)){
  const prior=before.get(lid);
  let filmId=prior?.film_id??null;
  if(!filmId)filmId=await claimFilm(db,lid);
  const cols=lookupColumns(lid,raw,filmId);
  if(!prior){
   statements.push(['INSERT INTO personal_removal_lookup ('+LOOKUP_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)',
    [cols.lid,cols.filmId,cols.url,cols.state,cols.attempts,cols.enqueued,cols.next,cols.last,cols.lastResult,cols.lastError,cols.rating,cols.checked,cols.claimToken,cols.claimAt,cols.legacy,cols.legacyLink,now]]);
  }else if((prior.film_id??null)!==(cols.filmId??null)||prior.url!==cols.url||prior.state!==cols.state||Number(prior.attempts)!==cols.attempts||prior.enqueued_at!==cols.enqueued||(prior.next_attempt_at??null)!==(cols.next??null)||(prior.last_attempt_at??null)!==(cols.last??null)||(prior.last_result??null)!==(cols.lastResult??null)||(prior.last_error??null)!==(cols.lastError??null)||(prior.rating==null?null:Number(prior.rating))!==(cols.rating??null)||(prior.checked_at??null)!==(cols.checked??null)||(prior.claim_token??null)!==(cols.claimToken??null)||(prior.claim_at??null)!==(cols.claimAt??null)||Number(prior.legacy)!==cols.legacy||(prior.legacy_link_json??null)!==(cols.legacyLink??null)){
   statements.push(['UPDATE personal_removal_lookup SET film_id=?,url=?,state=?,attempts=?,enqueued_at=?,next_attempt_at=?,last_attempt_at=?,last_result=?,last_error=?,rating=?,checked_at=?,claim_token=?,claim_at=?,legacy=?,legacy_link_json=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',
    [cols.filmId,cols.url,cols.state,cols.attempts,cols.enqueued,cols.next,cols.last,cols.lastResult,cols.lastError,cols.rating,cols.checked,cols.claimToken,cols.claimAt,cols.legacy,cols.legacyLink,now,lid,Number(prior.rev)]]);
   statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
  }
  const wanted=new Map();
  for(const rawRef of Array.isArray(raw.refs)?raw.refs:[]){
   const mapped=refColumns(rawRef);
   if(wanted.has(mapped.eventKey))throw failed('ratings_domain_unavailable');
   wanted.set(mapped.eventKey,mapped);
  }
  if(wanted.size>20)throw failed('ratings_domain_unavailable');
  const priorRefs=beforeRefs.get(lid)||new Map();
  for(const eventKey of priorRefs.keys()){
   if(!wanted.has(eventKey)){
    statements.push(['DELETE FROM personal_removal_ref WHERE lid=? AND event_key=?',[lid,eventKey]]);
    statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
   }
  }
  for(const mapped of wanted.values()){
   const existing=priorRefs.get(mapped.eventKey);
   if(!existing){
    statements.push(['INSERT INTO personal_removal_ref (lid,event_key,source_run_id,at,resolved,checked_at,issue) VALUES (?,?,?,?,?,?,?)',[lid,mapped.eventKey,mapped.sourceRunId,mapped.at,mapped.resolved,mapped.checkedAt,mapped.issue]]);
   }else if(existing.source_run_id!==mapped.sourceRunId||existing.at!==mapped.at||Number(existing.resolved)!==mapped.resolved||(existing.checked_at??null)!==mapped.checkedAt||(existing.issue??null)!==mapped.issue){
    statements.push(['UPDATE personal_removal_ref SET source_run_id=?,at=?,resolved=?,checked_at=?,issue=? WHERE lid=? AND event_key=?',[mapped.sourceRunId,mapped.at,mapped.resolved,mapped.checkedAt,mapped.issue,lid,mapped.eventKey]]);
    statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
   }
  }
 }
 const controlChanged=Number(current.control.dropped_refs)!==dropped||(current.control.paused_until??null)!==pausedUntil||(current.control.paused_by??null)!==pausedBy||(current.control.legacy_link_json??null)!==legacyLink;
 if(controlChanged){
  statements.push(['UPDATE personal_removal_control SET rev=rev+1,dropped_refs=?,paused_until=?,paused_by=?,legacy_link_json=?,updated_at=? WHERE id=1 AND rev=?',[dropped,pausedUntil,pausedBy,legacyLink,now,Number(current.control.rev)]]);
  statements.push(['UPDATE ratings_domain_cas SET ok=changes() WHERE id=1',[]]);
 }
 if(statements.length>STATEMENT_CAP)throw failed('ratings_domain_unavailable');
 statements.push(...guards);
 try{await fenced(db,statements);}
 catch(error){if(error.code==='ratings_domain_fence')return {saved:null,refused:true};throw error;}
 const stored=await readQueue(db);
 return {saved:stored.etag?{etag:stored.etag}:null};
}

async function readKey(db,key){
 if(key===HISTORY_KEY)return readHistory(db);
 if(key===STATE_KEY)return readCursor(db);
 if(key===QUEUE_KEY)return readQueue(db);
 throw failed('ratings_domain_unavailable');
}

export async function readOwned(env,key){
 if(!isStageBKey(key))return {handled:false};
 const marker=await stageBMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw failed('ratings_domain_unavailable');
 const stored=await readKey(database(env),key);
 return {handled:true,owned:true,value:stored.value,etag:stored.etag};
}

export async function observeOwned(env,key){
 const owned=await readOwned(env,key);
 if(!owned.handled)return {handled:false};
 return {handled:true,owned:true,value:owned.value,fence:{key,parts:owned.etag?1:0,etag:owned.etag}};
}

export async function putOwned(env,key,previousEtag,value,{extra=[],guards=[]}={}){
 if(!isStageBKey(key))return {handled:false};
 const marker=await stageBMarker(env);
 if(marker.authority==='legacy')return {handled:false};
 if(marker.authority!=='d1')throw failed('ratings_domain_unavailable');
 const db=database(env);
 const allGuards=[...(guards||[]),...(extra||[])];
 let result;
 if(key===HISTORY_KEY)result=await writeHistory(db,previousEtag,value,allGuards);
 else if(key===STATE_KEY)result=await writeCursor(db,previousEtag,value,allGuards);
 else result=await writeQueue(db,previousEtag,value,allGuards);
 return {handled:true,owned:true,...result};
}
