// AIR-651 / ADR 0216 decision 6a: read-only source adapters for the dormant multi-alias history reader.
// GET /api/enrichment/history calls these adapters only while the Film/Person marker is open. Before open the legacy route does not.
// A body reaches JavaScript only after the same read has proved its byte size and etag. R2 uses head, then get
// conditioned on that etag, and text() only when the returned size and etag still match. D1 selects a body only in a
// statement whose predicates still show the measured octet length, contiguous parts and a single etag. Octets are
// SQLite LENGTH(CAST(x AS BLOB)) and TextEncoder bytes, never JavaScript or SQLite character length. Entry counts are
// taken from that byte-bounded text with JSON.parse; a count over the cap withholds the value. The text is already
// materialized by then. A document JSON.parse rejects, or a row that is not the stored shape, is unreadable.
// Recheck reads those facts again. It never replies with the token the first read remembered.
// Prediction and profile bodies use the prediction domain's check: SHA-256 of the canonical parsed JSON, not the raw text.
import {sha256Hex} from './sha256-sync.js';
import {countedDatabase} from './film-aggregate.js';
import {readRatingsAuthority} from './ratings-d1.js';
import {readPredictionAuthority} from './prediction-d1.js';
import {HISTORY_SOURCE_LIMITS} from './film-history-aggregate.js';
import {stageBMarker,readOwned as readStageBOwned} from './personal-stage-b-route.js';

export const HISTORY_SOURCE_KEYS={
 legacyLog:'enrichment/diagnostics/rating-observations.json',
 profile:'enrichment/profile/current.json',
 diaryHistory:'letterboxd/diary/history.json',
 diaryState:'letterboxd/diary/state.json',
};
export const historyRequestByteCeiling=()=>Object.values(HISTORY_SOURCE_LIMITS).reduce((sum,limit)=>sum+limit.maxBytes,0);
const predictionsKey=id=>'enrichment/films/'+encodeURIComponent(String(id))+'/predictions.json';
const OCTETS='LENGTH(CAST(body AS BLOB))';
const absence=(kind,authority,generation)=>'absent:'+kind+':'+authority+'-g'+String(generation);
const budgetError=()=>{const error=new Error('budget_exceeded');error.code='budget_exceeded';return error;};
const isBudget=error=>error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded';
async function paid(run){try{return await run();}catch(error){if(isBudget(error))throw budgetError();throw error;}}
const domainError=(code)=>{const error=new Error(code);error.code=code;return error;};
const utf8=text=>new TextEncoder().encode(text).length;
const integer=value=>Number.isInteger(value)&&value>=0;
const etagOf=value=>typeof value==='string'&&value.length?value:null;
function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
 return value;
}
const canonicalHash=value=>sha256Hex(JSON.stringify(canonical(value)));

async function one(db,sql,params=[]){return db.prepare(sql).bind(...params).first();}
async function all(db,sql,params=[]){return (await db.prepare(sql).bind(...params).all()).results||[];}

const parsedJson=text=>{try{return JSON.parse(text);}catch{return undefined;}};
const objectValue=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

// An entry belongs to the request by an authorized lid, or by its own film id (ADR 0275: a viewing without a lid).
function projectDiary(text,lids,filmId,maxScanned){
 const value=parsedJson(text);
 if(!objectValue(value)||!objectValue(value.entries))return {invalid:true};
 const keys=Object.keys(value.entries);
 if(keys.length>maxScanned)return {over:true,scanned:keys.length};
 const entries=Object.create(null);
 for(const key of keys){
  const entry=value.entries[key];
  if(!objectValue(entry))return {invalid:true};
  const lid=typeof entry.identity?.value==='string'?entry.identity.value:null;
  if(lids.includes(lid)||filmId&&entry.filmId===filmId)Object.defineProperty(entries,key,{value:entry,enumerable:true,writable:true,configurable:true});
 }
 return {scanned:keys.length,value:{...value,entries}};
}
function projectLegacy(text,storageIds,maxScanned){
 const value=parsedJson(text);
 if(!Array.isArray(value))return {invalid:true};
 if(value.length>maxScanned)return {over:true,scanned:value.length};
 if(value.some(entry=>!objectValue(entry)))return {invalid:true};
 return {scanned:value.length,value:value.map((entry,ordinal)=>({...entry,ordinal})).filter(entry=>storageIds.includes(String(entry.filmId??'')))};
}
function countBundle(text,maxScanned){
 const value=parsedJson(text);
 if(!objectValue(value)||(!Object.hasOwn(value,'history')&&!Object.hasOwn(value,'current')))return {invalid:true};
 if(value.history!==undefined&&!Array.isArray(value.history))return {invalid:true};
 const scanned=(Array.isArray(value.history)?value.history.length:0)+(value.current!=null?1:0);
 if(scanned>maxScanned)return {over:true,scanned};
 return {scanned,value};
}

function binding(bucket){return bucket&&typeof bucket.head==='function'&&typeof bucket.get==='function';}
function unreadable(token='unreadable:r2:measure'){return {status:'unreadable',token,bytes:0,scanned:0,value:null};}

 async function openObject(bucket,key,limits,admit,kind){
 if(!binding(bucket))return unreadable('unreadable:r2:binding');
 const head=await bucket.head(key);
 if(!head)return {status:'missing',token:absence(kind,'r2',0),bytes:0,scanned:0,value:null};
 const size=head.size,etag=etagOf(head.etag);
 if(!integer(size)||!etag)return unreadable();
 if(size>limits.maxBytes||!admit(size))return {status:'over_cap',token:etag,bytes:size,scanned:0};
 return readAdmitted(bucket,key,{etag,size},limits,kind);
}
// The get is conditioned on the etag and size already admitted. A missing object or a different size is refused before text().
async function readAdmitted(bucket,key,admitted,limits,kind){
 if(!binding(bucket))return unreadable('unreadable:r2:binding');
 if(!integer(admitted.size)||!etagOf(admitted.etag))return unreadable();
 if(admitted.size>limits.maxBytes)return {status:'over_cap',token:admitted.etag,bytes:admitted.size,scanned:0};
 const object=await bucket.get(key,{onlyIf:{etagMatches:admitted.etag}});
 if(!object)return unreadable('unreadable:r2:moved');
 if(!integer(object.size)||object.size!==admitted.size||etagOf(object.etag)!==admitted.etag)return unreadable(etagOf(object.etag)||'unreadable:r2:measure');
 const text=await object.text();
 if(typeof text!=='string'||utf8(text)!==admitted.size)return unreadable(admitted.etag);
 return {status:'text',token:admitted.etag,bytes:admitted.size,text};
}

export function createFilmHistorySources(env,{predictionRead=null}={}){
 let acceptedBytes=0;
 const bodies=new Map();
 const rememberBody=(key,opened,hash)=>{if(opened.status==='text')bodies.set(key,{etag:opened.token,size:opened.bytes,text:opened.text,hash});};
 const ceiling=historyRequestByteCeiling();
 const admit=bytes=>{if(!integer(bytes)||acceptedBytes+bytes>ceiling)return false;acceptedBytes+=bytes;return true;};
 const dbOf=budget=>{if(!budget||typeof budget.take!=='function')throw budgetError();return countedDatabase(env.DB,budget);};
 let ratingsCache=null,predictionCache=null,ratingsMeta=null,stageBCache=null;
 const diaryMarker=async db=>{
  if(stageBCache)return stageBCache;
  stageBCache=await stageBMarker({DB:db||env?.DB});
  return stageBCache;
 };
 const ratingsAuthority=async(budget,reuse)=>{
  if(reuse&&ratingsCache)return ratingsCache;
  if(!env?.DB)return {db:null,authority:await readRatingsAuthority(null,env)};
  const db=dbOf(budget);const out={db,authority:await readRatingsAuthority(db,env)};
  if(reuse)ratingsCache=out;
  return out;
 };
 const predictionAuthority=async(budget,reuse)=>{
  if(reuse&&predictionCache)return predictionCache;
  if(!env?.DB)return {db:null,authority:await readPredictionAuthority(null,env)};
  const db=dbOf(budget);const out={db,authority:await readPredictionAuthority(db,env)};
  if(reuse)predictionCache=out;
  return out;
 };

 // ---- route film_id (ADR 0245 P17a): the relational predictions of ONE canonical Film, read through the injected facade. Dormant: without `predictionRead` the route is legacy.
 // Two keyed reads: the pointer with its version outcome, then ONE joined read of the lineage window (version columns and the typed reason; `detail_json` only up to a byte bound, the
 // payload body never). Nothing here reads R2 or the whole catalog. The token binds the route token, the pointer outcome and every window row, so the recheck (identity projection only) fences all of it.
 const DETAIL_MAX=2000;
 // Pre-admission, before the first read. Entries are bounded by the window (80 versions, mirrors the repository window, asserted by a test): the pointer, the window, the bounded probe (window + 1) and
 // the generation rows (one per version plus the two named). Bytes cannot be bounded by a constant (migration 0064 bounds ids in CHARACTERS, up to 4 octets each), so the rows are bounded in their own statements
 // by the allowance that is left (every read below is passed it); here only the one row that cannot be cut is reserved: the pointer row (schema-proven below POINTER_OCTETS_MAX, asserted by a test with the widest
 // legal row) plus the probe entries (64 octets each). An allowance that cannot even hold those is refused with nothing read.
 const WINDOW_ROWS=80;
 const POINTER_OCTETS_MAX=8192;
 const WORST_SCANNED=1+WINDOW_ROWS+(WINDOW_ROWS+1)+(WINDOW_ROWS+2);
 const MIN_ALLOWANCE=POINTER_OCTETS_MAX+(WINDOW_ROWS+1)*64+1;
 const facadeOf=budget=>predictionRead(dbOf(budget));
 const lineageToken=row=>[row.version_id,row.replaced_at,row.reason,Number(row.detail_bytes)||0,row.payload_sha256,row.bound_fingerprint_generation_id??null];
 const detailOf=row=>{
  if(!row.detail_bytes)return {};
  if(typeof row.detail_json!=='string')return {lineageDetailOmitted:true,lineageDetailBytes:Number(row.detail_bytes)};
  const parsed=parsedJson(row.detail_json);
  return parsed===undefined?{lineageDetailOmitted:true,lineageDetailBytes:Number(row.detail_bytes)}:{lineageDetail:parsed};
 };
 // The facts of one generation occurrence, or a typed unknown: provenance is never invented for an occurrence the read could not see.
 const generationOf=(map,id)=>{
  if(typeof id!=='string'||!id)return {state:'absent'};
  const g=map.get(id);
  if(!g)return {state:'unknown',reason:'generation_row_missing',id};
  const fields=typeof g.produced_fields_json==='string'?parsedJson(g.produced_fields_json):undefined;
  return {state:'present',id,fingerprintHash:g.fingerprint_hash,schemaVersion:g.schema_version,promptVersion:g.prompt_version,promptVersionSource:g.prompt_version_source,origin:g.origin,runId:g.run_id??null,
   produced:g.produced,...(Array.isArray(fields)?{producedFields:fields}:g.produced_fields_bytes?{producedFieldsOmitted:true}:{}),generatedAt:g.generated_at??null,invalidatedAt:g.invalidated_at??null};
 };
 async function filmBundle(budget,filmId,limits,{tokensOnly=false}={}){
  const facade=facadeOf(budget);
  if(WORST_SCANNED>limits.maxScanned||MIN_ALLOWANCE>limits.maxBytes)return {status:'over_cap',token:'over:filmPredictions:'+filmId,bytes:0,scanned:0};
  // One route fence around the pointer, the bounded lineage facts and the named generation facts (3 reads, 2 route reads).
  const read=await facade.historyBundle(filmId,{tokensOnly,detailMaxBytes:DETAIL_MAX,maxBytes:limits.maxBytes,window:WINDOW_ROWS,
   generationIds:(outcome,rows)=>[...new Set([outcome.state==='present'?outcome.boundGenerationId:null,outcome.currentGenerationId,...rows.map(row=>row.bound_fingerprint_generation_id)].filter(id=>typeof id==='string'&&id))]});
  if(read.route!=='film_id')return unreadable('unreadable:prediction:'+(read.route===null?'route':'branch'));
  const now={token:read.token};
  const outcome=read.bundle?.outcome;
  const state=outcome?.state;
  if(state!=='absent'&&state!=='present'&&state!=='conflict')return unreadable('unreadable:prediction:'+String(outcome?.reason||state||'unknown'));
  // The allowance cut a read short: refused as over_cap with what was actually materialized, never a shorter history.
  if(read.bundle.over)return {status:'over_cap',token:'over:filmPredictions:'+filmId,bytes:read.bundle.bytes,scanned:read.bundle.scanned};
  if(!Array.isArray(read.bundle?.lineage?.rows))return unreadable('unreadable:prediction:lineage');
  if(!Array.isArray(read.bundle?.generations))return unreadable('unreadable:prediction:generation');
  const rows=read.bundle.lineage.rows,total=read.bundle.lineage.total??0;
  const genRows=read.bundle.generations;
  const token=sha256Hex(JSON.stringify({route:now.token,filmId,pointer:outcome,lineage:rows.map(lineageToken),total,
   generations:genRows.map(g=>[g.generation_event_id,g.fingerprint_hash,g.invalidated_at??null]).sort((a,b)=>a[0]<b[0]?-1:1)}));
  // Work and bytes are those of the projections actually materialized, the same measure for the first read, an absent result and the recheck: the pointer row, the window rows with the bounded probe
  // entries and the generation rows (octets of every text column, 8 per numeric column), as counted by the statements themselves.
  const scanned=read.bundle.scanned;
  const measured=read.bundle.bytes;
  // A pointer that is absent with no lineage evidence is a proven absence; with lineage rows the history is still recorded: a missing current never means an empty history.
  if(state==='absent'&&!rows.length&&!total)return {status:'missing',token,bytes:measured,scanned};
  if(scanned>limits.maxScanned||measured>limits.maxBytes)return {status:'over_cap',token,bytes:measured,scanned};
  if(tokensOnly)return {status:'recorded',token,bytes:measured,scanned};
  const map=new Map(genRows.map(g=>[g.generation_event_id,g]));
  const history=rows.map(row=>({versionId:row.version_id,predictedRating:row.predicted_rating,probability4Plus:row.probability_4plus,confidence:row.confidence,generatedAt:row.generated_at??null,
   tasteProfileVersion:row.profile_version??null,tasteProfileHash:row.profile_hash??null,predictionPromptVersion:row.prediction_prompt_version??null,runId:row.run_id??null,
   fingerprintHash:row.bound_fingerprint_hash??null,fingerprintSchemaVersion:row.bound_fingerprint_schema_version??null,boundGenerationId:row.bound_fingerprint_generation_id??null,
   boundGeneration:generationOf(map,row.bound_fingerprint_generation_id),
   contentSha256:row.payload_sha256??null,replacedAt:row.replaced_at??null,lineageReason:row.reason??null,...detailOf(row)}));
  const independent=state==='present'||state==='conflict'?generationOf(map,outcome.currentGenerationId):{state:'absent'};
  const bound=state==='present'?generationOf(map,outcome.boundGenerationId):null;
  const current=state==='present'?{versionId:outcome.versionId,predictedRating:outcome.predictedRating,probability4Plus:outcome.probability4Plus,confidence:outcome.confidence,generatedAt:outcome.generatedAt??null,
   tasteProfileVersion:outcome.profileVersion??null,tasteProfileHash:outcome.profileHash??null,predictionPromptVersion:outcome.predictionPromptVersion??null,runId:outcome.runId??null,
   fingerprintHash:outcome.boundFingerprintHash??null,fingerprintSchemaVersion:outcome.boundSchemaVersion??null,boundGenerationId:outcome.boundGenerationId??null,
   currentGenerationId:outcome.currentGenerationId??null,boundGeneration:bound,
   currentGeneration:{...independent,...(independent.state==='present'&&bound?.state==='present'?{sameOccurrenceAsBound:independent.id===bound.id,sameContentAsBound:independent.fingerprintHash===bound.fingerprintHash}:{})},
   contentSha256:outcome.payloadSha256??null}:null;
  const value={state,current,history,total,...(state==='conflict'?{conflict:outcome.reason??'conflict',currentGenerationId:outcome.currentGenerationId??null,currentGeneration:independent}:{})};
  return {status:'recorded',token,bytes:measured,scanned,value};
 }

 async function ratingsFacts(db,key){
  if(!ratingsMeta){
   const rows=await all(db,`SELECT key, COUNT(*) AS parts, COALESCE(SUM(${OCTETS}),0) AS bytes, MIN(etag) AS etagMin, MAX(etag) AS etagMax, COUNT(DISTINCT etag) AS etags, MIN(part) AS minPart, MAX(part) AS maxPart, COALESCE(SUM(part),0) AS partSum FROM ratings_document WHERE key IN (?,?) GROUP BY key`,[HISTORY_SOURCE_KEYS.diaryHistory,HISTORY_SOURCE_KEYS.diaryState]);
   ratingsMeta=new Map(rows.map(row=>{
    const parts=Number(row.parts)||0;
    return [row.key,{parts,bytes:Number(row.bytes)||0,etagMin:row.etagMin??null,etagMax:row.etagMax??null,etags:Number(row.etags)||0,contiguous:parts>0&&Number(row.minPart)===0&&Number(row.maxPart)===parts-1&&Number(row.partSum)===parts*(parts-1)/2}];
   }));
  }
  return ratingsMeta.get(key)||{parts:0,bytes:0,etagMin:null,etagMax:null,etags:0,contiguous:false};
 }
 async function diaryOwnedDocument(kind,key,budget,limits,project){
  const {db,authority}=await ratingsAuthority(budget,true);
  if(authority.tables&&!authority.ready)throw domainError('ratings_domain_not_authoritative');
  const marker=await diaryMarker(db);
  if(marker.authority==='legacy')return ratingsDocument(kind,key,budget,limits,project);
  if(marker.authority!=='d1')throw domainError('ratings_domain_unavailable');
  const owned=await readStageBOwned({DB:db||env?.DB},key);
  const generation=authority.generation;
  if(owned.value==null)return {status:'missing',token:absence(kind,'ratings',generation),bytes:0,scanned:0,value:null};
  const text=JSON.stringify(owned.value);
  const bytes=utf8(text);
  const token='d1:'+(owned.etag||'none')+':'+generation+':1:'+bytes;
  if(bytes>limits.maxBytes||!admit(bytes))return {status:'over_cap',token,bytes,scanned:0};
  const projected=project(text,limits.maxScanned);
  if(projected.invalid)return unreadable(token);
  if(projected.over||projected.scanned>limits.maxScanned)return {status:'over_cap',token,bytes,scanned:projected.scanned};
  return {status:'recorded',token,bytes,scanned:projected.scanned,value:projected.value};
 }
 async function ratingsDocument(kind,key,budget,limits,project){
  const {db,authority}=await ratingsAuthority(budget,true);
  if(authority.tables&&!authority.ready)throw domainError('ratings_domain_not_authoritative');
  if(!authority.ready)return readText(kind,key,limits,project);
  const meta=await ratingsFacts(db,key);
  const generation=authority.generation;
  if(!meta.parts)return {status:'missing',token:absence(kind,'ratings',generation),bytes:0,scanned:0,value:null};
  if(!integer(meta.bytes)||!etagOf(meta.etagMin)||meta.etags!==1||meta.etagMin!==meta.etagMax||!meta.contiguous)return unreadable('unreadable:ratings:measure');
  const token='d1:'+meta.etagMin+':'+generation+':'+meta.parts+':'+meta.bytes;
  if(meta.bytes>limits.maxBytes||!admit(meta.bytes))return {status:'over_cap',token,bytes:meta.bytes,scanned:0};
  const rows=await all(db,`SELECT part, body, etag FROM ratings_document WHERE key=? AND (SELECT COUNT(*) FROM ratings_document WHERE key=?)=? AND (SELECT COUNT(DISTINCT etag) FROM ratings_document WHERE key=?)=1 AND (SELECT MIN(etag) FROM ratings_document WHERE key=?)=? AND (SELECT COALESCE(SUM(${OCTETS}),0) FROM ratings_document WHERE key=?)<=? ORDER BY part`,[key,key,meta.parts,key,key,meta.etagMin,key,meta.bytes]);
  if(!rows.length)return unreadable('unreadable:ratings:moved');
  if(rows.length!==meta.parts||rows.some((row,index)=>Number(row.part)!==index||row.etag!==meta.etagMin))return unreadable('unreadable:ratings:measure');
  const text=rows.map(row=>row.body).join('');
  if(utf8(text)!==meta.bytes)return unreadable(token);
  const projected=project(text,limits.maxScanned);
  if(projected.invalid)return unreadable(token);
  if(projected.over||projected.scanned>limits.maxScanned)return {status:'over_cap',token,bytes:meta.bytes,scanned:projected.scanned};
  return {status:'recorded',token,bytes:meta.bytes,scanned:projected.scanned,value:projected.value};
 }
 async function readText(kind,key,limits,project){
  const opened=await openObject(env.BUCKET,key,limits,admit,kind);
  if(opened.status!=='text')return opened.status==='missing'?{...opened,token:absence(kind,'r2',0)}:opened;
  const projected=project(opened.text,limits.maxScanned);
  if(projected.invalid)return unreadable(opened.token);
  if(projected.over||projected.scanned>limits.maxScanned)return {status:'over_cap',token:opened.token,bytes:opened.bytes,scanned:projected.scanned};
  return {status:'recorded',token:opened.token,bytes:opened.bytes,scanned:projected.scanned,value:projected.value};
 }

 async function predictionMeasure(db,storageId,limits){
  const snap=await one(db,'SELECT (SELECT COUNT(*) FROM prediction_pointer WHERE film_id=?)+(SELECT COUNT(*) FROM prediction_lineage WHERE film_id=?) AS n, (SELECT COALESCE(SUM(LENGTH(CAST(display_json AS BLOB))),0) FROM prediction_pointer WHERE film_id=?)+(SELECT COALESCE(SUM(LENGTH(CAST(display_json AS BLOB))),0) FROM prediction_lineage WHERE film_id=?) AS bytes',[storageId,storageId,storageId,storageId]);
  const scanned=Number(snap?.n)||0,displayBytes=Number(snap?.bytes)||0;
  if(!scanned)return {empty:true,scanned:0,displayBytes:0,rows:[]};
  if(!integer(displayBytes)||scanned>limits.maxScanned||displayBytes>limits.maxBytes)return {over:true,scanned,displayBytes};
  const rows=await all(db,'SELECT role, replaced_at AS replacedAt, r2_key AS r2Key, content_sha256 AS contentSha256, display_bytes AS displayBytes FROM (SELECT \'current\' AS role, NULL AS replaced_at, r2_key, content_sha256, LENGTH(CAST(display_json AS BLOB)) AS display_bytes FROM prediction_pointer WHERE film_id=? UNION ALL SELECT \'history\', replaced_at, r2_key, content_sha256, LENGTH(CAST(display_json AS BLOB)) FROM prediction_lineage WHERE film_id=?) ORDER BY role DESC, replaced_at LIMIT ?',[storageId,storageId,limits.maxScanned+1]);
  const listedBytes=rows.reduce((sum,row)=>sum+(Number(row.displayBytes)||0),0);
  if(rows.length!==scanned||listedBytes!==displayBytes)return {stale:true,scanned,displayBytes};
  return {rows,scanned,displayBytes};
 }
 async function displayText(db,sql,params,limits){
  const row=await one(db,sql,params);
  if(!row||typeof row.display!=='string')return null;
  if(utf8(row.display)!==params[1]||params[1]>limits.maxBytes)return null;
  return row.display;
 }
 async function predictionToken(db,authority,storageId,limits,withText){
  const measured=await predictionMeasure(db,storageId,limits);
  if(measured.empty)return {status:'missing',token:absence('predictions','prediction',authority.generation),bytes:0,scanned:0,value:null};
  if(measured.over)return {status:'over_cap',token:'over:prediction:'+authority.generation+':'+measured.displayBytes,bytes:measured.displayBytes,scanned:measured.scanned};
  if(measured.stale)return unreadable('unreadable:prediction:measure');
  const listed=measured.rows;
  let bodyBytes=0;const heads=[];
  for(const row of listed){
   if(!etagOf(row.r2Key)||!etagOf(row.contentSha256)||!integer(Number(row.displayBytes)))return unreadable('unreadable:prediction:measure');
   const head=await headOnly(row.r2Key,'predictions');
   if(head.status!=='recorded')return {...head,scanned:measured.scanned,value:null};
   bodyBytes+=head.size;
   if(withText&&measured.displayBytes+bodyBytes>limits.maxBytes)return {status:'over_cap',token:head.token,bytes:measured.displayBytes+bodyBytes,scanned:measured.scanned};
   heads.push({...row,etag:head.token,bytes:head.size});
  }
  if(withText&&!admit(measured.displayBytes+bodyBytes))return {status:'over_cap',token:'over:prediction:'+authority.generation,bytes:measured.displayBytes+bodyBytes,scanned:measured.scanned};
  const parts=[];const texts=[];
  const displays=await all(db,'SELECT role, replacedAt, r2Key, contentSha256, display FROM (SELECT \'current\' AS role, NULL AS replacedAt, r2_key AS r2Key, content_sha256 AS contentSha256, display_json AS display FROM prediction_pointer WHERE film_id=? UNION ALL SELECT \'history\', replaced_at, r2_key, content_sha256, display_json FROM prediction_lineage WHERE film_id=?) AS src WHERE (SELECT COUNT(*) FROM prediction_pointer WHERE film_id=?)+(SELECT COUNT(*) FROM prediction_lineage WHERE film_id=?)=? AND (SELECT COALESCE(SUM(LENGTH(CAST(display_json AS BLOB))),0) FROM prediction_pointer WHERE film_id=?)+(SELECT COALESCE(SUM(LENGTH(CAST(display_json AS BLOB))),0) FROM prediction_lineage WHERE film_id=?)=?',[storageId,storageId,storageId,storageId,measured.scanned,storageId,storageId,measured.displayBytes]);
  if(displays.length!==measured.scanned)return unreadable('unreadable:prediction:display');
  let shown=0;
  for(const row of displays){
   if(typeof row.display!=='string')return unreadable('unreadable:prediction:display');
   shown+=utf8(row.display);
   const parsed=parsedJson(row.display);
   if(parsed===undefined)return unreadable('unreadable:prediction:display');
   const item=heads.find(head=>head.role===row.role&&(head.replacedAt??null)===(row.replacedAt??null)&&head.r2Key===row.r2Key&&head.contentSha256===row.contentSha256);
   if(!item)return unreadable('unreadable:prediction:display');
   parts.push([row.role,row.replacedAt??null,item.r2Key,item.contentSha256,canonicalHash(parsed)]);
   texts.push({role:row.role,replacedAt:row.replacedAt??null,display:parsed});
  }
  if(shown!==measured.displayBytes)return unreadable('unreadable:prediction:display');
  const token=sha256Hex(JSON.stringify({generation:authority.generation,parts,objects:heads.map(item=>[item.r2Key,item.etag,item.bytes])}));
  if(!withText)return {status:'recorded',token,bytes:measured.displayBytes,scanned:measured.scanned};
  let current=null;const history=[];
  for(const item of heads){
   const opened=await readAdmitted(env.BUCKET,item.r2Key,{etag:item.etag,size:item.bytes},limits,'predictions');
   if(opened.status!=='text')return opened.status==='over_cap'?opened:unreadable('unreadable:r2:moved');
   let parsed;try{parsed=JSON.parse(opened.text);}catch{return unreadable(opened.token);}
   const hash=canonicalHash(parsed);
   if(hash!==item.contentSha256)throw domainError('prediction_domain_body_mismatch');
   rememberBody(item.r2Key,opened,hash);
   const display=texts.find(text=>(text.replacedAt??null)===(item.replacedAt??null))?.display;
   const record={...parsed,...display,r2Key:item.r2Key,contentSha256:item.contentSha256,...(item.replacedAt?{replacedAt:item.replacedAt}:{})};
   if(item.replacedAt)history.push(record);else current=record;
  }
  return {status:'recorded',token,bytes:measured.displayBytes+bodyBytes,scanned:measured.scanned,value:{current,history}};
 }

 async function headOnly(key,kind){
  if(!binding(env.BUCKET))return unreadable('unreadable:r2:binding');
  const head=await env.BUCKET.head(key);
  if(!head)return {status:'missing',token:absence(kind,'r2',0),bytes:0,scanned:0};
  if(!integer(head.size)||!etagOf(head.etag))return unreadable();
  return {status:'recorded',token:head.etag,bytes:0,size:head.size,scanned:0};
 }
 async function sameObject(kind,key,item){
  const head=await headOnly(key,kind);
  if(head.status!=='recorded')return head;
  if(head.token===item.token)return {status:item.status,token:head.token,bytes:0,scanned:1};
  return {status:'unreadable',token:head.token,bytes:0,scanned:1};
 }

 return {
  // True only when a prediction read factory was injected: the aggregate then reads the route; the default source set takes the legacy path with no extra call.
  routed:typeof predictionRead==='function',
  async predictionRoute({budget}){
   if(typeof predictionRead!=='function')return {route:'legacy'};
   try{
    const route=await facadeOf(budget).route();
    return route.problem?{problem:route.problem}:{route:route.route,token:route.token};
   }catch(error){if(isBudget(error))throw budgetError();return {problem:'route_unreadable'};}
  },
  async predictionByFilm({filmId},{budget,limits}){return paid(async()=>{
   if(typeof predictionRead!=='function')return unreadable('unreadable:prediction:route');
   // The cumulative request ceiling is part of the allowance BEFORE the read: what is left of it bounds every statement, and a remainder that cannot hold the pointer row is refused with nothing read.
   const out=await filmBundle(budget,filmId,{maxBytes:Math.min(limits.maxBytes,Math.max(0,ceiling-acceptedBytes)),maxScanned:limits.maxScanned});
   // Whatever was materialized is charged to the request, an absent answer included.
   if(integer(out.bytes)&&out.bytes>0&&!admit(out.bytes))return {status:'over_cap',token:out.token,bytes:out.bytes,scanned:out.scanned};
   return out;
  });},
  async predictionBundle({storageId},{budget,limits}){return paid(async()=>{
   const {db,authority}=await predictionAuthority(budget,true);
   if(authority.mode!=='d1')return readText('predictions',predictionsKey(storageId),limits,(text,max)=>countBundle(text,max));
   return predictionToken(db,authority,storageId,limits,true);
  });},
  async legacyLog({storageIds},{limits}){return readText('legacyLog',HISTORY_SOURCE_KEYS.legacyLog,limits,(text,max)=>projectLegacy(text,storageIds,max));},
  async profile(_args,{budget,limits}){return paid(async()=>{
   const {db,authority}=await predictionAuthority(budget,true);
   if(authority.mode!=='d1')return readText('profile',HISTORY_SOURCE_KEYS.profile,limits,text=>{try{return {scanned:1,value:JSON.parse(text)};}catch{return {invalid:true};}});
   const row=await one(db,'SELECT version, profile_hash AS profileHash, r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(CAST(lineage_json AS BLOB)) AS lineageBytes FROM prediction_profile WHERE active=1');
   if(!row)return {status:'missing',token:absence('profile','prediction',authority.profileGeneration),bytes:0,scanned:0,value:null};
   const lineageBytes=Number(row.lineageBytes);
   if(!integer(lineageBytes)||!etagOf(row.r2Key)||!etagOf(row.contentSha256)||!integer(Number(row.version))||!etagOf(row.profileHash))return unreadable('unreadable:profile:measure');
   if(lineageBytes>limits.maxBytes)return {status:'over_cap',token:'over:profile:'+authority.profileGeneration,bytes:lineageBytes,scanned:1};
   const head=await headOnly(row.r2Key,'profile');
   if(head.status!=='recorded')return {...head,scanned:1,value:null};
   const bytes=lineageBytes+head.size;
   if(bytes>limits.maxBytes||!admit(bytes))return {status:'over_cap',token:head.token,bytes,scanned:1};
   const opened=await readAdmitted(env.BUCKET,row.r2Key,{etag:head.token,size:head.size},limits,'profile');
   if(opened.status!=='text'||opened.bytes!==head.size)return unreadable('unreadable:r2:moved');
   let parsed;try{parsed=JSON.parse(opened.text);}catch{return unreadable(opened.token);}
   if(canonicalHash(parsed)!==row.contentSha256)throw domainError('prediction_domain_body_mismatch');
   const token=sha256Hex(JSON.stringify({generation:authority.profileGeneration,version:row.version,profileHash:row.profileHash,contentSha256:row.contentSha256,etag:opened.token,bytes:opened.bytes}));
   return {status:'recorded',token,bytes,scanned:1,value:{...parsed,version:row.version,profileHash:row.profileHash}};
  });},
  async diaryHistory({lids,filmId=null},{budget,limits}){return paid(()=>diaryOwnedDocument('diaryHistory',HISTORY_SOURCE_KEYS.diaryHistory,budget,limits,(text,max)=>projectDiary(text,lids,filmId,max)));},
  async diaryState(_args,{budget,limits}){return paid(()=>diaryOwnedDocument('diaryState',HISTORY_SOURCE_KEYS.diaryState,budget,limits,text=>{try{return {scanned:1,value:JSON.parse(text)};}catch{return {invalid:true};}}));},
  async predictionVersion({record},{limits}){return paid(async()=>{
   const key=record?.r2Key;
   if(typeof key!=='string'||!key)return unreadable('unreadable:version:pointer');
   const cached=bodies.get(key);
   if(cached)return {status:cached.hash===record.contentSha256?'linked':'mismatch',token:cached.etag,bytes:0,scanned:1,r2Key:key,contentSha256:record.contentSha256??null};
   const opened=await openObject(env.BUCKET,key,limits,admit,'predictionVersion');
   if(opened.status!=='text')return {...opened,scanned:opened.status==='missing'?0:1,r2Key:key,contentSha256:record.contentSha256??null};
   let parsed;try{parsed=JSON.parse(opened.text);}catch{return {...unreadable(opened.token),scanned:1,r2Key:key,contentSha256:record.contentSha256??null};}
   const hash=canonicalHash(parsed);
   rememberBody(key,opened,hash);
   return {status:hash===record.contentSha256?'linked':'mismatch',token:opened.token,bytes:opened.bytes,scanned:1,r2Key:key,contentSha256:record.contentSha256??null};
  });},
  async recheck(list,{budget,limits}){return paid(async()=>{
   // One fresh prediction-authority read for this phase, then reused for every alias and the profile. The ratings marker is not read again here:
   // the ratings fence of the history (the relational rows, or readRatings before a Stage A flip) re-reads mode, cutover and generation after this phase and fails when that marker moved.
   predictionCache=null;ratingsMeta=null;stageBCache=null;
   // The old prediction authority is read only when a legacy prediction or profile item needs it: a film_id request never depends on it.
   if(env?.DB&&list.some(item=>item.source==='predictions'||item.source==='profile'))await predictionAuthority(budget,true);
   // In a list that also reads Predictions back (either route) an ordinary Personal read failure is that item's typed unreadable token, never a failure of the Predictions readback; a budget refusal always propagates.
   const personal=item=>item.source==='legacyLog'||item.source==='diaryHistory'||item.source==='diaryState';
   const contained=list.some(item=>item.source==='filmPredictions'||item.source==='predictions');
   const tokens=[];let bytes=0,scanned=0;
   for(const item of list){
    const remain={maxBytes:Math.max(0,limits.maxBytes-bytes),maxScanned:Math.max(0,limits.maxScanned-scanned)};
    if(remain.maxBytes<1&&bytes>0||remain.maxScanned<1)return {tokens,bytes,scanned};
    const readItem=async()=>{
     if(item.source==='predictionRoute'){
      if(typeof predictionRead!=='function')return unreadable('unreadable:prediction:route');
      const route=await facadeOf(budget).route();
      return route.problem?unreadable('unreadable:prediction:route'):{status:'recorded',token:route.route+':'+route.token,bytes:0,scanned:0};
     }
     if(item.source==='filmPredictions'){
      if(typeof predictionRead!=='function')return unreadable('unreadable:prediction:route');
      // identity projection of the window; its bytes and rows are charged to the recheck like any other readback
      const live=await filmBundle(budget,item.key,{maxBytes:remain.maxBytes,maxScanned:remain.maxScanned},{tokensOnly:true});
      return {status:live.status,token:live.token,bytes:live.bytes||0,scanned:live.scanned||0};
     }
     if(item.source==='predictions'){
      const {db,authority}=await predictionAuthority(budget,true);
      if(authority.mode!=='d1')return sameObject('predictions',predictionsKey(item.key),item);
      const live=await predictionToken(db,authority,item.key,{maxBytes:Math.min(HISTORY_SOURCE_LIMITS.predictions.maxBytes,remain.maxBytes),maxScanned:Math.min(HISTORY_SOURCE_LIMITS.predictions.maxScanned,remain.maxScanned)},false);
      return {status:live.status,token:live.token,bytes:live.bytes,scanned:live.scanned};
     }
     if(item.source==='profile'){
      const {db,authority}=await predictionAuthority(budget,true);
      if(authority.mode!=='d1')return sameObject('profile',HISTORY_SOURCE_KEYS.profile,item);
      const row=await one(db,'SELECT version, profile_hash AS profileHash, content_sha256 AS contentSha256, r2_key AS r2Key FROM prediction_profile WHERE active=1');
      if(!row)return {status:'missing',token:absence('profile','prediction',authority.profileGeneration),bytes:0,scanned:0};
      const head=await headOnly(row.r2Key,'profile');
      if(head.status!=='recorded')return head;
      return {status:'recorded',token:sha256Hex(JSON.stringify({generation:authority.profileGeneration,version:row.version,profileHash:row.profileHash,contentSha256:row.contentSha256,etag:head.token,bytes:head.size})),bytes:0,scanned:1};
     }
     if(item.source==='diaryHistory'||item.source==='diaryState'){
      const key=HISTORY_SOURCE_KEYS[item.source];
      const {db,authority}=await ratingsAuthority(budget,true);
      if(authority.tables&&!authority.ready)throw domainError('ratings_domain_not_authoritative');
      if(!authority.ready)return sameObject(item.source,key,item);
      const marker=await diaryMarker(db);
      if(marker.authority==='unavailable')throw domainError('ratings_domain_unavailable');
      if(marker.authority==='d1'){
       const owned=await readStageBOwned({DB:db},key);
       if(owned.value==null)return {status:'missing',token:absence(item.source,'ratings',authority.generation),bytes:0,scanned:0};
       const bytes=utf8(JSON.stringify(owned.value));
       return {status:'recorded',token:'d1:'+(owned.etag||'none')+':'+authority.generation+':1:'+bytes,bytes:0,scanned:1};
      }
      const meta=await ratingsFacts(db,key);
      if(!meta.parts)return {status:'missing',token:absence(item.source,'ratings',authority.generation),bytes:0,scanned:0};
      if(meta.etags!==1||meta.etagMin!==meta.etagMax||!etagOf(meta.etagMin)||!meta.contiguous)return unreadable('unreadable:ratings:measure');
      return {status:'recorded',token:'d1:'+meta.etagMin+':'+authority.generation+':'+meta.parts+':'+meta.bytes,bytes:0,scanned:meta.parts};
     }
     if(item.source==='legacyLog')return sameObject('legacyLog',HISTORY_SOURCE_KEYS.legacyLog,item);
     if(item.source==='predictionVersion')return sameObject('predictionVersion',item.key,item);
     return unreadable('unreadable:recheck:source');
    };
    const again=await (contained&&personal(item)?readItem().catch(error=>{if(isBudget(error))throw error;return unreadable('unreadable:recheck:personal');}):readItem());
    bytes+=again.bytes||0;scanned+=again.scanned||0;
    tokens.push({source:item.source,key:item.key,status:again.status,token:again.token});
    if(bytes>limits.maxBytes||scanned>limits.maxScanned)return {tokens,bytes,scanned};
   }
   return {tokens,bytes,scanned};
  });},
 };
}
