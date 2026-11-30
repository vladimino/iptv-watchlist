// AIR-712 S2c. Dormant ratings-link coverage and the D6-A write qualification.
// Not imported by the Worker or the prediction runner. It only reads. It does not decide the commit.
//
// The link document is read once for the batch. Seeds come from the full authorized set
// (`letterboxd:<lid>`, `tmdb:<n>`). G1 read verdicts stay as they are: complete only when every
// nonempty seed is present and every candidate is settled. Every seed absent from a successfully
// read index is D6-A, and the read attribution stays incomplete. A missing result envelope is not
// an empty index.

import {database} from './film-person-authority.js';
import {
 BOUNDED_DOCUMENTS_SQL,CANDIDATES_MAX,FACT_RECORD_MAX_BYTES,FACT_RECORD_MAX_PARTS,FACT_RECORDS_MAX,
 LINKS_KEY,LINK_DOCUMENT_MAX_BYTES,LINK_DOCUMENT_MAX_PARTS,LINK_INDEX_MAX_ENTRIES,RATINGS_HEAD_SQL,
 RECORD_PREFIX,SETTLEMENT_ROWS_MAX,SETTLEMENT_SQL,candidatePair,digestOf,recordEdge,settledElsewhere,settlementOf,
} from './film-aggregate.js';

const CHUNK=80;

function chunks(list){
 const out=[];
 for(let at=0;at<list.length;at+=CHUNK)out.push(list.slice(at,at+CHUNK));
 return out;
}
async function strictAll(db,sql,params){
 if(typeof db?.prepare!=='function')throw new Error('read_incomplete');
 const outcome=await db.prepare(sql).bind(...params).all();
 if(!outcome||!Array.isArray(outcome.results))throw new Error('read_incomplete');
 return outcome.results;
}
function sha256(text){
 return crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)).then(buf=>[...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join(''));
}
async function assemble(rows){
 const etag=rows[0].etag;
 if(rows.some((item,index)=>Number(item.part)!==index||item.etag!==etag))throw new Error('ratings_document_malformed');
 const text=rows.map(item=>item.body).join('');
 if(await sha256(text)!==etag)throw new Error('ratings_document_malformed');
 return {value:JSON.parse(text),etag};
}
async function readDocuments(db,keys,maxParts,maxBytes){
 const grouped=new Map();
 for(const part of chunks(keys)){
  const rows=await strictAll(db,BOUNDED_DOCUMENTS_SQL,[JSON.stringify(part),maxParts,maxBytes]);
  for(const item of rows){
   if(!grouped.has(item.key))grouped.set(item.key,{parts:Number(item.parts),bytes:Number(item.bytes),etags:Number(item.etags),rows:[]});
   if(item.part!=null)grouped.get(item.key).rows.push(item);
  }
 }
 const out=new Map();
 for(const key of keys){
  const entry=grouped.get(key);
  if(!entry){out.set(key,{state:'absent'});continue;}
  if(entry.parts>maxParts||entry.bytes>maxBytes){out.set(key,{state:'over_cap'});continue;}
  if(entry.etags!==1||entry.rows.length!==entry.parts){out.set(key,{state:'malformed'});continue;}
  try{out.set(key,{state:'ok',...await assemble(entry.rows)});}catch{out.set(key,{state:'malformed'});}
 }
 return out;
}
function seedsOf(authorized){
 const seeds=[];
 for(const key of authorized||[]){
  if(typeof key!=='string')return null;
  if(key.startsWith('tmdb_tv:'))continue;
  if(key.startsWith('tmdb_')){
   const movie=key.slice(5);
   if(!/^[1-9]\d{0,11}$/.test(movie))return null;
   seeds.push('tmdb:'+movie);
  }else{
   if(!/^[A-Za-z0-9_-]{1,80}$/.test(key)||key.startsWith('tmdb_')||key.startsWith('film:'))return null;
   seeds.push('letterboxd:'+key);
  }
 }
 return [...new Set(seeds)].sort();
}
function occupied(facts){
 if(!Array.isArray(facts))return null;
 return facts.some(row=>row&&(row.pointer?.length||row.fingerprint?.length||row.lineage?.length));
}
function defer(item,reason){
 return {queueId:item.queueId,filmId:item.filmId??null,read:'defer',readReason:reason,write:'none',token:null};
}

export async function readPredictionCoverage(env,observations){
 const items=Array.isArray(observations)?observations:[];
 const started=Date.now();
 const counter={statements:0};
 const db0=database(env);
 const db=db0&&typeof db0.prepare==='function'?{prepare(sql){counter.statements++;return db0.prepare(sql);}}:db0;
 const evidence=()=>({statements:counter.statements,ms:Date.now()-started});
 let marker=null,index=null,linkEtag=null,linkState='unread';
 try{
  const head=await strictAll(db,RATINGS_HEAD_SQL,[JSON.stringify([])]);
  if(head.length!==1)throw new Error('read_incomplete');
  const raw=typeof head[0].marker==='string'?JSON.parse(head[0].marker):head[0].marker;
  if(Number(raw?.rows)!==1||raw.mode!=='d1'||!Number.isInteger(Number(raw.generation)))linkState='unavailable';
  else if(raw.cutover!=='open')linkState='held';
  else marker={generation:Number(raw.generation),mode:raw.mode,cutover:raw.cutover};
 }catch{linkState='unavailable';}
 if(marker){
  try{
   const doc=(await readDocuments(db,[LINKS_KEY],LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES)).get(LINKS_KEY);
   if(doc.state==='over_cap')linkState='over_cap';
   else if(doc.state!=='ok'||!doc.value||typeof doc.value!=='object'||Array.isArray(doc.value))linkState='unavailable';
   else if(Object.keys(doc.value).length>LINK_INDEX_MAX_ENTRIES)linkState='over_cap';
   else{index=doc.value;linkEtag=doc.etag;linkState='ok';}
  }catch{linkState='unavailable';}
 }
 const plans=items.map(item=>{
  if(!item||item.identityReady!==true||typeof item.filmId!=='string')return {item,defer:item?.identityReason||'identity_unproven'};
  const seeds=seedsOf(item.authorized);
  if(!seeds)return {item,defer:'spelling_invalid'};
  if(!seeds.length)return {item,defer:'empty_authorized'};
  const held=occupied(item.facts);
  if(held==null)return {item,defer:'facts_unavailable'};
  return {item,seeds,held};
 });
 const needed=new Set();
 if(linkState==='ok'){
  for(const plan of plans){
   if(plan.defer)continue;
   const roots=[];
   for(const seed of plan.seeds){
    const key=index[seed];
    if(key===undefined)continue;
    if(typeof key!=='string'){plan.defer='ratings_unreadable';break;}
    roots.push(key);
   }
   plan.roots=[...new Set(roots)].sort();
   if(plan.roots.length>FACT_RECORDS_MAX)plan.defer='discovery_cap';
   else for(const key of plan.roots)needed.add(key);
  }
 }
 const records=new Map();
 if(linkState==='ok'&&needed.size){
  try{
   const first=await readDocuments(db,[...needed].map(key=>RECORD_PREFIX+key+'.json'),FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES);
   const hops=[];
   for(const key of needed){
    const row=first.get(RECORD_PREFIX+key+'.json');
    if(!row||row.state!=='ok'){records.set(key,{bad:row?.state||'absent',etag:null});continue;}
    let hop=null;
    try{hop=recordEdge(row.value,key);}catch{records.set(key,{bad:'malformed',etag:row.etag});continue;}
    records.set(key,{etag:row.etag,value:row.value,hop});
    if(hop&&!needed.has(hop))hops.push(hop);
   }
   const extra=[...new Set(hops)];
   if(extra.length){
    const second=await readDocuments(db,extra.map(key=>RECORD_PREFIX+key+'.json'),FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES);
    for(const key of extra){
     const row=second.get(RECORD_PREFIX+key+'.json');
     if(!row||row.state!=='ok'){records.set(key,{bad:row?.state||'absent',etag:null});continue;}
     try{records.set(key,{etag:row.etag,value:row.value,hop:recordEdge(row.value,key)});}catch{records.set(key,{bad:'malformed',etag:row.etag});}
    }
   }
  }catch{linkState='unavailable';}
 }
 const results=plans.map(plan=>{
  if(linkState==='held')return defer(plan.item,'ratings_held');
  if(linkState!=='ok')return defer(plan.item,linkState==='over_cap'?'discovery_cap':'ratings_unavailable');
  if(plan.defer)return defer(plan.item,plan.defer);
  const present=[],absent=[];
  for(const seed of plan.seeds)(index[seed]===undefined?absent:present).push(seed);
  const reached=new Set();
  let bad=false,deep=false;
  for(const root of plan.roots){
   const path=[root];
   let at=root;
   for(let depth=0;;){
    const record=records.get(at);
    if(!record||record.bad){bad=true;break;}
    reached.add(at);
    if(record.hop==null)break;
    if(path.includes(record.hop)){bad=true;break;}
    if(++depth>1){deep=true;break;}
    path.push(record.hop);at=record.hop;reached.add(record.hop);
   }
  }
  const candidates=[];
  if(!bad&&!deep){
   for(const [alias,key] of Object.entries(index))if(reached.has(key)&&!plan.seeds.includes(alias))candidates.push(alias);
   candidates.sort();
  }
  const token={generation:marker.generation,linkEtag,seedAbsent:absent,seedPresent:present,records:[...reached].sort().map(key=>({key,etag:records.get(key)?.etag??null})),candidates};
  if(bad)return {...defer(plan.item,'ratings_unreadable'),token};
  if(deep||candidates.length>CANDIDATES_MAX)return {...defer(plan.item,'discovery_cap'),token};
  plan.candidates=candidates;
  plan.token=token;
  plan.absent=absent;
  plan.present=present;
  return null;
 });
 const proof=[];
 for(const plan of plans){
  if(!plan.candidates)continue;
  for(const alias of plan.candidates){
   const pair=candidatePair(alias);
   if(pair)proof.push(pair);
  }
 }
 let settlement=null;
 if(proof.length){
  try{
   const pairs=proof.slice(0,SETTLEMENT_ROWS_MAX);
   const movies=pairs.filter(pair=>pair[0]==='tmdb').map(pair=>pair[1]);
   const row=await strictAll(db,SETTLEMENT_SQL,[JSON.stringify(pairs),SETTLEMENT_ROWS_MAX+1,JSON.stringify(movies),SETTLEMENT_ROWS_MAX+1]);
   if(row.length!==1)throw new Error('read_incomplete');
   settlement=settlementOf(row[0]);
   if(proof.length>SETTLEMENT_ROWS_MAX||settlement.overflow)settlement={...settlement,overflow:true};
  }catch{settlement={claims:[],retired:[],overflow:false,failed:true};}
 }
 let again=null;
 try{
  const head=await strictAll(db,RATINGS_HEAD_SQL,[JSON.stringify([])]);
  const raw=typeof head[0].marker==='string'?JSON.parse(head[0].marker):head[0].marker;
  const doc=(await readDocuments(db,[LINKS_KEY],LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES)).get(LINKS_KEY);
  again={generation:Number(raw?.generation),cutover:raw?.cutover,etag:doc?.etag??null};
 }catch{again=null;}
 const moved=linkState==='ok'&&(!again||again.generation!==marker.generation||again.cutover!=='open'||again.etag!==linkEtag);
 const filled=results.map((ready,index)=>{
  if(ready)return ready;
  const plan=plans[index];
  if(moved||settlement?.failed)return {...defer(plan.item,'ratings_moved'),token:plan.token};
  const open=(plan.candidates||[]).filter(alias=>{
   const pair=candidatePair(alias);
   return !(pair&&settlement&&!settlement.overflow&&settledElsewhere(pair,settlement,plan.item.filmId));
  });
  plan.token.settlementDigest=digestOf({candidates:plan.candidates,open,generation:marker.generation});
  if(settlement?.overflow)return {...defer(plan.item,'discovery_cap'),token:plan.token};
  if(open.length)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'incomplete',readReason:'unresolved_candidate',write:'none',token:plan.token};
  if(plan.present.length&&!plan.absent.length)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'complete',readReason:null,write:plan.held?'unique_holder':'none',token:plan.token};
  if(!plan.present.length&&plan.absent.length===plan.seeds.length){
   return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'incomplete',readReason:'seeds_absent',write:plan.held?'unique_holder':'d6a',token:plan.token};
  }
  return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'incomplete',readReason:'partial_seeds',write:'none',token:plan.token};
 });
 return {results:filled,evidence:evidence()};
}
