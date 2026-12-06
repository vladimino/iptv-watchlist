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
 RECORD_PREFIX,SETTLEMENT_ROWS_MAX,candidatePair,recordEdge,settledElsewhere,settlementOf,
} from './film-aggregate.js';

const CHUNK=80;
const RECORD_CHUNK=4;

function chunks(list,size=CHUNK){
 const out=[];
 for(let at=0;at<list.length;at+=size)out.push(list.slice(at,at+size));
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
async function readChunk(db,keys,maxParts,maxBytes){
 const grouped=new Map();
 const rows=await strictAll(db,BOUNDED_DOCUMENTS_SQL,[JSON.stringify(keys),maxParts,maxBytes]);
 for(const item of rows){
  if(!grouped.has(item.key))grouped.set(item.key,{parts:Number(item.parts),bytes:Number(item.bytes),etags:Number(item.etags),rows:[]});
  if(item.part!=null)grouped.get(item.key).rows.push(item);
 }
 const out=new Map();
 let bytes=0;
 for(const key of keys){
  const entry=grouped.get(key);
  if(!entry){out.set(key,{state:'absent'});continue;}
  bytes+=entry.bytes;
  if(entry.parts>maxParts||entry.bytes>maxBytes){out.set(key,{state:'over_cap'});continue;}
  if(entry.etags!==1||entry.rows.length!==entry.parts){out.set(key,{state:'malformed'});continue;}
  try{out.set(key,{state:'ok',bytes:entry.bytes,...await assemble(entry.rows)});}catch{out.set(key,{state:'malformed',bytes:entry.bytes});}
 }
 return {out,bytes,records:keys.length};
}
function markerOf(raw){
 const marker=typeof raw==='string'?JSON.parse(raw):raw;
 if(!marker||marker.rows!==1||marker.mode!=='d1'||marker.cutover!=='open'||typeof marker.generation!=='number'||!Number.isInteger(marker.generation))return null;
 return {rows:1,mode:'d1',cutover:'open',generation:marker.generation};
}
function seedsOf(authorized){
 const seeds=[];
 for(const key of authorized){
  if(typeof key!=='string')return null;
  if(key.startsWith('tmdb_tv:')||key.startsWith('film:'))return null;
  if(key.startsWith('tmdb_')){
   const movie=key.slice(5);
   if(!/^[1-9]\d{0,11}$/.test(movie))return null;
   seeds.push('tmdb:'+movie);
  }else{
   if(!/^[A-Za-z0-9_-]{1,80}$/.test(key))return null;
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
  if(!item.facts.has(key)||item.facts.get(key)===undefined)return 'facts_unavailable';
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
// The compared projection of the identity proof. The prediction marker's `writes` column is the import fence of the r2 mode and not a serving or proof version predicate (ADR 0162
// decision 1), so a flip of it between the opening and the closing identity read is not a movement; it stays on the token as diagnostic data only.
function proofOf(item){
 const token=item?.token||{};
 const film=item?.filmId??null;
 const authorized=[...(item?.authorized||[])];
 const known=new Set(authorized);
 const movies=new Set(authorized.filter(key=>key.startsWith('tmdb_')).map(key=>key.slice(5)));
 const claimKey=row=>row?.scheme==='tmdb'?'tmdb_'+row.value:row?.value;
 return JSON.stringify({
  status:item?.status??null,reason:item?.reason??null,filmId:film,representative:item?.representative??null,authorized:[...known].sort(),facts:token.facts??null,
  generation:token.generation??null,predictionGeneration:token.predictionGeneration??null,queueGeneration:token.queueGeneration??null,profileGeneration:token.profileGeneration??null,
  claims:(token.claims||[]).filter(row=>row&&(row.film===film||known.has(claimKey(row)))),
  revisions:(token.revisions||[]).filter(row=>row&&row.film===film),
  redirects:(token.redirects||[]).filter(row=>row&&(row.from===film||row.to===film)),
  retirements:(token.retirements||[]).filter(row=>row&&(row.film===film||movies.has(String(row.movie)))),
 });
}
function uniquePairs(plans){
 const pairs=[],seen=new Set();
 for(const plan of plans)for(const pair of plan.pairs||[]){
  const key=JSON.stringify(pair);
  if(seen.has(key))continue;
  seen.add(key);pairs.push(pair);
 }
 return pairs;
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
   const doc=(await readChunk(db,[LINKS_KEY],LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES)).out.get(LINKS_KEY);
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
 const peak={records:0,bytes:0};
 if(linkState==='ok'&&needed.size){
  try{
   const load=async keys=>{
    for(const part of chunks(keys,RECORD_CHUNK)){
     const chunk=await readChunk(db,part.map(key=>RECORD_PREFIX+key+'.json'),FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES);
     if(chunk.records>peak.records)peak.records=chunk.records;
     if(chunk.bytes>peak.bytes)peak.bytes=chunk.bytes;
     for(const key of part){
      const row=chunk.out.get(RECORD_PREFIX+key+'.json');
      if(!row||row.state!=='ok'){edges.set(key,{bad:row?.state||'absent',etag:null});continue;}
      try{edges.set(key,{etag:row.etag,hop:recordEdge(row.value,key)});}catch{edges.set(key,{bad:'malformed',etag:row.etag});}
     }
    }
   };
   await load([...needed]);
   const hops=[];
   for(const plan of plans){
    if(plan.defer||!plan.roots)continue;
    const reached=new Set(plan.roots);
    for(const root of plan.roots){
     const hop=edges.get(root)?.hop;
     if(typeof hop==='string')reached.add(hop);
    }
    if(reached.size>FACT_RECORDS_MAX){plan.defer='discovery_cap';continue;}
    for(const key of reached)if(!edges.has(key))hops.push(key);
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
 function etagMap(raw){
  const parsed=typeof raw==='string'?JSON.parse(raw):raw;
  if(!Array.isArray(parsed))throw new Error('read_incomplete');
  const etags=new Map();
  for(const pair of parsed){
   if(!Array.isArray(pair)||typeof pair[1]!=='string')throw new Error('read_incomplete');
   etags.set(String(pair[0]),pair[1]);
  }
  return etags;
 }
 function relevant(found,plan){
  const want=new Set((plan.pairs||[]).map(pair=>pair[0]+'\t'+pair[1]));
  const movies=new Set((plan.pairs||[]).filter(pair=>pair[0]==='tmdb').map(pair=>pair[1]));
  return {claims:found.claims.filter(row=>want.has(row.scheme+'\t'+row.value)),retired:found.retired.filter(movie=>movies.has(movie)),overflow:false};
 }
 async function closeChunk(group){
  if(!group.length)return;
  const pairs=uniquePairs(group);
  if(pairs.length>SETTLEMENT_ROWS_MAX){
   const mid=Math.ceil(group.length/2);
   await closeChunk(group.slice(0,mid));
   await closeChunk(group.slice(mid));
   return;
  }
  const docs=[LINKS_KEY,...new Set(group.flatMap(plan=>(plan.reached||[]).map(key=>RECORD_PREFIX+key+'.json')))].sort();
  const movies=[...new Set(pairs.filter(pair=>pair[0]==='tmdb').map(pair=>pair[1]))];
  let row;
  try{
   const rows=await strictAll(db,RATINGS_AFTER_SQL,[JSON.stringify(docs),JSON.stringify([]),JSON.stringify(pairs),SETTLEMENT_ROWS_MAX+1,JSON.stringify(movies),SETTLEMENT_ROWS_MAX+1]);
   if(rows.length!==1||rows[0].claims==null||rows[0].retired==null||rows[0].etags==null||rows[0].marker==null)throw new Error('read_incomplete');
   row=rows[0];
  }catch{for(const plan of group)plan.failed=true;return;}
  let found;
  try{found=settlementOf(row);}catch{for(const plan of group)plan.failed=true;return;}
  if(found.overflow){
   if(group.length===1){group[0].deep=true;return;}
   const mid=Math.ceil(group.length/2);
   await closeChunk(group.slice(0,mid));
   await closeChunk(group.slice(mid));
   return;
  }
  const now=markerOf(row.marker);
  let etags;
  try{etags=etagMap(row.etags);}catch{for(const plan of group)plan.failed=true;return;}
  for(const plan of group){
   const fresh=now&&now.generation===marker.generation&&etags.get(LINKS_KEY)===linkEtag&&(plan.reached||[]).every(key=>etags.get(RECORD_PREFIX+key+'.json')===edges.get(key)?.etag);
   if(!fresh)plan.moved=true;
   else plan.settlement=relevant(found,plan);
  }
 }
 if(linkState==='ok')await closeChunk(plans.filter(plan=>!plan.defer&&!plan.bad&&!plan.deep));
 const readyIds=plans.filter(plan=>!plan.defer).map(plan=>plan.item.queueId);
 let again=null;
 // The closing identity answers are looked up by queue id in one map; a per-plan `indexOf` over the ready list is quadratic in the batch.
 const closing=new Map();
 if(readyIds.length){
  try{again=await readPredictionIdentityObservations(counted,readyIds);for(let at=0;at<readyIds.length;at++)closing.set(readyIds[at],again?.results?.[at]);}catch{again=null;}
 }
 return {results:plans.map(plan=>{
  const base={identity:plan.item?.token??null};
  if(linkState==='held')return defer(plan.item,'ratings_held');
  if(linkState!=='ok')return defer(plan.item,linkState==='over_cap'?'discovery_cap':'ratings_unavailable');
  if(plan.defer)return defer(plan.item,plan.defer);
  const fresh=again?closing.get(plan.item.queueId):undefined;
  if(!fresh||proofOf(fresh)!==proofOf(plan.item))return {...defer(plan.item,'identity_moved'),token:{...base,coverage:null}};
  const found=plan.settlement;
  const token={...base,generation:marker.generation,mode:marker.mode,cutover:marker.cutover,linkEtag,seedAbsent:plan.absent,seedPresent:plan.present,seedRoots:Object.fromEntries(plan.present.map(seed=>[seed,index[seed]])),records:plan.reached.map(key=>({key,etag:edges.get(key)?.etag??null,hop:typeof edges.get(key)?.hop==='string'?edges.get(key).hop:null,aliases:[...(reverse.get(key)||[])].sort()})),candidates:plan.candidates,pairs:plan.pairs,settlement:found?{claims:found.claims,retired:found.retired}:null};
  if(plan.moved||plan.failed)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'defer',readReason:'ratings_moved',write:'none',basis:null,commit:false,token};
  if(plan.bad)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'defer',readReason:'ratings_unreadable',write:'none',basis:null,commit:false,token};
  if(plan.deep)return {queueId:plan.item.queueId,filmId:plan.item.filmId,read:'defer',readReason:'discovery_cap',write:'none',basis:null,commit:false,token};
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
 }),evidence:{statements:counter.statements,ms:Date.now()-started,documents:edges.size+(linkState==='ok'?1:0),recordChunkRecords:peak.records,recordChunkBytes:peak.bytes}};
}
