// AIR-949 / ADR 0241 decision 9, S8a. INERT. Nothing in the Worker imports this module, so the live Producer
// pass, Discovery sweep and film_facts writer are unchanged. requireExisting still refuses a missing Film
// before any receipt exists (src/canonical-producer-adapters.js).
//
// Selection is a keyset read. A full page of still-unowned movies advances the cursor, so the next call
// reads the following page. A movie named by both the Watchlist and Discovery is one target.
//
// The handoff is one Producer slice: the open film_facts unit and its film_admission receipt commit together
// or not at all. The receipt does not hold `admission:tmdb:<n>`. A Discovery movie is recovered through
// reconcileDiscoveryMovie. A Watchlist movie is not given a Discovery row: its owner is whatever the Watchlist
// writer persisted, and its year is film_rated_admission.year. Facts, settlement and completion carry the
// existing retry fence, so a published generation that moves before the batch writes nothing and does not pass.
import {database,failed,many,one} from './film-person-authority.js';
import {movieOf,resolveSourceIdentitiesEach} from './canonical-producer-workflow.js';
import {DUE_LIMIT_MAX,commitPassComplete,commitSlice,commitStop,dueResults,liveResult,liveRunFilmFactsCount,readResult,settleResult} from './canonical-producer-store.js';
import {failureWrite} from './canonical-producer-run.js';
import {digestOf,receiptedWrite,requestIdOf,RETRY_POLICY} from './canonical-receipts.js';
import {writerRoute} from './canonical-writer-route.js';
import {reconcileDiscoveryMovie} from './discovery-unified-admission.js';
import {applyFilmFacts} from './canonical-producer-adapters.js';
import {readAuthority as readPublished} from './published-epg.js';
import {snapshotLabel} from './canonical-producer-fence.js';

export const OWED_CODE='film_person_precondition';
// The in-flight window a fresh synthetic receipt owns; it has no executor, so a settlement is stamped after it.
export const SYNTHETIC_RECEIPT_WINDOW_MS=RETRY_POLICY.attemptWindowMs;
export const SETTLED_BY_ADMISSION='settled_by_film_admission';
const SYSTEMIC=new Set(['film_person_unavailable','film_person_held','film_person_not_open','film_person_fence']);
export const DISCOVERY_OWED_SQL="SELECT a.tmdb_id AS tmdb_id FROM discovery_admission a WHERE a.media_kind='movie' AND a.state='current' AND a.canonical_identity='tmdb:'||a.tmdb_id AND a.tmdb_id>? AND NOT EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id='film:'||'tmdb:'||a.tmdb_id) ORDER BY a.tmdb_id LIMIT ?";
const RECEIPT_INSERT='INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)';
const PUBLISHED_STILL="EXISTS (SELECT 1 FROM published_epg_authority a WHERE a.id=1 AND a.mode='d1' AND a.cutover='open' AND a.programme_run_id=? AND a.generation=?) AND NOT EXISTS (SELECT 1 FROM canonical_producer_chain WHERE programme_run_id=? AND owner_state IN ('pending','active'))";

function targetOf(movie){return 'film:'+'tmdb:'+movie;}
const plus=(iso,ms)=>new Date(Date.parse(iso)+ms).toISOString();

async function trustedOwner(env,movie){
 const row=await one(database(env),"SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0",[movie]);
 return row?.film_id??null;
}

export async function selectOwedAdmission(env,{listed=[],limit=50,afterListed='',afterDiscovery=''}={}){
 if(!Array.isArray(listed)||!Number.isInteger(limit)||limit<1||limit>200||typeof afterListed!=='string'||typeof afterDiscovery!=='string')throw failed('film_person_invalid');
 const ordered=[...new Set(listed.map(id=>String(id)))].sort();
 const page=ordered.filter(id=>id>afterListed).slice(0,limit);
 const identity=await resolveSourceIdentitiesEach(env,page);
 if(!identity.ok)throw failed(identity.code||'producer_identity_unreadable');
 const watch=[];
 for(const id of page){
  const movie=movieOf(id);
  const answer=identity.byId.get(id);
  if(movie===null||!answer||answer.refused||answer.target!==targetOf(movie))continue;
  watch.push({source:'watchlist',raw:id,movie,target:targetOf(movie)});
 }
 const discovery=(await many(database(env),DISCOVERY_OWED_SQL,[afterDiscovery,limit])).map(row=>({source:'discovery',raw:'tmdb_'+row.tmdb_id,movie:String(row.tmdb_id),target:targetOf(String(row.tmdb_id))}));
 const byTarget=new Map();
 for(const item of [...watch,...discovery]){
  const prior=byTarget.get(item.target);
  if(!prior)byTarget.set(item.target,{...item,sources:[item.source]});
  else if(!prior.sources.includes(item.source))prior.sources.push(item.source);
 }
 const owned=new Set();
 const items=[...byTarget.values()];
 if(items.length){
  const movies=JSON.stringify(items.map(item=>item.movie));
  for(const row of await many(database(env),"SELECT value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND value IN (SELECT value FROM json_each(?))",[movies]))owned.add(targetOf(String(row.value)));
  const ids=JSON.stringify(items.map(item=>item.target));
  for(const row of await many(database(env),'SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))',[ids]))owned.add(row.id);
 }
 return {
  items:items.filter(item=>!owned.has(item.target)),
  watchAfter:page.length?page[page.length-1]:afterListed,
  discoveryAfter:discovery.length?discovery[discovery.length-1].movie:afterDiscovery,
 };
}

async function receiptOf(item,generation,at){
 const requestId=await requestIdOf({origin:'epg',operation:'film_admission',source:{target:item.target,movie:item.movie}});
 const digest=await digestOf({owed:'film_admission',target:item.target,movie:item.movie});
 const due=plus(at,RETRY_POLICY.attemptWindowMs);
 return {requestId,digest,statement:[RECEIPT_INSERT,[requestId,'film_admission','epg','film',item.target,digest,0,generation,'pending',due,at,at]]};
}

// One slice. A second call does not insert a receipt that already exists. No Film is written here.
export async function handoffOwed(env,{run,fingerprint,items,at}={}){
 if(!run||typeof fingerprint!=='string'||!Array.isArray(items)||!items.length||typeof at!=='string')throw failed('film_person_invalid');
 const route=await writerRoute(env);
 if(route.writer!=='canonical')return {state:'skipped'};
 const recorded=[];
 const alongside=[];
 for(const item of items){
  const receipt=await receiptOf(item,route.generation,at);
  const unitDigest=await owedDigest(env,item);
  recorded.push({...item,unitDigest,requestId:receipt.requestId,digest:receipt.digest});
  const existing=await one(database(env),'SELECT request_id FROM canonical_write_receipt WHERE request_id=?',[receipt.requestId]);
  if(!existing)alongside.push(receipt.statement);
 }
 const writes=[];
 for(const item of recorded){
  const live=await liveResult(env,{origin:'epg',runKey:run.run_key,kind:'film_facts',unitId:item.target});
  writes.push(failureWrite(live,{origin:'epg',runKey:run.run_key,passNo:run.pass_no,fingerprint,unit:{kind:'film_facts',id:item.target,digest:item.unitDigest},state:'open',code:OWED_CODE,at}));
 }
 // AIR-953: the pass cursor is the plan's own position. An owed unit is not a plan entry, so a run that already has a cursor keeps it; only a run with no
 // cursor (an empty plan) is given the owed target, which `resumeIndex` ignores for an empty plan.
 const kept=typeof run.cursor_kind==='string'&&typeof run.cursor_id==='string'?{cursor_kind:run.cursor_kind,cursor_id:run.cursor_id}:{cursor_kind:'film_facts',cursor_id:recorded[recorded.length-1].target};
 const slice=await commitSlice(fencedEnv(env,run),{run,next:kept,writes,counts:{failed:recorded.length},at,alongside});
 return {receipts:recorded,run:slice.run};
}

// Discovery owes a movie only when that source selected it, and then only through the existing Discovery reconcile.
// A Watchlist movie with no Discovery row is not given one: the owner is the trusted claim the Watchlist path already holds.
export async function recoverOwedAdmission(env,item,{now}={}){
 if(!item||typeof item.movie!=='string')throw failed('film_person_invalid');
 const sources=Array.isArray(item.sources)?item.sources:[item.source];
 if(sources.includes('discovery'))return reconcileDiscoveryMovie(env,item.movie,now!==undefined?{now}:{});
 const owner=await trustedOwner(env,item.movie);
 if(owner===item.target)return {outcome:'present',id:owner,source:'watchlist'};
 return {outcome:'source_unavailable',terminal:false,reason:'source_unavailable',source:'watchlist'};
}

async function ownerMatches(env,item){
 return (await trustedOwner(env,item.movie))===item.target;
}

// Moves the synthetic receipt to a terminal state once the trusted owner is this unit's target. Until then it stays due.
export async function settleOwedReceipt(env,item,{at}={}){
 if(typeof at!=='string')throw failed('film_person_invalid');
 const receipt=await receiptOf(item,(await writerRoute(env)).generation,at);
 const owned=await ownerMatches(env,item);
 try{
  return await receiptedWrite(env,{requestId:receipt.requestId,operation:'film_admission',origin:'epg',target:{kind:'film',id:item.target},expectedRevision:0,digest:receipt.digest,now:()=>at},{
   atomic:true,
   readback:async()=>owned?{disposition:'abandon',errorClass:SETTLED_BY_ADMISSION}:{digest:null,revision:0},
   revalidate:async()=>'proceed',
   run:async()=>{throw failed(OWED_CODE);},
  });
 }catch(error){if(error?.code!==OWED_CODE)throw error;return {state:'pending',errorClass:OWED_CODE};}
}

function fenceOf(run){
 const label=String(run?.source_generation||'');
 const cut=label.lastIndexOf(':');
 const programmeRunId=cut>0?label.slice(0,cut):'';
 const inputGeneration=Number(label.slice(cut+1));
 if(!programmeRunId||!Number.isInteger(inputGeneration)||inputGeneration<0)throw failed('film_person_invalid');
 return {kind:'retry',programmeRunId,inputGeneration};
}
// AIR-953: inside a Producer pass the caller's chain (or retry) fence already travels with env and is asserted in every batch; it is never replaced.
function fencedEnv(env,run){return env?.producerFence?env:{...env,producerFence:fenceOf(run)};}

async function owedDigest(env,item){
 const sources=Array.isArray(item.sources)?item.sources:[item.source];
 if(sources.includes('discovery')){
  const planned=await discoveryYear(env,item.movie);
  return digestOf({kind:'film_facts',id:item.target,movie:item.movie,source:'discovery',year:planned});
 }
 return digestOf({kind:'film_facts',id:item.target,movie:item.movie,source:'watchlist',year:null});
}
async function discoveryYear(env,movie){
 const row=await one(database(env),"SELECT payload_json FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'",[movie]);
 let year=null;
 try{year=JSON.parse(row?.payload_json||'null').year;}catch{year=null;}
 if(!Number.isInteger(year))throw failed('film_person_precondition');
 return year;
}

function factsInput(id,at,planned,fence,ownerGuards=[],fenced=false){
 const guard=planned.source==='discovery'
  ?{sql:"EXISTS (SELECT 1 FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current' AND json_extract(payload_json,'$.year')=?)",params:[planned.movie,planned.year]}
  :{sql:'EXISTS (SELECT 1 FROM film_rated_admission WHERE film_id=? AND tmdb=? AND year=?)',params:[id,planned.movie,planned.year]};
 // Without a caller fence the retry-shaped generation guard is this module's own; with one, the batch already asserts it (a chain gate would be contradicted by PUBLISHED_STILL's no-active-chain clause).
 const guards=[...(fenced?[]:[{sql:PUBLISHED_STILL,params:[fence.programmeRunId,fence.inputGeneration,fence.programmeRunId]}]),guard,...ownerGuards];
 return {id,at,requireExisting:true,film:{contractVersion:1},metadata:{year:planned.year,updatedAt:at},guards};
}

// The original facts, once per request id. The published generation and the source year are asserted inside the
// writer batch. A digest that no longer matches the planned source does not write.
export async function writeOwedFacts(env,{run,row,at}){
 if(!run||!row||typeof at!=='string')throw failed('film_person_invalid');
 const fence=fenceOf(run);
 if((await publishedLabel(env))!==run.source_generation)return {state:'superseded'};
 const movie=row.unit_id.split(':').pop();
 const discovery=await one(database(env),"SELECT payload_json FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'",[movie]);
 let planned=null;
 if(discovery){
  let year=null;
  try{year=JSON.parse(discovery.payload_json).year;}catch{year=null;}
  if(!Number.isInteger(year))return {state:'owed',reason:'source_unavailable'};
  const bound=await digestOf({kind:'film_facts',id:row.unit_id,movie,source:'discovery',year});
  if(bound!==row.unit_digest)return {state:'owed',reason:'source_changed'};
  planned={source:'discovery',year,movie};
 }else{
  const rated=await one(database(env),'SELECT year FROM film_rated_admission WHERE film_id=? AND tmdb=?',[row.unit_id,movie]);
  const year=rated?.year;
  const opened=await digestOf({kind:'film_facts',id:row.unit_id,movie,source:'watchlist',year:null});
  const bound=Number.isInteger(year)?await digestOf({kind:'film_facts',id:row.unit_id,movie,source:'watchlist',year}):null;
  if(row.unit_digest!==opened&&row.unit_digest!==bound)return {state:'owed',reason:'source_unavailable'};
  if(!Number.isInteger(year))return {state:'owed',reason:'source_unavailable'};
  planned={source:'watchlist',year,movie};
 }
 const identity=await resolveSourceIdentitiesEach(env,['tmdb_'+movie]);
 if(!identity.ok)return {state:'owed',reason:'source_unavailable'};
 const answer=identity.byId.get('tmdb_'+movie);
 if(!answer||answer.refused||answer.target!==row.unit_id)return {state:'owed',reason:'owner'};
 const fenced=Boolean(env.producerFence);
 const input=factsInput(row.unit_id,at,planned,fence,answer.guards||[],fenced);
 const written=await applyFilmFacts(env,{origin:'epg',event:run.run_key+':'+row.unit_id,input,replan:async()=>factsInput(row.unit_id,at,planned,fence,answer.guards||[],fenced),now:()=>at});
 const fact={sql:'EXISTS (SELECT 1 FROM film_metadata WHERE film_id=? AND year=?)',params:[row.unit_id,planned.year]};
 return {...written,plannedYear:planned.year,witness:[...input.guards,fact]};
}

async function publishedLabel(env){
 const published=await readPublished(env);
 if(!published?.ready||typeof published.programmeRunId!=='string'||!published.programmeRunId)throw failed('published_epg_unavailable');
 return snapshotLabel(published.programmeRunId,published.generation);
}

export async function resumeOwedFacts(env,{run,now,at,commitStops=true}={}){
 if(!run||typeof now!=='string'||typeof at!=='string')throw failed('film_person_invalid');
 if((await publishedLabel(env))!==run.source_generation)return {state:'superseded',due:[],resumed:[],skipped:[],stopped:null};
 const due=[];
 let after=null;
 for(;;){
  const page=await dueResults(env,{now,origin:'epg',after});
  for(const row of page)if(row.run_key===run.run_key&&row.kind==='film_facts'&&row.code===OWED_CODE)due.push(row);
  if(page.length<DUE_LIMIT_MAX)break;
  const last=page[page.length-1];
  after={next_attempt_at:last.next_attempt_at,origin:last.origin,run_key:last.run_key,pass_no:last.pass_no,kind:last.kind,unit_id:last.unit_id};
 }
 const resumed=[];
 const skipped=[];
 for(const row of due){
  const movie=row.unit_id.split(':').pop();
  const owner=await trustedOwner(env,movie);
  if(owner!==row.unit_id){skipped.push(row.unit_id);continue;}
  let written;
  try{written=await writeOwedFacts(env,{run,row,at});}
  catch(error){
   if(SYSTEMIC.has(error?.code)){
    if(!commitStops)return {due:due.map(item=>item.unit_id),resumed,skipped,stopped:'systemic',code:error.code};
    const stopped=await commitStop(fencedEnv(env,run),{run,stoppedBy:'producer_storage',at});
    return {due:due.map(item=>item.unit_id),resumed,skipped,stopped:stopped.run?.pass_state??'stopped',code:error.code};
   }
   skipped.push(row.unit_id);
   continue;
  }
  if(written?.state==='owed'||written?.state==='superseded'){skipped.push(row.unit_id);continue;}
  if(written?.state!=='applied'&&written?.state!=='noop'){skipped.push(row.unit_id);continue;}
  if(written.state==='noop'){
   const stored=await one(database(env),'SELECT year FROM film_metadata WHERE film_id=?',[row.unit_id]);
   if(!stored||stored.year!==written.plannedYear){skipped.push(row.unit_id);continue;}
  }
  let settled;
  try{settled=await settleResult(fencedEnv(env,run),{row,state:'settled',settledBy:'applied',at,asserts:written.witness||[]});}
  catch(error){
   const again=await readResult(env,{origin:'epg',runKey:run.run_key,passNo:row.pass_no,kind:'film_facts',unitId:row.unit_id});
   if(again?.state==='settled'&&again.settled_by==='applied'){resumed.push(row.unit_id);continue;}
   if(error?.code==='film_person_held'||error?.code==='film_person_not_open'||error?.code==='film_person_fence'){skipped.push(row.unit_id);continue;}
   if(SYSTEMIC.has(error?.code)){
    if(!commitStops)return {due:due.map(item=>item.unit_id),resumed,skipped,stopped:'systemic',code:error.code};
    const stopped=await commitStop(fencedEnv(env,run),{run,stoppedBy:'producer_storage',at});
    return {due:due.map(item=>item.unit_id),resumed,skipped,stopped:stopped.run?.pass_state??'stopped',code:error.code};
   }
   skipped.push(row.unit_id);
   continue;
  }
  if(settled?.state!=='committed'){
   const again=await readResult(env,{origin:'epg',runKey:run.run_key,passNo:row.pass_no,kind:'film_facts',unitId:row.unit_id});
   if(again?.state==='settled'&&again.settled_by==='applied')resumed.push(row.unit_id);
   else skipped.push(row.unit_id);
   continue;
  }
  resumed.push(row.unit_id);
 }
 return {due:due.map(row=>row.unit_id),resumed,skipped,stopped:null};
}

export async function completeOwedPass(env,{run,at}={}){
 if(!run||typeof at!=='string')throw failed('film_person_invalid');
 const label=await publishedLabel(env);
 if(label!==run.source_generation)return {state:'superseded',witness:label,source:run.source_generation};
 const open=await liveRunFilmFactsCount(env,{runKey:run.run_key});
 if(open>0)return {state:'owed',open};
 try{return await commitPassComplete(fencedEnv(env,run),{run,openAtCompletion:0,at});}
 catch(error){
  if(error?.code==='producer_slice_commit_failed'||error?.code==='film_person_fence')return {state:'superseded',witness:await publishedLabel(env).catch(()=>null),source:run.source_generation};
  throw error;
 }
}
