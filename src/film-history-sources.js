// AIR-651 / ADR 0216 decision 6a: the read-only source adapters the dormant multi-alias history reader calls.
// DORMANT. Nothing routes them and the legacy GET /api/enrichment/history is unchanged. They are the adapters AIR-650
// left unwired: each one stops before materializing a body past the limit the reader passes, charges the request's
// counted D1 budget, and names a real etag or an absence predicate. They add no product cap of their own; the limits
// are HISTORY_SOURCE_LIMITS, and the request stops when the bytes already accepted plus the next object would pass
// the sum of those caps (version bodies are per event, so the sum is not implied by one object staying under its own cap).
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
const absence=(kind,authority,generation)=>'absent:'+kind+':'+authority+'-g'+String(generation);
const budgetError=()=>{const error=new Error('budget_exceeded');error.code='budget_exceeded';return error;};
const isBudget=error=>error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded';
async function paid(run){try{return await run();}catch(error){if(isBudget(error))throw budgetError();throw error;}}
const domainError=(code)=>{const error=new Error(code);error.code=code;return error;};

async function one(db,sql,params){
 return db.prepare(sql).bind(...params).first();
}
async function all(db,sql,params){
 return (await db.prepare(sql).bind(...params).all()).results||[];
}

// A size the adapter can refuse before it asks for bytes. `head` is the proof that the body was never fetched;
// a binding with only `get` still must not call text()/json() once `size` is over the limit.
async function statObject(bucket,key){
 if(!bucket)return null;
 if(typeof bucket.head==='function'){
  const head=await bucket.head(key);
  if(!head)return null;
  return {size:Number(head.size)||0,etag:String(head.etag||''),async text(){const object=await bucket.get(key);return object?object.text():null;}};
 }
 const object=await bucket.get(key);
 if(!object)return null;
 return {size:Number(object.size)||0,etag:String(object.etag||''),async text(){return object.text();}};
}

export function createFilmHistorySources(env){
 const seen=new Map();
 let acceptedBytes=0;
 const ceiling=historyRequestByteCeiling();
 const dbOf=budget=>{
  if(!budget||typeof budget.take!=='function')throw budgetError();
  return countedDatabase(env.DB,budget);
 };
 const remember=(source,key,result)=>{seen.set(source+'\0'+key,{status:result.status,token:result.token});return result;};
 const admit=(bytes)=>{
  if(acceptedBytes+bytes>ceiling)return false;
  acceptedBytes+=bytes;
  return true;
 };

 async function ratingsAuthority(budget){
  const db=dbOf(budget);
  const authority=await readRatingsAuthority(db,env);
  return {db,authority};
 }
 async function predictionAuthority(budget){
  const db=dbOf(budget);
  const authority=await readPredictionAuthority(db,env);
  return {db,authority};
 }

 async function readR2Document(kind,key,limits,project){
  const stat=await statObject(env.BUCKET,key);
  if(!stat)return {status:'missing',token:absence(kind,'r2',0),bytes:0,scanned:0,value:null};
  if(stat.size>limits.maxBytes||!admit(stat.size))return {status:'over_cap',token:stat.etag||absence(kind,'r2',0),bytes:stat.size,scanned:0};
  let text;
  try{text=await stat.text();}catch{return {status:'unreadable',token:stat.etag||absence(kind,'r2',0),bytes:stat.size,scanned:0,value:null};}
  if(typeof text!=='string')return {status:'unreadable',token:stat.etag,bytes:stat.size,scanned:0,value:null};
  let value;
  try{value=JSON.parse(text);}catch{return {status:'unreadable',token:stat.etag,bytes:text.length,scanned:0,value:null};}
  const scanned=project.count(value);
  if(scanned>limits.maxScanned)return {status:'over_cap',token:stat.etag,bytes:text.length,scanned};
  return {status:'recorded',token:stat.etag||sha256Hex(text),bytes:text.length,scanned,value:project.value(value)};
 }

 async function ratingsDocument(kind,key,budget,limits,project){
  const {db,authority}=await ratingsAuthority(budget);
  if(authority.tables&&!authority.ready)throw domainError('ratings_domain_not_authoritative');
  if(!authority.ready)return readR2Document(kind,key,limits,project);
  // Length and etag only. The body column is selected later, and only when the length is inside the cap.
  const meta=await one(db,'SELECT COUNT(*) AS parts, COALESCE(SUM(LENGTH(body)),0) AS bytes, MIN(etag) AS etagMin, MAX(etag) AS etagMax FROM ratings_document WHERE key=?',[key]);
  const parts=Number(meta?.parts)||0,bytes=Number(meta?.bytes)||0,generation=authority.generation;
  if(!parts)return {status:'missing',token:absence(kind,'ratings',generation),bytes:0,scanned:0,value:null};
  const token='d1:'+String(meta.etagMin||'');
  if(meta.etagMin!==meta.etagMax)return {status:'unreadable',token,bytes,scanned:0,value:null};
  if(bytes>limits.maxBytes||!admit(bytes))return {status:'over_cap',token,bytes,scanned:0};
  const rows=await all(db,'SELECT part, body, etag FROM ratings_document WHERE key=? ORDER BY part',[key]);
  if(rows.length!==parts||rows.some((row,index)=>Number(row.part)!==index||row.etag!==meta.etagMin))return {status:'unreadable',token,bytes,scanned:0,value:null};
  const text=rows.map(row=>row.body).join('');
  if(text.length!==bytes)return {status:'unreadable',token,bytes,scanned:0,value:null};
  let value;
  try{value=JSON.parse(text);}catch{return {status:'unreadable',token,bytes,scanned:0,value:null};}
  const scanned=project.count(value);
  if(scanned>limits.maxScanned)return {status:'over_cap',token,bytes,scanned};
  return {status:'recorded',token,bytes,scanned,value:project.value(value)};
 }

 const whole=kind=>({count:()=>1,value:value=>value,tokenKind:kind});
 const diaryProject=lids=>({
  count:value=>value&&typeof value.entries==='object'&&value.entries?Object.keys(value.entries).length:0,
  value:value=>{
   const entries=Object.fromEntries(Object.entries(value?.entries||{}).filter(([,entry])=>lids.includes(entry?.identity?.value)));
   return {...value,entries};
  },
 });
 const legacyProject=storageIds=>({
  count:value=>Array.isArray(value)?value.length:0,
  value:value=>(Array.isArray(value)?value:[]).map((entry,ordinal)=>({...entry,ordinal})).filter(entry=>storageIds.includes(String(entry?.filmId))),
 });

 async function predictionMeta(db,storageId){
  const current=await one(db,'SELECT r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(display_json) AS displayBytes FROM prediction_pointer WHERE film_id=?',[storageId]);
  const history=await one(db,'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(display_json)),0) AS displayBytes FROM prediction_lineage WHERE film_id=?',[storageId]);
  return {current,historyCount:Number(history?.n)||0,displayBytes:(current?Number(current.displayBytes)||0:0)+(Number(history?.displayBytes)||0)};
 }

 async function predictionBundle({storageId},{budget,limits}){
  const {db,authority}=await predictionAuthority(budget);
  if(authority.mode!=='d1')return remember('predictions',storageId,await readR2Document('predictions',predictionsKey(storageId),limits,whole('predictions')));
  const meta=await predictionMeta(db,storageId);
  const scanned=(meta.current?1:0)+meta.historyCount;
  if(!meta.current&&!meta.historyCount)return remember('predictions',storageId,{status:'missing',token:absence('predictions','prediction',authority.generation),bytes:0,scanned:0,value:null});
  if(scanned>limits.maxScanned||meta.displayBytes>limits.maxBytes)return remember('predictions',storageId,{status:'over_cap',token:absence('predictions','prediction',authority.generation),bytes:meta.displayBytes,scanned});
  const heads=[];
  let bytes=meta.displayBytes;
  const rows=[];
  if(meta.current)rows.push({role:'current',...meta.current});
  const lineage=await all(db,'SELECT replaced_at AS replacedAt, r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(display_json) AS displayBytes FROM prediction_lineage WHERE film_id=? ORDER BY replaced_at',[storageId]);
  for(const row of lineage)rows.push({role:'history',...row});
  for(const row of rows){
   const stat=await statObject(env.BUCKET,row.r2Key);
   const size=stat?stat.size:0;
   if(!stat||bytes+size>limits.maxBytes||!admit(size))return remember('predictions',storageId,{status:'over_cap',token:'d1:'+row.contentSha256,bytes:bytes+size,scanned});
   bytes+=size;
   heads.push({...row,stat});
  }
  if(!admit(meta.displayBytes))return remember('predictions',storageId,{status:'over_cap',token:absence('predictions','prediction',authority.generation),bytes,scanned});
  const currentRow=meta.current?await one(db,'SELECT display_json AS display FROM prediction_pointer WHERE film_id=?',[storageId]):null;
  const pastRows=await all(db,'SELECT replaced_at AS replacedAt, display_json AS display FROM prediction_lineage WHERE film_id=? ORDER BY replaced_at',[storageId]);
  const pastByAt=new Map(pastRows.map(row=>[row.replacedAt,row.display]));
  let current=null;const history=[];
  for(const row of heads){
   const text=await row.stat.text();
   if(typeof text!=='string'||sha256Hex(text)!==row.contentSha256)throw domainError('prediction_domain_body_mismatch');
   const displayText=row.role==='current'?currentRow.display:pastByAt.get(row.replacedAt);
   let display,body;
   try{display=JSON.parse(displayText);body=JSON.parse(text);}catch{throw domainError('prediction_domain_unavailable');}
   const record={...body,...display,r2Key:row.r2Key,contentSha256:row.contentSha256,...(row.role==='history'?{replacedAt:row.replacedAt}:{})};
   if(row.role==='current')current=record;else history.push(record);
  }
  const token=sha256Hex(JSON.stringify({current:meta.current?.contentSha256??null,history:lineage.map(row=>[row.replacedAt,row.contentSha256])}));
  return remember('predictions',storageId,{status:'recorded',token,bytes,scanned,value:{current,history}});
 }

 async function tokenOf(item,budget){
  const held=seen.get(item.source+'\0'+item.key);
  if(item.source==='predictionVersion'){
   const stat=await statObject(env.BUCKET,item.key);
   if(!stat)return {status:'missing',token:absence('predictionVersion','r2',0),bytes:0};
   return {status:item.status,token:stat.etag||item.token,bytes:0};
  }
  if(item.source==='predictions'&&item.status==='recorded'){
   const {db,authority}=await predictionAuthority(budget);
   if(authority.mode!=='d1'){
    const stat=await statObject(env.BUCKET,predictionsKey(item.key));
    return {status:stat?'recorded':'missing',token:stat?stat.etag:absence('predictions','r2',0),bytes:0};
   }
   const meta=await predictionMeta(db,item.key);
   const lineage=await all(db,'SELECT replaced_at AS replacedAt, content_sha256 AS contentSha256 FROM prediction_lineage WHERE film_id=? ORDER BY replaced_at',[item.key]);
   const token=sha256Hex(JSON.stringify({current:meta.current?.contentSha256??null,history:lineage.map(row=>[row.replacedAt,row.contentSha256])}));
   return {status:'recorded',token,bytes:0};
  }
  if(item.source==='diaryHistory'||item.source==='diaryState'){
   const key=item.source==='diaryHistory'?HISTORY_SOURCE_KEYS.diaryHistory:HISTORY_SOURCE_KEYS.diaryState;
   const {db,authority}=await ratingsAuthority(budget);
   if(!authority.ready){
    const stat=await statObject(env.BUCKET,key);
    return {status:stat?'recorded':'missing',token:stat?(stat.etag||held?.token):absence(item.source,'r2',0),bytes:0};
   }
   const meta=await one(db,'SELECT COUNT(*) AS parts, MIN(etag) AS etagMin FROM ratings_document WHERE key=?',[key]);
   if(!Number(meta?.parts))return {status:'missing',token:absence(item.source,'ratings',authority.generation),bytes:0};
   return {status:'recorded',token:'d1:'+meta.etagMin,bytes:0};
  }
  if(item.source==='profile'){
   const {db,authority}=await predictionAuthority(budget);
   if(authority.mode==='d1'){
    const row=await one(db,'SELECT content_sha256 AS contentSha256 FROM prediction_profile WHERE active=1');
    if(!row)return {status:'missing',token:absence('profile','prediction',authority.profileGeneration),bytes:0};
    return {status:'recorded',token:'d1:'+row.contentSha256,bytes:0};
   }
  }
  const key=item.source==='legacyLog'?HISTORY_SOURCE_KEYS.legacyLog:item.source==='profile'?HISTORY_SOURCE_KEYS.profile:null;
  if(key){
   const stat=await statObject(env.BUCKET,key);
   if(!stat)return {status:'missing',token:absence(item.source,'r2',0),bytes:0};
   return {status:'recorded',token:stat.etag||held?.token,bytes:0};
  }
  return {status:item.status,token:item.token,bytes:0};
 }

 return {
  async predictionBundle(args,ctx){return paid(()=>predictionBundle(args,ctx));},
  async legacyLog({storageIds},{budget,limits}){
   const result=await readR2Document('legacyLog',HISTORY_SOURCE_KEYS.legacyLog,limits,legacyProject(storageIds));
   return remember('legacyLog','rating-observations',result);
  },
  async profile(_args,{budget,limits}){return paid(async()=>{
   const {db,authority}=await predictionAuthority(budget);
   if(authority.mode!=='d1')return remember('profile','profile',await readR2Document('profile',HISTORY_SOURCE_KEYS.profile,limits,whole('profile')));
   const row=await one(db,'SELECT version, profile_hash AS profileHash, r2_key AS r2Key, content_sha256 AS contentSha256, LENGTH(lineage_json) AS lineageBytes FROM prediction_profile WHERE active=1');
   if(!row)return remember('profile','profile',{status:'missing',token:absence('profile','prediction',authority.profileGeneration),bytes:0,scanned:0,value:null});
   const stat=await statObject(env.BUCKET,row.r2Key);
   const bytes=(Number(row.lineageBytes)||0)+(stat?stat.size:0);
   if(!stat||bytes>limits.maxBytes||!admit(bytes))return remember('profile','profile',{status:'over_cap',token:'d1:'+row.contentSha256,bytes,scanned:1});
   const text=await stat.text();
   if(typeof text!=='string'||sha256Hex(text)!==row.contentSha256)throw domainError('prediction_domain_body_mismatch');
   let body;try{body=JSON.parse(text);}catch{throw domainError('prediction_domain_unavailable');}
   return remember('profile','profile',{status:'recorded',token:'d1:'+row.contentSha256,bytes,scanned:1,value:{...body,version:row.version,profileHash:row.profileHash}});
  });},
  async diaryHistory({lids},{budget,limits}){
   return paid(async()=>remember('diaryHistory','history',await ratingsDocument('diaryHistory',HISTORY_SOURCE_KEYS.diaryHistory,budget,limits,diaryProject(lids))));
  },
  async diaryState(_args,{budget,limits}){
   return paid(async()=>remember('diaryState','state',await ratingsDocument('diaryState',HISTORY_SOURCE_KEYS.diaryState,budget,limits,whole('diaryState'))));
  },
  async predictionVersion({record},{limits}){
   const key=record?.r2Key;
   const stat=await statObject(env.BUCKET,key);
   if(!stat)return {status:'missing',token:absence('predictionVersion','r2',0),bytes:0,scanned:0,r2Key:key??null,contentSha256:record?.contentSha256??null};
   if(stat.size>limits.maxBytes||!admit(stat.size))return {status:'over_cap',token:stat.etag||absence('predictionVersion','r2',0),bytes:stat.size,scanned:1,r2Key:key,contentSha256:record.contentSha256};
   const text=await stat.text();
   if(typeof text!=='string')return {status:'unreadable',token:stat.etag,bytes:stat.size,scanned:1,r2Key:key,contentSha256:record.contentSha256};
   const hash=sha256Hex(text);
   return {status:hash===record.contentSha256?'linked':'mismatch',token:stat.etag||hash,bytes:text.length,scanned:1,r2Key:key,contentSha256:record.contentSha256};
  },
  async recheck(list,{budget,limits}){return paid(async()=>{
   const tokens=[];let bytes=0,scanned=0;
   for(const item of list){
    const again=await tokenOf(item,budget);
    bytes+=again.bytes;scanned+=1;
    tokens.push({source:item.source,key:item.key,status:again.status===item.status?item.status:again.status,token:again.token});
    if(bytes>limits.maxBytes||scanned>limits.maxScanned)return {tokens,bytes,scanned};
   }
   return {tokens,bytes,scanned};
  });},
 };
}
