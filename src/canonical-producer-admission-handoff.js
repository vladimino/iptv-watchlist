// AIR-949 / ADR 0241 decision 9, S8a, reworked by AIR-953 (S8b) and AIR-975 (ordinary-plan-to-owed, still inert). Nothing in the Worker
// imports this module, so the live Producer pass, Discovery sweep and film_facts writer are unchanged. requireExisting still refuses a
// missing Film before any receipt exists (src/canonical-producer-adapters.js). Live wiring and the EPG writer fence remain AIR-975 GO.
//
// Durable owed state is ONE thing: the open film_facts unit of the run, recorded in a Producer slice. The earlier synthetic pending
// film_admission receipt is gone: the ordinary receipt drain treats every pending epg receipt as a blocker and an unregistered operation as
// `operation_unregistered`, so such a receipt would stall the pass; it also owned no fact that the unit does not own (compute first).
//
// Selection is a keyset read that skips movies the run already holds a live unit for, so repeated passes advance through the eligible
// population instead of re-reading an unresolved prefix, and it reports whether the population was exhausted. A movie named by both the
// Watchlist and Discovery is one target. A Discovery movie is recovered through reconcileDiscoveryMovie. A Watchlist movie is not given a
// Discovery row: its owner is whatever the Watchlist writer persisted, and its year is film_rated_admission.year.
import {database,failed,many,one} from './film-person-authority.js';
import {movieOf,resolveSourceIdentitiesEach} from './canonical-producer-workflow.js';
import {LIVE_FILM_FACTS_UNIT_CLAUSE,commitPassComplete,commitSlice,commitStop,liveResult,liveRunFilmFactsCount,liveRunResults,readResult,settleResult} from './canonical-producer-store.js';
import {failureWrite} from './canonical-producer-run.js';
import {digestOf} from './canonical-receipts.js';
import {writerRoute} from './canonical-writer-route.js';
import {reconcileDiscoveryMovie} from './discovery-unified-admission.js';
import {applyFilmFacts} from './canonical-producer-adapters.js';
import {readAuthority as readPublished} from './published-epg.js';
import {snapshotLabel} from './canonical-producer-fence.js';

export const OWED_CODE='film_person_precondition';
export const OWED_LIVE_PAGE=50;
const OWED_YEAR_MIN=1850,OWED_YEAR_MAX=2200;
const boundYear=year=>Number.isInteger(year)&&year>=OWED_YEAR_MIN&&year<=OWED_YEAR_MAX;
// A held, not-open, fenced or unavailable route is systemic for every operation. `producer_cas_lost` and `producer_not_owner` are systemic for the run-level commits of the stage;
// on a unit settlement a failed `cas` is also how a failed source/owner witness reads, which is unit-scoped, so the resume does not take it as systemic.
const ROUTE_SYSTEMIC=new Set(['film_person_unavailable','film_person_held','film_person_not_open','film_person_fence']);
export const SYSTEMIC=new Set([...ROUTE_SYSTEMIC,'producer_cas_lost','producer_not_owner']);
export const DISCOVERY_OWED_SQL="SELECT a.tmdb_id AS tmdb_id FROM discovery_admission a WHERE a.media_kind='movie' AND a.state='current' AND a.canonical_identity='tmdb:'||a.tmdb_id AND a.tmdb_id>? AND NOT EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id='film:'||'tmdb:'||a.tmdb_id) ORDER BY a.tmdb_id LIMIT ?";
const LIVE_UNIT_CLAUSE=LIVE_FILM_FACTS_UNIT_CLAUSE;
const PUBLISHED_STILL="EXISTS (SELECT 1 FROM published_epg_authority a WHERE a.id=1 AND a.mode='d1' AND a.cutover='open' AND a.programme_run_id=? AND a.generation=?) AND NOT EXISTS (SELECT 1 FROM canonical_producer_chain WHERE programme_run_id=? AND owner_state IN ('pending','active'))";

function targetOf(movie){return 'film:'+'tmdb:'+movie;}

async function trustedOwner(env,movie){
 const row=await one(database(env),"SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0",[movie]);
 return row?.film_id??null;
}

// The Watchlist keys that can still be owed, computed once per stage call with ONE read: keys that are not movie references, keys the run already holds a unit for and movies
// that already have an owner or a Film are dropped here, so an owned or unresolved prefix costs no page of its own.
export async function watchCandidates(env,{listed=[],liveTargets=null}={}){
 if(!Array.isArray(listed))throw failed('film_person_invalid');
 const ordered=[...new Set(listed.map(id=>String(id)))].sort();
 const live=liveTargets instanceof Set?liveTargets:null;
 const movies=[];
 for(const id of ordered){const movie=movieOf(id);if(movie!==null&&!(live&&live.has(targetOf(movie))))movies.push(movie);}
 const owned=new Set();
 if(movies.length){
  const json=JSON.stringify([...new Set(movies)]);
  // Every class the identity resolution would refuse or skip is excluded here by SQL, so a refused prefix cannot consume selection pages: any tmdb claim row of any trust (an owner, or an
  // untrusted/conflicting claim), an existing minting Film, and a redirected minting spelling.
  for(const row of await many(database(env),"SELECT value FROM film_external_id WHERE scheme='tmdb' AND value IN (SELECT value FROM json_each(?))",[json]))owned.add(String(row.value));
  for(const row of await many(database(env),"SELECT id FROM film WHERE id IN (SELECT 'film:'||'tmdb:'||value FROM json_each(?))",[json]))owned.add(String(row.id).split(':').pop());
  for(const row of await many(database(env),"SELECT from_id FROM film_redirect WHERE from_id IN (SELECT 'film:'||'tmdb:'||value FROM json_each(?))",[json]))owned.add(String(row.from_id).split(':').pop());
 }
 return ordered.filter(id=>{const movie=movieOf(id);return movie!==null&&!owned.has(movie)&&!(live&&live.has(targetOf(movie)));});
}

// Returns {items, watchAfter, discoveryAfter, exhausted}. `exhausted` is true only when neither source filled its page, so no eligible, still-unowned
// movie lies beyond what this call read. `runKey` + `liveTargets` drop the movies this run already holds a live unit for, BEFORE the page is cut.
export async function selectOwedAdmission(env,{listed=[],limit=50,afterListed='',afterDiscovery='',runKey=null,liveTargets=null}={}){
 if(!Array.isArray(listed)||!Number.isInteger(limit)||limit<1||limit>200||typeof afterListed!=='string'||typeof afterDiscovery!=='string')throw failed('film_person_invalid');
 const ordered=[...new Set(listed.map(id=>String(id)))].sort();
 const live=liveTargets instanceof Set?liveTargets:null;
 const page=ordered.filter(id=>{
  if(id<=afterListed)return false;
  if(!live)return true;
  const movie=movieOf(id);
  return movie===null||!live.has(targetOf(movie));
 }).slice(0,limit);
 const identity=await resolveSourceIdentitiesEach(env,page);
 if(!identity.ok)throw failed(identity.code||'producer_identity_unreadable');
 const watch=[];
 for(const id of page){
  const movie=movieOf(id);
  const answer=identity.byId.get(id);
  if(movie===null||!answer||answer.refused||answer.target!==targetOf(movie))continue;
  watch.push({source:'watchlist',raw:id,movie,target:targetOf(movie)});
 }
 const discoveryRows=runKey===null
  ?await many(database(env),DISCOVERY_OWED_SQL,[afterDiscovery,limit])
  :await many(database(env),DISCOVERY_OWED_SQL.replace(' ORDER BY',LIVE_UNIT_CLAUSE+' ORDER BY'),[afterDiscovery,runKey,limit]);
 const discovery=discoveryRows.map(row=>({source:'discovery',raw:'tmdb_'+row.tmdb_id,movie:String(row.tmdb_id),target:targetOf(String(row.tmdb_id))}));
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
  exhausted:page.length<limit&&discoveryRows.length<limit,
 };
}

// One slice: the open film_facts units, nothing else. A second call for a unit the run already holds only bumps its attempt. No Film is written here.
// The pass cursor is the plan's own position: an owed unit is not a plan entry, so a run that already has a cursor keeps it; only a run with no cursor
// (an empty plan) is given the owed target, which `resumeIndex` ignores for an empty plan.
export async function handoffOwed(env,{run,fingerprint,items,at}={}){
 if(!run||typeof fingerprint!=='string'||!Array.isArray(items)||!items.length||typeof at!=='string')throw failed('film_person_invalid');
 const route=await writerRoute(env);
 if(route.writer!=='canonical')return {state:'skipped'};
 const recorded=[];
 const writes=[];
 for(const item of items){
  const unitDigest=await owedDigest(env,item);
  recorded.push({...item,unitDigest});
  const live=await liveResult(env,{origin:'epg',runKey:run.run_key,kind:'film_facts',unitId:item.target});
  // The result PK is (origin, run_key, pass_no, kind, unit_id). A same-pass digest change (ordinary plan → owed) cannot insert under the superseded row's key; the new row takes the next pass_no, as a plan-replay source_changed write does.
  const passNo=live&&live.unit_digest!==unitDigest?live.pass_no+1:run.pass_no;
  writes.push(failureWrite(live,{origin:'epg',runKey:run.run_key,passNo,fingerprint,unit:{kind:'film_facts',id:item.target,digest:unitDigest},state:'open',code:OWED_CODE,at}));
 }
 const kept=typeof run.cursor_kind==='string'&&typeof run.cursor_id==='string'?{cursor_kind:run.cursor_kind,cursor_id:run.cursor_id}:{cursor_kind:'film_facts',cursor_id:recorded[recorded.length-1].target};
 const slice=await commitSlice(fencedEnv(env,run),{run,next:kept,writes,counts:{failed:recorded.length},at});
 return {receipts:recorded,items:recorded,run:slice.run};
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

function fenceOf(run){
 const label=String(run?.source_generation||'');
 const cut=label.lastIndexOf(':');
 const programmeRunId=cut>0?label.slice(0,cut):'';
 const inputGeneration=Number(label.slice(cut+1));
 if(!programmeRunId||!Number.isInteger(inputGeneration)||inputGeneration<0)throw failed('film_person_invalid');
 return {kind:'retry',programmeRunId,inputGeneration};
}
// Inside a Producer pass the caller's chain (or retry) fence already travels with env and is asserted in every batch; it is never replaced.
function fencedEnv(env,run){return env?.producerFence?env:{...env,producerFence:fenceOf(run)};}

const discoveryPayload=async(env,movie)=>one(database(env),"SELECT payload_json FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state='current'",[movie]);
// A year outside the recoverable range is not a verified year: it is recorded as no year (owed, source_unavailable) and never bound, so every bound value is recognisable.
function yearOf(payload){
 try{const year=JSON.parse(payload||'null').year;return Number.isInteger(year)&&year>=OWED_YEAR_MIN&&year<=OWED_YEAR_MAX?year:null;}catch{return null;}
}
async function ownerDigests(id,movie,source,year){
 return digestOf({kind:'film_facts',id,movie,source,year});
}
// A Discovery movie whose payload has no verified year is still recorded (year null): it is owed, visible as open coverage, and resolves when the year appears.
async function owedDigest(env,item){
 const sources=Array.isArray(item.sources)?item.sources:[item.source];
 if(sources.includes('discovery'))return ownerDigests(item.target,item.movie,'discovery',yearOf((await discoveryPayload(env,item.movie))?.payload_json));
 return ownerDigests(item.target,item.movie,'watchlist',null);
}

// Exact owed provenance, without a code or table of its own: a film_facts unit of a TMDB movie target whose digest is one that THIS module binds for that
// target (opened with no year, or bound to the Discovery payload year / the verified rated year as read now). A plain EPG plan unit has the filmFactsDigest shape and never matches.
const OWED_SHAPE=row=>Boolean(row)&&row.kind==='film_facts'&&row.code===OWED_CODE&&row.retry_owner==='unit'&&/^film:tmdb:\d+$/.test(String(row.unit_id));
export const owedShape=OWED_SHAPE;
// The source family a unit's digest binds ('discovery' | 'watchlist'), or null when it is not an owed unit. It comes from the IMMUTABLE digest, never from whether a source row exists now.
export async function owedSourceOf(env,row){
 if(!row||row.kind!=='film_facts'||row.code!==OWED_CODE||row.retry_owner!=='unit')return null;
 const match=/^film:tmdb:(\d+)$/.exec(String(row.unit_id));
 if(!match)return null;
 const movie=match[1];
 if(row.unit_digest===await ownerDigests(row.unit_id,movie,'discovery',null))return 'discovery';
 if(row.unit_digest===await ownerDigests(row.unit_id,movie,'watchlist',null))return 'watchlist';
 const year=yearOf((await discoveryPayload(env,movie))?.payload_json);
 if(year!==null&&row.unit_digest===await ownerDigests(row.unit_id,movie,'discovery',year))return 'discovery';
 const rated=await one(database(env),'SELECT year FROM film_rated_admission WHERE film_id=? AND tmdb=?',[row.unit_id,movie]);
 if(boundYear(rated?.year)&&row.unit_digest===await ownerDigests(row.unit_id,movie,'watchlist',rated.year))return 'watchlist';
 // The source may have changed or vanished since the unit was opened: the obligation must not depend on it. The bound year is recovered from the digest itself
 // (a bounded year range per source), so provenance stays exact and immutable; the writer and the settlement then validate the CURRENT source against this unit.
 for(const source of ['discovery','watchlist'])for(let candidate=OWED_YEAR_MIN;candidate<=OWED_YEAR_MAX;candidate++){
  if(row.unit_digest===await ownerDigests(row.unit_id,movie,source,candidate))return source;
 }
 return null;
}
export async function isOwedUnit(env,row){return (await owedSourceOf(env,row))!==null;}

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
 const discovery=await discoveryPayload(env,movie);
 let planned=null;
 if(discovery){
  const year=yearOf(discovery.payload_json);
  if(year===null)return {state:'owed',reason:'source_unavailable'};
  const opened=await ownerDigests(row.unit_id,movie,'discovery',null);
  const bound=await ownerDigests(row.unit_id,movie,'discovery',year);
  if(row.unit_digest!==opened&&row.unit_digest!==bound)return {state:'owed',reason:'source_changed'};
  planned={source:'discovery',year,movie};
 }else{
  const rated=await one(database(env),'SELECT year FROM film_rated_admission WHERE film_id=? AND tmdb=?',[row.unit_id,movie]);
  const year=rated?.year;
  const opened=await ownerDigests(row.unit_id,movie,'watchlist',null);
  const bound=boundYear(year)?await ownerDigests(row.unit_id,movie,'watchlist',year):null;
  if(row.unit_digest!==opened&&row.unit_digest!==bound)return {state:'owed',reason:'source_unavailable'};
  if(!boundYear(year))return {state:'owed',reason:'source_unavailable'};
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
export {publishedLabel};

// Every live owed unit of THIS run, paged to the end (other runs' rows are never read). Readiness is the trusted owner (compute first), not a backoff clock.
// `at` is a string or a function that returns the real time of each write. `admit(op,detail)` and `expired()` are the caller's meter and deadline: when either
// says no, the call ends `partial` at a durable boundary (nothing is half-written) and the next call resumes from the same live units.
// A systemic code (including a held, not-open or fenced route during settlement) is never a per-film skip: it stops the pass (or, with commitStops false, is returned).
export async function resumeOwedFacts(env,{run,at,commitStops=true,admit,expired,classify}={}){
 if(!run||(typeof at!=='string'&&typeof at!=='function'))throw failed('film_person_invalid');
 const stamp=()=>typeof at==='function'?at():at;
 if((await publishedLabel(env))!==run.source_generation)return {state:'superseded',due:[],resumed:[],skipped:[],stopped:null,partial:false};
 const resumed=[],skipped=[],seen=[];
 let partial=null;
 const stop=async code=>{
  if(!commitStops)return {due:seen,resumed,skipped,stopped:'systemic',code,partial:false};
  // A stop the held or fenced route refuses is reported, not thrown: the units stay open and the next call resumes.
  const stopped=await commitStop(fencedEnv(env,run),{run,stoppedBy:'producer_storage',at:stamp()}).catch(()=>null);
  return {due:seen,resumed,skipped,stopped:stopped?.run?.pass_state??'stop_unrecorded',code,partial:false};
 };
 let after=null;
 scan:for(;;){
  if(typeof expired==='function'&&expired()){partial='deadline';break;}
  if(typeof admit==='function'&&admit('sweep_read')===false){partial='budget';break;}
  const page=await liveRunResults(env,{origin:'epg',runKey:run.run_key,after,limit:OWED_LIVE_PAGE});
  for(const row of page){
   after={pass_no:row.pass_no,kind:row.kind,unit_id:row.unit_id};
   const owedAnswer=typeof classify==='function'?await classify(row):await isOwedUnit(env,row);
   if(owedAnswer===null){partial='budget';break scan;}
   if(!owedAnswer)continue;
   seen.push(row.unit_id);
   const movie=row.unit_id.split(':').pop();
   // Every effect of this unit (admission recovery included) is admitted against the deadline, lease and budget BEFORE it starts.
   if(typeof expired==='function'&&expired()){partial='deadline';break scan;}
   if(typeof admit==='function'&&admit('unit',{kind:'film_facts',credits:0})===false){partial='budget';break scan;}
   if((await trustedOwner(env,movie))!==row.unit_id){
    // A unit recorded by an earlier call whose admission never ran (stop, crash, lost reply) is recovered here, through the same admission owner.
    try{await recoverOwedAdmission(env,{movie,target:row.unit_id,sources:['discovery']},{now:stamp()});}
    catch(error){if(ROUTE_SYSTEMIC.has(error?.code))return stop(error.code);}
    if((await trustedOwner(env,movie))!==row.unit_id){skipped.push(row.unit_id);continue;}
   }
   let written;
   try{written=await writeOwedFacts(env,{run,row,at:stamp()});}
   catch(error){
    if(ROUTE_SYSTEMIC.has(error?.code))return stop(error.code);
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
   try{settled=await settleResult(fencedEnv(env,run),{row,state:'settled',settledBy:'applied',at:stamp(),asserts:written.witness||[]});}
   catch(error){
    const again=await readResult(env,{origin:'epg',runKey:run.run_key,passNo:row.pass_no,kind:'film_facts',unitId:row.unit_id}).catch(()=>null);
    if(again?.state==='settled'&&again.settled_by==='applied'){resumed.push(row.unit_id);continue;}
    if(ROUTE_SYSTEMIC.has(error?.code))return stop(error.code);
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
  if(page.length<OWED_LIVE_PAGE)break;
 }
 return {due:seen,resumed,skipped,stopped:null,partial:partial!==null,...(partial?{reason:partial}:{})};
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
