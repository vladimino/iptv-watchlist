// AIR-651 / ADR 0216 decision 6a: read-only source adapters for the dormant multi-alias history reader.
// DORMANT. No route calls them, and GET /api/enrichment/history is unchanged.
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

function projectDiary(text,lids,maxScanned){
 const value=parsedJson(text);
 if(!objectValue(value)||!objectValue(value.entries))return {invalid:true};
 const keys=Object.keys(value.entries);
 if(keys.length>maxScanned)return {over:true,scanned:keys.length};
 const entries=Object.create(null);
 for(const key of keys){
  const entry=value.entries[key];
  if(!objectValue(entry))return {invalid:true};
  const lid=typeof entry.identity?.value==='string'?entry.identity.value:null;
  if(lids.includes(lid))Object.defineProperty(entries,key,{value:entry,enumerable:true,writable:true,configurable:true});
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
 const object=await bucket.get(key,{onlyIf:{etagMatches:etag}});
 if(!object)return unreadable('unreadable:r2:moved');
 if(!integer(object.size)||object.size!==size||etagOf(object.etag)!==etag)return unreadable(etagOf(object.etag)||'unreadable:r2:measure');
 if(object.size>limits.maxBytes)return {status:'over_cap',token:etag,bytes:object.size,scanned:0};
 const text=await object.text();
 if(typeof text!=='string'||utf8(text)!==size)return unreadable(etag);
 return {status:'text',token:etag,bytes:size,text};
}

export function createFilmHistorySources(env){
 let acceptedBytes=0;
 const ceiling=historyRequestByteCeiling();
 const admit=bytes=>{if(!integer(bytes)||acceptedBytes+bytes>ceiling)return false;acceptedBytes+=bytes;return true;};
 const dbOf=budget=>{if(!budget||typeof budget.take!=='function')throw budgetError();return countedDatabase(env.DB,budget);};
 let ratingsCache=null,predictionCache=null;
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

 async function ratingsFacts(db,key){
  const meta=await one(db,`SELECT COUNT(*) AS parts, COALESCE(SUM(${OCTETS}),0) AS bytes, MIN(etag) AS etagMin, MAX(etag) AS etagMax, COUNT(DISTINCT etag) AS etags, MIN(part) AS minPart, MAX(part) AS maxPart, COALESCE(SUM(part),0) AS partSum FROM ratings_document WHERE key=?`,[key]);
  const parts=Number(meta?.parts)||0;
  return {parts,bytes:Number(meta?.bytes)||0,etagMin:meta?.etagMin??null,etagMax:meta?.etagMax??null,etags:Number(meta?.etags)||0,contiguous:parts>0&&Number(meta?.minPart)===0&&Number(meta?.maxPart)===parts-1&&Number(meta?.partSum)===parts*(parts-1)/2};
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
  const current=await one(db,'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(display_json AS BLOB))),0) AS bytes FROM prediction_pointer WHERE film_id=?',[storageId]);
  const history=await one(db,'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(display_json AS BLOB))),0) AS bytes FROM prediction_lineage WHERE film_id=?',[storageId]);
  const scanned=(Number(current?.n)||0)+(Number(history?.n)||0),displayBytes=(Number(current?.bytes)||0)+(Number(history?.bytes)||0);
  if(!scanned)return {empty:true,scanned:0,displayBytes:0,current:null,lineage:[]};
  if(!integer(displayBytes)||scanned>limits.maxScanned||displayBytes>limits.maxBytes)return {over:true,scanned,displayBytes};
  const currentRow=Number(current?.n)?await one(db,'SELECT r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(CAST(display_json AS BLOB)) AS displayBytes FROM prediction_pointer WHERE film_id=?',[storageId]):null;
  const lineage=await all(db,'SELECT replaced_at AS replacedAt, r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(CAST(display_json AS BLOB)) AS displayBytes FROM prediction_lineage WHERE film_id=? ORDER BY replaced_at LIMIT ?',[storageId,limits.maxScanned+1]);
  if(lineage.length>limits.maxScanned)return {over:true,scanned:lineage.length,displayBytes};
  return {current:currentRow,lineage,scanned,displayBytes};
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
  const listed=[measured.current,...measured.lineage].filter(Boolean);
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
  for(const item of heads){
   const sql=item.replacedAt
    ?['SELECT display_json AS display FROM prediction_lineage WHERE film_id=? AND LENGTH(CAST(display_json AS BLOB))=? AND replaced_at=? AND r2_key=? AND content_sha256=?',[storageId,Number(item.displayBytes),item.replacedAt,item.r2Key,item.contentSha256]]
    :['SELECT display_json AS display FROM prediction_pointer WHERE film_id=? AND LENGTH(CAST(display_json AS BLOB))=? AND r2_key=? AND content_sha256=?',[storageId,Number(item.displayBytes),item.r2Key,item.contentSha256]];
   const display=await displayText(db,sql[0],sql[1],limits);
   const parsed=display==null?undefined:parsedJson(display);
   if(parsed===undefined)return unreadable('unreadable:prediction:display');
   parts.push([item.replacedAt?'history':'current',item.replacedAt??null,item.r2Key,item.contentSha256,canonicalHash(parsed)]);
   texts.push({replacedAt:item.replacedAt??null,display:parsed});
  }
  const token=sha256Hex(JSON.stringify({generation:authority.generation,parts,objects:heads.map(item=>[item.r2Key,item.etag,item.bytes])}));
  if(!withText)return {status:'recorded',token,bytes:measured.displayBytes,scanned:measured.scanned};
  let current=null;const history=[];
  for(const item of heads){
   const opened=await openObject(env.BUCKET,item.r2Key,limits,()=>true,'predictions');
   if(opened.status!=='text'||opened.token!==item.etag||opened.bytes!==item.bytes)return unreadable('unreadable:r2:moved');
   let parsed;try{parsed=JSON.parse(opened.text);}catch{return unreadable(opened.token);}
   if(canonicalHash(parsed)!==item.contentSha256)throw domainError('prediction_domain_body_mismatch');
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
   const opened=await openObject(env.BUCKET,row.r2Key,limits,()=>true,'profile');
   if(opened.status!=='text'||opened.bytes!==head.size)return unreadable('unreadable:r2:moved');
   let parsed;try{parsed=JSON.parse(opened.text);}catch{return unreadable(opened.token);}
   if(canonicalHash(parsed)!==row.contentSha256)throw domainError('prediction_domain_body_mismatch');
   const token=sha256Hex(JSON.stringify({generation:authority.profileGeneration,version:row.version,profileHash:row.profileHash,contentSha256:row.contentSha256,etag:opened.token,bytes:opened.bytes}));
   return {status:'recorded',token,bytes,scanned:1,value:{...parsed,version:row.version,profileHash:row.profileHash}};
  });},
  async diaryHistory({lids},{budget,limits}){return paid(()=>ratingsDocument('diaryHistory',HISTORY_SOURCE_KEYS.diaryHistory,budget,limits,(text,max)=>projectDiary(text,lids,max)));},
  async diaryState(_args,{budget,limits}){return paid(()=>ratingsDocument('diaryState',HISTORY_SOURCE_KEYS.diaryState,budget,limits,text=>{try{return {scanned:1,value:JSON.parse(text)};}catch{return {invalid:true};}}));},
  async predictionVersion({record},{limits}){return paid(async()=>{
   const key=record?.r2Key;
   if(typeof key!=='string'||!key)return unreadable('unreadable:version:pointer');
   const opened=await openObject(env.BUCKET,key,limits,admit,'predictionVersion');
   if(opened.status!=='text')return {...opened,scanned:opened.status==='missing'?0:1,r2Key:key,contentSha256:record.contentSha256??null};
   let parsed;try{parsed=JSON.parse(opened.text);}catch{return {...unreadable(opened.token),scanned:1,r2Key:key,contentSha256:record.contentSha256??null};}
   const hash=canonicalHash(parsed);
   return {status:hash===record.contentSha256?'linked':'mismatch',token:opened.token,bytes:opened.bytes,scanned:1,r2Key:key,contentSha256:record.contentSha256??null};
  });},
  async recheck(list,{budget,limits}){return paid(async()=>{
   ratingsCache=null;predictionCache=null;
   const tokens=[];let bytes=0,scanned=0;
   for(const item of list){
    const again=await (async()=>{
     if(item.source==='predictions'){
      const {db,authority}=await predictionAuthority(budget,true);
      if(authority.mode!=='d1')return sameObject('predictions',predictionsKey(item.key),item);
      const live=await predictionToken(db,authority,item.key,{maxBytes:Math.min(HISTORY_SOURCE_LIMITS.predictions.maxBytes,limits.maxBytes),maxScanned:Math.min(HISTORY_SOURCE_LIMITS.predictions.maxScanned,limits.maxScanned)},false);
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
      const meta=await ratingsFacts(db,key);
      if(!meta.parts)return {status:'missing',token:absence(item.source,'ratings',authority.generation),bytes:0,scanned:0};
      if(meta.etags!==1||meta.etagMin!==meta.etagMax||!etagOf(meta.etagMin)||!meta.contiguous)return unreadable('unreadable:ratings:measure');
      return {status:'recorded',token:'d1:'+meta.etagMin+':'+authority.generation+':'+meta.parts+':'+meta.bytes,bytes:0,scanned:meta.parts};
     }
     if(item.source==='legacyLog')return sameObject('legacyLog',HISTORY_SOURCE_KEYS.legacyLog,item);
     if(item.source==='predictionVersion')return sameObject('predictionVersion',item.key,item);
     return unreadable('unreadable:recheck:source');
    })();
    bytes+=again.bytes||0;scanned+=again.scanned||0;
    tokens.push({source:item.source,key:item.key,status:again.status,token:again.token});
    if(bytes>limits.maxBytes||scanned>limits.maxScanned)return {tokens,bytes,scanned};
   }
   return {tokens,bytes,scanned};
  });},
 };
}
