// AIR-651 / ADR 0216 decision 6a: read-only source adapters for the dormant multi-alias history reader.
// DORMANT. No route calls them, and GET /api/enrichment/history is unchanged.
// A body reaches JavaScript only after the same read has proved its byte size, etag and entry count. R2 uses head,
// then get conditioned on that etag, and text() only when the returned size and etag still match. D1 selects a body
// only in a statement whose predicates still show the measured octet length, part count and single etag. Octets are
// SQLite LENGTH(CAST(x AS BLOB)) and TextEncoder bytes, never JavaScript or SQLite character length.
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

function skip(text,i){while(i<text.length&&' \n\r\t'.includes(text[i]))i++;return i;}
function sliceEnd(text,i){
 i=skip(text,i);
 const c=text[i];
 if(c==='"'){i++;while(i<text.length){if(text[i]==='\\')i+=2;else if(text[i]==='"')return i+1;else i++;}return -1;}
 if(c==='{'||c==='['){
  const open=c,close=c==='{'?'}':']';let depth=1;i++;
  while(i<text.length&&depth){
   if(text[i]==='"'){i++;while(i<text.length){if(text[i]==='\\')i+=2;else if(text[i]==='"'){i++;break;}else i++;}}
   else if(text[i]===open){depth++;i++;}
   else if(text[i]===close){depth--;i++;}
   else i++;
  }
  return depth?-1:i;
 }
 const match=/^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
 return match?i+match[0].length:-1;
}
// Top-level object fields, or `over` once maxKeys+1 fields have been walked. The rest of the text is not visited.
function objectFields(text,maxKeys){
 let i=skip(text,0);
 if(text[i]!=='{')return null;
 i++;const fields=[];
 for(;;){
  i=skip(text,i);
  if(text[i]==='}')return fields;
  if(text[i]!=='"')return null;
  const keyEnd=sliceEnd(text,i);if(keyEnd<0)return null;
  let key;try{key=JSON.parse(text.slice(i,keyEnd));}catch{return null;}
  i=skip(text,keyEnd);if(text[i]!==':')return null;
  i=skip(text,i+1);const valueEnd=sliceEnd(text,i);if(valueEnd<0)return null;
  fields.push({key,raw:text.slice(i,valueEnd)});
  if(fields.length>maxKeys)return {over:true,scanned:fields.length};
  i=skip(text,valueEnd);
  if(text[i]===','){i++;continue;}
  if(text[i]==='}')return fields;
  return null;
 }
}
function arrayElements(text,max){
 let i=skip(text,0);
 if(text[i]!=='[')return null;
 i++;const elements=[];
 for(;;){
  i=skip(text,i);
  if(text[i]===']')return elements;
  const end=sliceEnd(text,i);if(end<0)return null;
  elements.push(text.slice(i,end));
  if(elements.length>max)return {over:true,scanned:elements.length};
  i=skip(text,end);
  if(text[i]===','){i++;continue;}
  if(text[i]===']')return elements;
  return null;
 }
}
function field(raw,name){const fields=objectFields(raw,64);if(!fields||fields.over)return undefined;return fields.find(item=>item.key===name)?.raw;}
function jsonString(raw){try{const value=JSON.parse(raw);return typeof value==='string'?value:null;}catch{return null;}}

function projectDiary(text,lids,maxScanned){
 const top=objectFields(text,32);if(!top||top.over)return {invalid:true};
 const entries=top.find(item=>item.key==='entries');if(!entries)return {invalid:true};
 const pairs=objectFields(entries.raw,maxScanned);if(!pairs)return {invalid:true};
 if(pairs.over)return {over:true,scanned:pairs.scanned};
 const kept={};
 for(const pair of pairs){
  const identity=field(pair.raw,'identity');
  const lid=identity?jsonString(field(identity,'value')??''):null;
  if(!lids.includes(lid))continue;
  try{kept[pair.key]=JSON.parse(pair.raw);}catch{return {invalid:true};}
 }
 const shell={};for(const item of top)if(item.key!=='entries'){try{shell[item.key]=JSON.parse(item.raw);}catch{return {invalid:true};}}
 return {scanned:pairs.length,value:{...shell,entries:kept}};
}
function projectLegacy(text,storageIds,maxScanned){
 const elements=arrayElements(text,maxScanned);if(!elements)return {invalid:true};
 if(elements.over)return {over:true,scanned:elements.scanned};
 const value=[];
 elements.forEach((raw,ordinal)=>{
  const id=jsonString(field(raw,'filmId')??'');
  if(!storageIds.includes(id))return;
  try{value.push({...JSON.parse(raw),ordinal});}catch{value.push(null);}
 });
 if(value.includes(null))return {invalid:true};
 return {scanned:elements.length,value};
}
function countBundle(text,maxScanned){
 const top=objectFields(text,32);if(!top||top.over)return {invalid:true};
 const history=top.find(item=>item.key==='history');
 const current=top.find(item=>item.key==='current');
 if(!history&&!current)return {invalid:true};
 let scanned=0;
 if(history){
  const elements=arrayElements(history.raw,maxScanned);if(!elements)return {invalid:true};
  if(elements.over)return {over:true,scanned:elements.scanned};
  scanned+=elements.length;
 }
 if(current&&current.raw.trim()!=='null')scanned+=1;
 if(scanned>maxScanned)return {over:true,scanned};
 try{return {scanned,value:JSON.parse(text)};}catch{return {invalid:true};}
}

function binding(bucket){return bucket&&typeof bucket.head==='function'&&typeof bucket.get==='function';}
function unreadable(token='unreadable:r2:measure'){return {status:'unreadable',token,bytes:0,scanned:0,value:null};}

async function openObject(bucket,key,limits,admit){
 if(!binding(bucket))return unreadable('unreadable:r2:binding');
 const head=await bucket.head(key);
 if(!head)return {status:'missing',token:absence('r2','r2',0),bytes:0,scanned:0,value:null};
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
  const meta=await one(db,`SELECT COUNT(*) AS parts, COALESCE(SUM(${OCTETS}),0) AS bytes, MIN(etag) AS etagMin, MAX(etag) AS etagMax, COUNT(DISTINCT etag) AS etags FROM ratings_document WHERE key=?`,[key]);
  return {parts:Number(meta?.parts)||0,bytes:Number(meta?.bytes)||0,etagMin:meta?.etagMin??null,etagMax:meta?.etagMax??null,etags:Number(meta?.etags)||0};
 }
 async function ratingsDocument(kind,key,budget,limits,project){
  const {db,authority}=await ratingsAuthority(budget,true);
  if(authority.tables&&!authority.ready)throw domainError('ratings_domain_not_authoritative');
  if(!authority.ready)return readText(kind,key,limits,project);
  const meta=await ratingsFacts(db,key);
  const generation=authority.generation;
  if(!meta.parts)return {status:'missing',token:absence(kind,'ratings',generation),bytes:0,scanned:0,value:null};
  if(!integer(meta.bytes)||!etagOf(meta.etagMin)||meta.etags!==1||meta.etagMin!==meta.etagMax)return unreadable('unreadable:ratings:measure');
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
  const opened=await openObject(env.BUCKET,key,limits,admit);
  if(opened.status!=='text')return opened.status==='missing'?{...opened,token:absence(kind,'r2',0)}:opened;
  const projected=project(opened.text,limits.maxScanned);
  if(projected.invalid)return unreadable(opened.token);
  if(projected.over||projected.scanned>limits.maxScanned)return {status:'over_cap',token:opened.token,bytes:opened.bytes,scanned:projected.scanned};
  return {status:'recorded',token:opened.token,bytes:opened.bytes,scanned:projected.scanned,value:projected.value};
 }

 async function predictionRows(db,storageId){
  const current=await one(db,'SELECT r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(CAST(display_json AS BLOB)) AS displayBytes FROM prediction_pointer WHERE film_id=?',[storageId]);
  const lineage=await all(db,'SELECT replaced_at AS replacedAt, r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(CAST(display_json AS BLOB)) AS displayBytes FROM prediction_lineage WHERE film_id=? ORDER BY replaced_at',[storageId]);
  const displayBytes=(current?Number(current.displayBytes)||0:0)+lineage.reduce((sum,row)=>sum+(Number(row.displayBytes)||0),0);
  return {current,lineage,displayBytes,scanned:(current?1:0)+lineage.length};
 }
 async function displayText(db,sql,params,limits){
  const row=await one(db,sql,params);
  if(!row||typeof row.display!=='string')return null;
  if(utf8(row.display)!==params[1]||params[1]>limits.maxBytes)return null;
  return row.display;
 }
 async function predictionToken(db,authority,storageId,limits,withText){
  const rows=await predictionRows(db,storageId);
  if(!rows.current&&!rows.lineage.length)return {status:'missing',token:absence('predictions','prediction',authority.generation),bytes:0,scanned:0,value:null,rows};
  if(!integer(rows.displayBytes)||rows.scanned>limits.maxScanned||rows.displayBytes>limits.maxBytes)return {status:'over_cap',token:'over:prediction:'+authority.generation+':'+rows.displayBytes,bytes:rows.displayBytes,scanned:rows.scanned,rows};
  const parts=[];const texts=[];
  const parseDisplay=text=>{try{return JSON.parse(text);}catch{return undefined;}};
  if(rows.current){
   if(!etagOf(rows.current.r2Key)||!etagOf(rows.current.contentSha256)||!integer(Number(rows.current.displayBytes)))return unreadable('unreadable:prediction:measure');
   const display=await displayText(db,'SELECT display_json AS display FROM prediction_pointer WHERE film_id=? AND LENGTH(CAST(display_json AS BLOB))=? AND r2_key=? AND content_sha256=?',[storageId,Number(rows.current.displayBytes),rows.current.r2Key,rows.current.contentSha256],limits);
   const parsed=display==null?undefined:parseDisplay(display);
   if(parsed===undefined)return unreadable('unreadable:prediction:display');
   parts.push(['current',rows.current.r2Key,rows.current.contentSha256,canonicalHash(parsed)]);
   texts.push({role:'current',display:parsed});
  }
  for(const row of rows.lineage){
   if(!etagOf(row.r2Key)||!etagOf(row.contentSha256)||!integer(Number(row.displayBytes)))return unreadable('unreadable:prediction:measure');
   const display=await displayText(db,'SELECT display_json AS display FROM prediction_lineage WHERE film_id=? AND LENGTH(CAST(display_json AS BLOB))=? AND replaced_at=? AND r2_key=? AND content_sha256=?',[storageId,Number(row.displayBytes),row.replacedAt,row.r2Key,row.contentSha256],limits);
   const parsed=display==null?undefined:parseDisplay(display);
   if(parsed===undefined)return unreadable('unreadable:prediction:display');
   parts.push(['history',row.replacedAt,row.r2Key,row.contentSha256,canonicalHash(parsed)]);
   texts.push({role:'history',replacedAt:row.replacedAt,display:parsed});
  }
  const heads=[];
  for(const row of [rows.current,...rows.lineage].filter(Boolean)){
   const head=await headOnly(row.r2Key);
   if(head.status!=='recorded')return {...head,scanned:rows.scanned,value:null};
   if(head.size>limits.maxBytes||(withText&&!admit(head.size)))return {status:'over_cap',token:head.token,bytes:head.size,scanned:rows.scanned};
   heads.push({...row,etag:head.token,bytes:head.size});
  }
  if(withText&&!admit(rows.displayBytes))return {status:'over_cap',token:'over:prediction:'+authority.generation,bytes:rows.displayBytes,scanned:rows.scanned};
  const token=sha256Hex(JSON.stringify({generation:authority.generation,parts,objects:heads.map(item=>[item.r2Key,item.etag,item.bytes])}));
  if(!withText)return {status:'recorded',token,bytes:0,scanned:rows.scanned,rows};
  let current=null;const history=[];
  for(const item of heads){
   const opened=await openObject(env.BUCKET,item.r2Key,limits,()=>true);
   if(opened.status!=='text'||opened.token!==item.etag||opened.bytes!==item.bytes)return unreadable('unreadable:r2:moved');
   let parsed;try{parsed=JSON.parse(opened.text);}catch{return unreadable(opened.token);}
   if(canonicalHash(parsed)!==item.contentSha256)throw domainError('prediction_domain_body_mismatch');
   const display=(item.replacedAt?texts.find(text=>text.replacedAt===item.replacedAt):texts.find(text=>text.role==='current'))?.display;
   const record={...parsed,...display,r2Key:item.r2Key,contentSha256:item.contentSha256,...(item.replacedAt?{replacedAt:item.replacedAt}:{})};
   if(item.replacedAt)history.push(record);else current=record;
  }
  return {status:'recorded',token,bytes:rows.displayBytes+heads.reduce((sum,item)=>sum+item.bytes,0),scanned:rows.scanned,value:{current,history}};
 }

 async function headOnly(key){
  if(!binding(env.BUCKET))return unreadable('unreadable:r2:binding');
  const head=await env.BUCKET.head(key);
  if(!head)return {status:'missing',token:absence('r2','r2',0),bytes:0};
  if(!integer(head.size)||!etagOf(head.etag))return unreadable();
  return {status:'recorded',token:head.etag,bytes:0,size:head.size};
 }
 async function headToken(key){
  if(!binding(env.BUCKET))return unreadable('unreadable:r2:binding');
  const head=await env.BUCKET.head(key);
  if(!head)return {status:'missing',token:absence('r2','r2',0),bytes:0};
  if(!integer(head.size)||!etagOf(head.etag))return unreadable();
  return {status:'recorded',token:head.etag,bytes:0,size:head.size};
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
   if(!integer(Number(row.lineageBytes))||!etagOf(row.r2Key)||!etagOf(row.contentSha256)||!integer(Number(row.version))||!etagOf(row.profileHash))return unreadable('unreadable:profile:measure');
   const opened=await openObject(env.BUCKET,row.r2Key,limits,admit);
   if(opened.status!=='text')return opened;
   const bytes=Number(row.lineageBytes)+opened.bytes;
   if(bytes>limits.maxBytes)return {status:'over_cap',token:opened.token,bytes,scanned:1};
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
   const opened=await openObject(env.BUCKET,key,limits,admit);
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
      if(authority.mode!=='d1')return headToken(predictionsKey(item.key));
      const live=await predictionToken(db,authority,item.key,HISTORY_SOURCE_LIMITS.predictions,false);
      return {status:live.status,token:live.token,bytes:0};
     }
     if(item.source==='profile'){
      const {db,authority}=await predictionAuthority(budget,true);
      if(authority.mode!=='d1')return headToken(HISTORY_SOURCE_KEYS.profile);
      const row=await one(db,'SELECT version, profile_hash AS profileHash, content_sha256 AS contentSha256, r2_key AS r2Key FROM prediction_profile WHERE active=1');
      if(!row)return {status:'missing',token:absence('profile','prediction',authority.profileGeneration),bytes:0};
      const head=await headToken(row.r2Key);
      if(head.status!=='recorded')return head;
      return {status:'recorded',token:sha256Hex(JSON.stringify({generation:authority.profileGeneration,version:row.version,profileHash:row.profileHash,contentSha256:row.contentSha256,etag:head.token,bytes:head.size})),bytes:0};
     }
     if(item.source==='diaryHistory'||item.source==='diaryState'){
      const key=HISTORY_SOURCE_KEYS[item.source];
      const {db,authority}=await ratingsAuthority(budget,true);
      if(authority.tables&&!authority.ready)throw domainError('ratings_domain_not_authoritative');
      if(!authority.ready)return headToken(key);
      const meta=await ratingsFacts(db,key);
      if(!meta.parts)return {status:'missing',token:absence(item.source,'ratings',authority.generation),bytes:0};
      if(meta.etags!==1||meta.etagMin!==meta.etagMax||!etagOf(meta.etagMin))return unreadable('unreadable:ratings:measure');
      return {status:'recorded',token:'d1:'+meta.etagMin+':'+authority.generation+':'+meta.parts+':'+meta.bytes,bytes:0};
     }
     if(item.source==='legacyLog')return headToken(HISTORY_SOURCE_KEYS.legacyLog);
     if(item.source==='predictionVersion')return headToken(item.key);
     return unreadable('unreadable:recheck:source');
    })();
    bytes+=again.bytes||0;scanned+=1;
    tokens.push({source:item.source,key:item.key,status:again.status,token:again.token});
    if(bytes>limits.maxBytes||scanned>limits.maxScanned)return {tokens,bytes,scanned};
   }
   return {tokens,bytes,scanned};
  });},
 };
}
