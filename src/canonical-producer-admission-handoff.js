// AIR-949 / ADR 0241 decision 9, S8a. INERT. Nothing in the Worker imports this module, so the live Producer
// pass, Discovery sweep and film_facts writer are unchanged. requireExisting still refuses a missing Film
// before any receipt exists (src/canonical-producer-adapters.js). This module is the offline proof that an
// owed admission can be selected and kept without creating a Film.
//
// Selection is an indexed read of eligible verified source facts: a listed Watchlist id that identity
// resolution answers as an unclaimed movie, and a current Discovery movie admission with no trusted owner
// and no Film row. An unresolved raw lid, a Film that already has an owner (including a TMDB-only Film),
// and an owned Film that is only missing child rows are not selected. There is no reverse lookup.
//
// The owed unit is stored with the existing pieces: a film_admission receipt (the admission coordinator's
// retry, same request id, film_person_precondition, nothing written) and an open film_facts unit result
// whose retry owner is the unit, so the Producer's existing due selection returns it. After the Film
// exists, resume applies the caller's original facts once and settles that row. A pass is not completed
// while a live film_facts unit remains.
import {database,failed,many,one} from './film-person-authority.js';
import {movieOf,resolveSourceIdentitiesEach} from './canonical-producer-workflow.js';
import {commitPassComplete,commitSlice,dueResults,liveMembershipCount,liveResult,settleResult} from './canonical-producer-store.js';
import {failureWrite} from './canonical-producer-run.js';
import {digestOf,receiptedWrite,requestIdOf} from './canonical-receipts.js';

export const OWED_CODE='film_person_precondition';
const MINT="'film:'||'tmdb:'||";
export const DISCOVERY_OWED_SQL='SELECT a.tmdb_id AS tmdb_id FROM discovery_admission a INDEXED BY discovery_admission_identity WHERE a.media_kind=\'movie\' AND a.state=\'current\' AND a.canonical_identity=\'tmdb:\'||a.tmdb_id AND NOT EXISTS (SELECT 1 FROM film_external_id e INDEXED BY film_external_id_by_scheme_value WHERE e.scheme=\'tmdb\' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id='+MINT+'a.tmdb_id) ORDER BY a.tmdb_id LIMIT ?';

function targetOf(movie){return 'film:'+'tmdb:'+movie;}

export async function selectOwedAdmission(env,{listed=[],limit=50}={}){
 if(!Array.isArray(listed)||!Number.isInteger(limit)||limit<1||limit>200)throw failed('film_person_invalid');
 const identity=await resolveSourceIdentitiesEach(env,listed.map(id=>String(id)));
 if(!identity.ok)throw failed(identity.code||'producer_identity_unreadable');
 const watch=[];
 for(const raw of listed){
  const id=String(raw);
  const movie=movieOf(id);
  const answer=identity.byId.get(id);
  if(movie===null||!answer||answer.refused||answer.target!==targetOf(movie))continue;
  watch.push({source:'watchlist',raw:id,movie,target:targetOf(movie)});
 }
 const db=database(env);
 const discovery=(await many(db,DISCOVERY_OWED_SQL,[limit])).map(row=>({source:'discovery',raw:'tmdb_'+row.tmdb_id,movie:String(row.tmdb_id),target:targetOf(String(row.tmdb_id))}));
 const items=[...watch,...discovery];
 const owned=new Set();
 if(items.length){
  const ids=JSON.stringify([...new Set(items.map(item=>item.target))]);
  for(const row of await many(db,'SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))',[ids]))owned.add(row.id);
  const movies=JSON.stringify([...new Set(items.map(item=>item.movie))]);
  for(const row of await many(db,"SELECT value FROM film_external_id INDEXED BY film_external_id_by_scheme_value WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND value IN (SELECT value FROM json_each(?))",[movies]))owned.add(targetOf(String(row.value)));
 }
 const keep=item=>!owned.has(item.target);
 return {watchlist:watch.filter(keep).slice(0,limit),discovery:discovery.filter(keep)};
}

async function oweReceipt(env,item,at){
 const origin=item.source==='discovery'?'discovery':'epg';
 const requestId=await requestIdOf({origin,operation:'film_admission',source:{target:item.target,movie:item.movie}});
 const digest=await digestOf({owed:'film_admission',target:item.target,movie:item.movie});
 try{
  await receiptedWrite(env,{requestId,operation:'film_admission',origin,target:{kind:'film',id:item.target},expectedRevision:0,digest,now:()=>at},{
   atomic:true,
   readback:async()=>({digest:null,revision:0}),
   revalidate:async()=>'proceed',
   run:async()=>{throw failed(OWED_CODE);},
  });
 }catch(error){if(error?.code!==OWED_CODE)throw error;}
 return {requestId,digest,origin};
}

// Records one receipt per owed item, then one slice of open film_facts units. A second call keeps the same
// request ids and the same live unit rows. No Film row is written.
export async function handoffOwed(env,{run,fingerprint,items,at}={}){
 if(!run||typeof fingerprint!=='string'||!Array.isArray(items)||!items.length||typeof at!=='string')throw failed('film_person_invalid');
 const recorded=[];
 for(const item of items){
  const receipt=await oweReceipt(env,item,at);
  const unitDigest=await digestOf({kind:'film_facts',id:item.target,movie:item.movie});
  recorded.push({...item,unitDigest,...receipt});
 }
 const writes=[];
 for(const item of recorded){
  const live=await liveResult(env,{origin:'epg',runKey:run.run_key,kind:'film_facts',unitId:item.target});
  writes.push(failureWrite(live,{origin:'epg',runKey:run.run_key,passNo:run.pass_no,fingerprint,unit:{kind:'film_facts',id:item.target,digest:item.unitDigest},state:'open',code:OWED_CODE,at}));
 }
 const slice=await commitSlice(env,{run,next:{cursor_kind:'film_facts',cursor_id:recorded[recorded.length-1].target},writes,counts:{failed:recorded.length},at});
 return {receipts:recorded,run:slice.run};
}

// The Producer due selection of this generation. A unit whose Film now exists is handed to `apply` once and settled.
// A missing Film stays due. `apply` is the caller's original film_facts write; this module does not mint a Film.
export async function resumeOwedFacts(env,{now,at,apply}={}){
 if(typeof now!=='string'||typeof at!=='string'||typeof apply!=='function')throw failed('film_person_invalid');
 const due=await dueResults(env,{now,origin:'epg'});
 const owed=due.filter(row=>row.kind==='film_facts'&&row.code===OWED_CODE);
 const resumed=[];
 for(const row of owed){
  const film=await one(database(env),'SELECT id FROM film WHERE id=?',[row.unit_id]);
  if(!film)continue;
  await apply(row);
  await settleResult(env,{row,state:'settled',settledBy:'applied',at});
  resumed.push(row.unit_id);
 }
 return {due:owed.map(row=>row.unit_id),resumed};
}

// A pass is not reported complete while a live film_facts unit is outstanding. The count passed to the existing
// completion is the live count, and only a zero count completes.
export async function completeOwedPass(env,{run,at}={}){
 const open=await liveMembershipCount(env);
 if(open>0)return {state:'owed',open};
 return commitPassComplete(env,{run,openAtCompletion:0,at});
}
