// AIR-712 S2c. Dormant ratings-link coverage and the D6-A write qualification.
// Not imported by the Worker or the prediction runner. It only reads. It does not decide the commit.
// `write: 'first_write'` is a qualification for the later fence, and `commit` is always false.
//
// Input is one result of readPredictionIdentityObservations. The link document is read once for the
// batch. Seeds come from the full authorized set. G1 `complete` stays the read verdict. Every bound
// seed absent from a successfully read index is D6-A, and the read stays incomplete. A missing result
// envelope is not an empty index.

import {database} from './film-person-authority.js';
import {readPredictionIdentityObservations} from './prediction-identity-reader.js';
import {
 BOUNDED_DOCUMENTS_SQL,CANDIDATES_MAX,FACT_KEY,FACT_RECORD_MAX_BYTES,FACT_RECORD_MAX_PARTS,FACT_RECORDS_MAX,
 LINKS_KEY,LINK_DOCUMENT_MAX_BYTES,LINK_DOCUMENT_MAX_PARTS,LINK_INDEX_MAX_ENTRIES,RATINGS_AFTER_SQL,RATINGS_HEAD_SQL,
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
function markerOf(raw){
 const marker=typeof raw==='string'?JSON.parse(raw):raw;
 if(Number(marker?.rows)!==1||marker.mode!=='d1'||marker.cutover!=='open'||!Number.isInteger(Number(marker.generation)))return null;
 return {rows:1,mode:marker.mode,cutover:marker.cutover,generation:Number(marker.generation)};
}
function seedsOf(authorized){
 const seeds=[];
 for(const key of authorized){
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
function accept(item){
 if(!item||item.status!=='ready'||(item.reason!=='no_holder'&&item.reason!=='unique_holder'))return item?.reason||'identity_unproven';
 if(!(item.facts instanceof Map)||!Array.isArray(item.authorized)||!item.authorized.length||typeof item.filmId!=='string')return 'facts_unavailable';
 const occupied=[];
 for(const key of item.authorized){
  if(!item.facts.has(key))return 'facts_unavailable';
  const fact=item.facts.get(key);
  if(fact==null)continue;
  if(typeof fact!=='object')return 'facts_unavailable';
  occupied.push(key);
 }
 if(item.reason==='no_holder'&&(occupied.length||item.representative!=null))return 'facts_unavailable';
 if(item.reason==='unique_holder'&&(occupied.length!==1||item.representative!==occupied[0]))return 'facts_unavailable';
 if(!seedsOf(item.authorized))return 'spelling_invalid';
 return null;
}
function defer(item,reason){
 return {queueId:item?.queueId??null,filmId:item?.filmId??null,read:'defer',readReason:reason,write:'none',basis:null,commit:false,token:{identity:item?.token??null}};
}
function proofOf(item){
 return JSON.stringify({status:item?.status??null,reason:item?.reason??null,filmId:item?.filmId??null,representative:item?.representative??null,authorized:[...(item?.authorized||[])].sort(),facts:item?.token?.facts??null});
}
function binsOf(plans){
 const bins=[];
 let bin=[],rows=0;
 for(const plan of plans){
  if(!plan.pairs?.length)continue;
  if(rows&&rows+plan.pairs.length>SETTLEMENT_ROWS_MAX){bins.push(bin);bin=[];rows=0;}
  bin.push(plan);rows+=plan.pairs.length;
 }
 if(bin.length)bins.push(bin);
 return bins;
}

export async function readPredictionCoverage(env,observations){
 const items=Array.isArray(observations)?observations:[];
 const started=Date.now();
 const counter={statements:0};
 const db0=database(env);
 const db=db0&&typeof db0.prepare==='function'?{prepare(sql){counter.statements++;return db0.prepare(sql);}}:db0;
 const counted={...env,DB:db};
 const plans=items.map(item=>{
  const reason=accept(item);
  return reason?{item,defer:reason}:{item,seeds:seedsOf(item.authorized),holder:item.reason};
 });
 let marker=null,index=null,linkEtag=null,linkState='unread';
 try{
  const head=await strictAll(db,RATINGS_HEAD_SQL,[JSON.stringify([])]);
  if(head.length!==1)throw new Error('read_incomplete');
  marker=markerOf(head[0].marker);
  if(!marker)linkState=typeof head[0].marker==='string'&&head[0].marker.includes('"held"')?'held':'unavailable';
 }catch{linkState='unavailable';}
 if(marker)linkState='ok';
 if(linkState==='ok'){
  try{
   const doc=(await readDocuments(db,[LINKS_KEY],LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES)).get(LINKS_KEY);
   if(doc.state==='over_cap')linkState='over_cap';
   else if(doc.state!=='ok'||!doc.value||typeof doc.value!=='object'||Array.isArray(doc.value))linkState='unavailable';
   else if(Object.keys(doc.value).length>LINK_INDEX_MAX_ENTRIES)linkState='over_cap';
   else{index=doc.value;linkEtag=doc.etag;}
  }catch{linkState='unavailable';}
 }
 const needed=new Set();
 if(linkState==='ok'){
  for(const plan of plans){
   if(plan.defer)continue;
   const roots=[];
   for(const seed of plan.seeds){
    if(!Object.hasOwn(index,seed))continue;
    const key=index[seed];
    if(typeof key!=='string'||!FACT_KEY.test(key)){plan.defer='ratings_unreadable';break;}
    roots.push(key);
   }
   plan.roots=[...new Set(roots)].sort();
   if(plan.roots.length>FACT_RECORDS_MAX)plan.defer='discovery_cap';
   else for(const key of plan.roots)needed.add(key);
  }
 }
 const edges=new Map();
 if(linkState==='ok'&&needed.size){
  try{
   const load=async keys=>{
    const docs=await readDocuments(db,keys.map(key=>RECORD_PREFIX+key+'.json'),FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES);
    for(const key of keys){
     const row=docs.get(RECORD_PREFIX+key+'.json');
     if(!row||row.state!=='ok'){edges.set(key,{bad:row?.state||'absent',etag:null});continue;}
     try{edges.set(key,{etag:row.etag,hop:recordEdge(row.value,key)});}catch{edges.set(key,{bad:'malformed',etag:row.etag});}
    }
   };
   await load([...needed]);
   const hops=[];
   for(const plan of plans){
    if(plan.defer||!plan.roots)continue;
    const extra=[];
    for(const root of plan.roots){
     const edge=edges.get(root);
     if(edge?.hop&&!needed.has(edge.hop)&&!extra.includes(edge.hop))extra.push(edge.hop);
    }
    if(plan.roots.length+extra.length>FACT_RECORDS_MAX)plan.defer='discovery_cap';
    else for(const key of extra)hops.push(key);
   }
   const more=[...new Set(hops)];
   if(more.length)await load(more);
  }catch{linkState='unavailable';}
 }
 const reverse=new Map();
 if(index){
  for(const alias of Object.keys(index)){
   const key=index[alias];
   if(typeof key!=='string'||!edges.has(key))continue;
   if(!reverse.has(key))reverse.set(key,[]);
   reverse.get(key).push(alias);
  }
 }
 for(const plan of plans){
  if(linkState!=='ok'||plan.defer)continue;
  const present=[],absent=[],roots={};
  for(const seed of plan.seeds){
   if(Object.hasOwn(index,seed)){present.push(seed);roots[seed]=index[seed];}
   else absent.push(seed);
  }
  const reached=[];
  let bad=false,deep=false;
  for(const root of plan.roots){
   const path=[root];
   let at=root;
   for(let depth=0;;){
    const edge=edges.get(at);
    if(!edge||edge.bad){bad=true;break;}
    if(!reached.includes(at))reached.push(at);
    if(edge.hop==null)break;
    if(path.includes(edge.hop)){bad=true;break;}
    if(++depth>1){deep=true;break;}
    path.push(edge.hop);at=edge.hop;
   }
  }
  const candidates=[];
  if(!bad&&!deep){
   const seen=new Set(plan.seeds);
   for(const key of reached)for(const alias of reverse.get(key)||[])if(!seen.has(alias)){seen.add(alias);candidates.push(alias);}
   candidates.sort();
  }
  plan.present=present;plan.absent=absent;plan.reached=reached.sort();plan.bad=bad;plan.deep=deep||candidates.length>CANDIDATES_MAX;
  plan.candidates=plan.deep?[]:candidates;
  plan.pairs=plan.deep?[]:[...new Set(candidates.map(candidatePair).filter(Boolean).map(pair=>JSON.stringify(pair)))].map(text=>JSON.parse(text));
  if(plan.pairs.length>SETTLEMENT_ROWS_MAX)plan.deep=true;
 }
 const settlement=new Map();
 if(linkState==='ok'){
  for(const bin of binsOf(plans.filter(plan=>!plan.defer&&!plan.bad&&!plan.deep))){
   const pairs=bin.flatMap(plan=>plan.pairs);
   const movies=[...new Set(pairs.filter(pair=>pair[0]==='tmdb').map(pair=>pair[1]))];
   try{
    const row=await strictAll(db,SETTLEMENT_SQL,[JSON.stringify(pairs),SETTLEMENT_ROWS_MAX+1,JSON.stringify(movies),SETTLEMENT_ROWS_MAX+1]);
    if(row.length!==1)throw new Error('read_incomplete');
    const found=settlementOf(row[0]);
    for(const plan of bin)settlement.set(plan,found.overflow?{overflow:true}:found);
   }catch{for(const plan of bin)settlement.set(plan,{failed:true});}
  }
 }
 const documents=[LINKS_KEY,...new Set([...edges.keys()].map(key=>RECORD_PREFIX+key+'.json'))].sort();
 let after=null;
 if(linkState==='ok'){
  try{
   const row=await strictAll(db,RATINGS_AFTER_SQL,[JSON.stringify(documents),JSON.stringify([]),JSON.stringify([]),SETTLEMENT_ROWS_MAX+1,JSON.stringify([]),SETTLEMENT_ROWS_MAX+1]);
   if(row.length!==1)throw new Error('read_incomplete');
   const etags=new Map();
   const parsed=typeof row[0].etags==='string'?JSON.parse(row[0].etags):row[0].etags;
   for(const pair of Array.isArray(parsed)?parsed:[])etags.set(String(pair[0]),String(pair[1]));
   after={marker:markerOf(row[0].marker),etags};
   for(const bin of binsOf(plans.filter(plan=>!plan.defer&&!plan.bad&&!plan.deep&&settlement.has(plan)))){
    const pairs=bin.flatMap(plan=>plan.pairs);
    const movies=[...new Set(pairs.filter(pair=>pair[0]==='tmdb').map(pair=>pair[1]))];
    const row=await strictAll(db,SETTLEMENT_SQL,[JSON.stringify(pairs),SETTLEMENT_ROWS_MAX+1,JSON.stringify(movies),SETTLEMENT_ROWS_MAX+1]);
    if(row.length!==1)throw new Error('read_incomplete');
    const found=settlementOf(row[0]);
    for(const plan of bin){
     const prior=settlement.get(plan);
     if(digestOf({claims:prior?.claims||[],retired:prior?.retired||[],overflow:!!prior?.overflow})!==digestOf({claims:found.claims,retired:found.retired,overflow:found.overflow}))plan.settlementMoved=true;
    }
   }
  }catch{after=null;}
 }
 const readyIds=plans.filter(plan=>!plan.defer).map(plan=>plan.item.queueId);
 let again=null;
 if(readyIds.length){
  try{again=await readPredictionIdentityObservations(counted,readyIds);}catch{again=null;}
 }
 return {results:plans.map(plan=>{
  const base={identity:plan.item?.token??null};
  if(linkState==='held')return defer(plan.item,'ratings_held');
  if(linkState!=='ok')return defer(plan.item,linkState==='over_cap'?'discovery_cap':'ratings_unavailable');
  if(plan.defer)return defer(plan.item,plan.defer);
  const fresh=again?.results?.[readyIds.indexOf(plan.item.queueId)];
  if(!fresh||proofOf(fresh)!==proofOf(plan.item))return {...defer(plan.item,'identity_moved'),token:{...base,coverage:null}};
  const moved=!after?.marker||after.marker.generation!==marker.generation||after.marker.mode!=='d1'||after.marker.cutover!=='open'||after.etags.get(LINKS_KEY)!==linkEtag||plan.reached.some(key=>after.etags.get(RECORD_PREFIX+key+'.json')!==edges.get(key)?.etag);
  const found=settlement.get(plan);
  const token={...base,generation:marker.generation,mode:marker.mode,cutover:marker.cutover,linkEtag,seedAbsent:plan.absent,seedPresent:plan.present,seedRoots:Object.fromEntries(plan.present.map(seed=>[seed,index[seed]])),records:plan.reached.map(key=>({key,etag:edges.get(key)?.etag??null})),candidates:plan.candidates,pairs:plan.pairs,settlement:found&&!found.failed&&!found.overflow?{claims:found.claims,retired:found.retired}:null};
  if(moved||found?.failed||plan.settlementMoved)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'defer',readReason:'ratings_moved',write:'none',basis:null,commit:false,token};
  if(plan.bad)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'defer',readReason:'ratings_unreadable',write:'none',basis:null,commit:false,token};
  if(plan.deep||found?.overflow)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'defer',readReason:'discovery_cap',write:'none',basis:null,commit:false,token};
  const open=(plan.candidates||[]).filter(alias=>{
   const pair=candidatePair(alias);
   return !(pair&&found&&settledElsewhere(pair,found,plan.item.filmId));
  });
  if(open.length)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'incomplete',readReason:'unresolved_candidate',write:'none',basis:null,commit:false,token};
  const covered=plan.present.length&&!plan.absent.length;
  const absent=plan.absent.length===plan.seeds.length;
  if(!covered&&!absent)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'incomplete',readReason:'partial_seeds',write:'none',basis:null,commit:false,token};
  const write=plan.holder==='no_holder'?'first_write':'unique_holder';
  return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:covered?'complete':'incomplete',readReason:covered?null:'seeds_absent',write,basis:covered?'coverage_complete':'d6a',commit:false,token};
 }),evidence:{statements:counter.statements,ms:Date.now()-started}};
}
