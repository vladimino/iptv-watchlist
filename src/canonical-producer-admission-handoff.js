// AIR-949 / ADR 0241 decision 9, S8a. INERT. Nothing in the Worker imports this module, so the live Producer
// pass, Discovery sweep and film_facts writer are unchanged. requireExisting still refuses a missing Film
// before any receipt exists (src/canonical-producer-adapters.js).
//
// Selection is a keyset read. A full page of still-unowned movies advances the cursor, so the next call
// reads the following page. A movie named by both the Watchlist and Discovery is one target.
//
// The handoff is one Producer slice: the open film_facts unit and its film_admission receipt commit together
// or not at all. The receipt does not hold `admission:tmdb:<n>`. Recovery admits through reconcileDiscoveryMovie.
// When that movie's trusted owner is the unit target, the synthetic receipt is abandoned
// (`settled_by_film_admission`) and the original facts are written by applyFilmFacts, which is idempotent.
// A pass completes only for its own run, and only while the caller's generation witness still names that run.
import {database,failed,many,one} from './film-person-authority.js';
import {movieOf,resolveSourceIdentitiesEach} from './canonical-producer-workflow.js';
import {commitPassComplete,commitSlice,commitStop,dueResults,liveResult,settleResult} from './canonical-producer-store.js';
import {failureWrite} from './canonical-producer-run.js';
import {digestOf,receiptedWrite,requestIdOf,RETRY_POLICY} from './canonical-receipts.js';
import {writerRoute} from './canonical-writer-route.js';
import {reconcileDiscoveryMovie} from './discovery-unified-admission.js';
import {applyFilmFacts} from './canonical-producer-adapters.js';

export const OWED_CODE='film_person_precondition';
export const SETTLED_BY_ADMISSION='settled_by_film_admission';
const LIVE="'open','refused_permanent','refused_recoverable'";
const SYSTEMIC=new Set(['film_person_unavailable','film_person_held','film_person_not_open','film_person_fence']);
export const DISCOVERY_OWED_SQL="SELECT a.tmdb_id AS tmdb_id FROM discovery_admission a WHERE a.media_kind='movie' AND a.state='current' AND a.canonical_identity='tmdb:'||a.tmdb_id AND a.tmdb_id>? AND NOT EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id='film:'||'tmdb:'||a.tmdb_id) ORDER BY a.tmdb_id LIMIT ?";
const RECEIPT_INSERT='INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)';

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
  const unitDigest=await digestOf({kind:'film_facts',id:item.target,movie:item.movie});
  recorded.push({...item,unitDigest,requestId:receipt.requestId,digest:receipt.digest});
  const existing=await one(database(env),'SELECT request_id FROM canonical_write_receipt WHERE request_id=?',[receipt.requestId]);
  if(!existing)alongside.push(receipt.statement);
 }
 const writes=[];
 for(const item of recorded){
  const live=await liveResult(env,{origin:'epg',runKey:run.run_key,kind:'film_facts',unitId:item.target});
  writes.push(failureWrite(live,{origin:'epg',runKey:run.run_key,passNo:run.pass_no,fingerprint,unit:{kind:'film_facts',id:item.target,digest:item.unitDigest},state:'open',code:OWED_CODE,at}));
 }
 const slice=await commitSlice(env,{run,next:{cursor_kind:'film_facts',cursor_id:recorded[recorded.length-1].target},writes,counts:{failed:recorded.length},at,alongside});
 return {receipts:recorded,run:slice.run};
}

// The real Discovery admission of one owed movie. A lost reply is the same call again: `present`, one Film.
export async function recoverOwedAdmission(env,item,{now}={}){
 if(!item||typeof item.movie!=='string')throw failed('film_person_invalid');
 return reconcileDiscoveryMovie(env,item.movie,now!==undefined?{now}:{});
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

function factsInput(id,at){
 return {id,at,requireExisting:true,film:{contractVersion:1},metadata:{year:1999,updatedAt:at}};
}

// The original facts, once per request id. A lost reply calls this again and the receipted writer does not apply them twice.
export async function writeOwedFacts(env,{run,row,at}){
 if(!run||!row||typeof at!=='string')throw failed('film_person_invalid');
 const input=factsInput(row.unit_id,at);
 return applyFilmFacts(env,{origin:'epg',event:run.run_key+':'+row.unit_id,input,replan:async()=>factsInput(row.unit_id,at),now:()=>at});
}

export async function resumeOwedFacts(env,{run,now,at}={}){
 if(!run||typeof now!=='string'||typeof at!=='string')throw failed('film_person_invalid');
 const due=(await dueResults(env,{now,origin:'epg'})).filter(row=>row.run_key===run.run_key&&row.kind==='film_facts'&&row.code===OWED_CODE);
 const resumed=[];
 const skipped=[];
 for(const row of due){
  const movie=row.unit_id.split(':').pop();
  const owner=await trustedOwner(env,movie);
  if(owner!==row.unit_id){skipped.push(row.unit_id);continue;}
  try{await writeOwedFacts(env,{run,row,at});}
  catch(error){
   if(SYSTEMIC.has(error?.code)){
    const stopped=await commitStop(env,{run,stoppedBy:'producer_storage',at});
    return {due:due.map(item=>item.unit_id),resumed,skipped,stopped:stopped.run?.pass_state??'stopped',code:error.code};
   }
   skipped.push(row.unit_id);
   continue;
  }
  await settleResult(env,{row,state:'settled',settledBy:'applied',at});
  resumed.push(row.unit_id);
 }
 return {due:due.map(row=>row.unit_id),resumed,skipped,stopped:null};
}

export async function completeOwedPass(env,{run,at,witness}={}){
 if(!run||typeof at!=='string'||typeof witness!=='string')throw failed('film_person_invalid');
 if(witness!==run.source_generation)return {state:'superseded',witness,source:run.source_generation};
 const open=Number((await one(database(env),"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE origin='epg' AND run_key=? AND kind='film_facts' AND state IN ("+LIVE+")",[run.run_key]))?.n??0);
 if(open>0)return {state:'owed',open};
 return commitPassComplete(env,{run,openAtCompletion:0,at});
}
