// AIR-953 / ADR 0241 decision 9, S8b, remaining inert work AIR-975. INERT. Nothing in the Worker imports this module: `runProducerWorkflow` does not pass
// `owedAdmission`, so the live Producer pass, the Discovery sweep and the EPG film_facts writer are unchanged. Activation is the single live wiring of
// `composeOwedPass` / `owedRetryBindings` into `runProducerWorkflow` and `retryEpgProducerResultsFenced`, under its own GO. The ordinary-plan-to-owed adoption
// is the S8b integration gap: a live ordinary `film_facts` refusal `film_person_precondition` for a listed eligible ownerless movie becomes the durable owed
// unit. It is a no-op until a caller passes the gate (tests do; production does not).
//
// It reuses the accepted S8a mechanism (src/canonical-producer-admission-handoff.js) and adds no queue, table, receipt, flag or authority. The durable owed state
// is the open `film_facts` unit of the run (recorded in a Producer slice, fenced, CAS-protected, counted by the coverage that gates `current`). A stage call:
//   1. loads the movies the run already holds a live unit for, so a repeated call never re-reads an unresolved prefix (the units ARE the continuation);
//   2. selects the still-unowned eligible movies page by page and hands them off in slices that fit the store's statement cap, recovering each admission
//      through its existing owner, movie by movie;
//   3. resumes every live owed unit of this run: the original facts with requireExisting:true, settled only after the write.
// It returns `{yield:true}` (budget or deadline) unless the eligible population was EXHAUSTED by a selection read that did not fill its pages and every live
// owed unit was visited. The pass therefore never claims completion past an unscanned tail; an owed unit that stays open is counted as open coverage.
// Every write is stamped with the caller's real clock. Whatever the stage committed is returned as the acknowledged run, also on stop and yield.
import {database,failed,many} from './film-person-authority.js';
import {earlierLiveResults,liveRunResults,readRun,settleResult,successorCoverageGuard} from './canonical-producer-store.js';
import {movieOf,drainEpgReceipts} from './canonical-producer-workflow.js';
import {SYSTEMIC,OWED_CODE,OWED_LIVE_PAGE,owedShape,owedSourceOf,selectOwedAdmission,watchCandidates,handoffOwed,recoverOwedAdmission,resumeOwedFacts} from './canonical-producer-admission-handoff.js';

export const OWED_PAGE_LIMIT=50;
export const OWED_MAX_PAGES=40;
// The store bounds one slice at SLICE_STATEMENT_CAP (48) statements, four of them fixed; one owed movie costs at most two (the unit result, and the bump of one that
// already exists). A selection page is handed off in chunks of OWED_HANDOFF_CHUNK, one Producer slice each.
export const OWED_HANDOFF_CHUNK=10;
const UNIT_COST={kind:'film_facts',credits:0};

// The driver's `left_plan` sweeps (same run and earlier runs), the transfer of earlier-generation units and the resume all classify a unit with ONE shared classifier. A cheap shape
// check rejects every ordinary unit without a read or a hash; only a unit of the owed shape is classified, once per pass (memoized), and each classification is admitted against the
// caller's meter. Returns the source kind ('discovery'|'watchlist') of an owed unit, false, or null when the meter refused (the caller then yields or keeps the unit): a failed or refused classification never authorizes disposal.
export function owedClassifier(env,{admit}={}){
 const memo=new Map();
 return async row=>{
  if(!owedShape(row))return false;
  const key=row.unit_id+'|'+row.unit_digest;
  if(memo.has(key))return memo.get(key);
  if(typeof admit==='function'&&admit('sweep_read')===false)return null;
  const answer=(await owedSourceOf(env,row))??false;
  memo.set(key,answer);
  return answer;
 };
}
// The `retainOwn` predicate of the pass. A refused classification THROWS so the driver keeps the unit.
export function retainOwedUnit(env,{admit,classify}={}){
 const classifier=classify??owedClassifier(env,{admit});
 return async row=>{
  const answer=await classifier(row);
  if(answer===null)throw failed('film_person_unavailable');
  return answer!==false;
 };
}

async function latest(env,run){
 try{
  const fresh=await readRun(env,{origin:'epg',runKey:run.run_key});
  return fresh&&fresh.revision>=run.revision?fresh:run;
 }catch{return run;}
}

// An ordinary plan `film_facts` unit refused `film_person_precondition` for a listed, eligible, ownerless movie is the same obligation as an owed
// handoff (same target, same ledger). The S8b stage treated every live film_facts target as already covered and the resume classifier only
// recognises the owed digest, so that unit was lost. Adopt it in place via the existing handoff (different digest → `source_changed` + owed insert).
// A Film that already exists, a non-precondition failure, an unresolved raw id, an EPG-only ownerless movie and a non-TMDB target stay out.
async function adoptOrdinaryPrecondition({env,run,listed,rows,classify,expired,budget,now,commit}){
 const pending=[];
 for(const row of rows){
  if(row.kind!=='film_facts'||row.code!==OWED_CODE)continue;
  const owed=await classify(row);
  if(owed===null)return {yield:true};
  if(owed)continue;
  const match=/^film:tmdb:(\d+)$/.exec(String(row.unit_id));
  if(!match)continue;
  pending.push({target:row.unit_id,movie:match[1]});
 }
 if(!pending.length)return {};
 if(expired())return {yield:true,deadline:true};
 if(!budget('sweep_read'))return {yield:true};
 const candidates=await watchCandidates(env,{listed});
 const listedMovies=new Set();
 for(const id of candidates){const movie=movieOf(id);if(movie!==null)listedMovies.add(movie);}
 const discovery=new Set();
 const json=JSON.stringify([...new Set(pending.map(item=>item.movie))]);
 for(const row of await many(database(env),"SELECT a.tmdb_id AS tmdb_id FROM discovery_admission a WHERE a.media_kind='movie' AND a.state='current' AND a.canonical_identity='tmdb:'||a.tmdb_id AND a.tmdb_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb_id AND e.trusted=1 AND e.conflicting=0) AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id='film:'||'tmdb:'||a.tmdb_id)",[json])){
  discovery.add(String(row.tmdb_id));
 }
 const items=[];
 for(const item of pending){
  const sources=[];
  if(listedMovies.has(item.movie))sources.push('watchlist');
  if(discovery.has(item.movie))sources.push('discovery');
  if(!sources.length)continue;
  items.push({target:item.target,movie:item.movie,source:sources[0],sources});
 }
 const converted=[];
 for(let i=0;i<items.length;i+=OWED_HANDOFF_CHUNK){
  if(expired())return {yield:true,deadline:true,items:converted};
  const chunk=[];
  for(const item of items.slice(i,i+OWED_HANDOFF_CHUNK)){if(!budget('unit',UNIT_COST))break;chunk.push(item);}
  if(!chunk.length)return {yield:true,items:converted};
  const done=await handoffOwed(env,{run,fingerprint:run.fingerprint,items:chunk,at:now()});
  if(done.state==='skipped')return {stop:'film_person_not_open',items:converted};
  run=done.run;commit(run);
  for(const item of chunk){
   converted.push(item);
   if(expired())return {yield:true,deadline:true,items:converted};
   if(!budget('unit',UNIT_COST))return {yield:true,items:converted};
   try{await recoverOwedAdmission(env,item,{now:now()});}
   catch(error){if(SYSTEMIC.has(error?.code))return {stop:error.code,items:converted};}
  }
  if(chunk.length<Math.min(OWED_HANDOFF_CHUNK,items.length-i))return {yield:true,items:converted};
 }
 return {items:converted};
}


// Moves earlier-generation owed units that the current plan does not cover into THIS run. Only a run PROVEN earlier by `order` is touched. The successor unit is committed first
// (existing handoff, current fence, the current verified source is bound by the writer); the old unit is retired `transferred` only in a batch that ASSERTS the durable successor.
// There is no source-exit retirement: the stage holds no authoritative departure witness, so an obligation whose source is gone stays visible as open coverage in the current run
// (the writer returns owed/source_unavailable and writes nothing) instead of being silently retired.
async function transferEarlier({env,run,liveTargets,order,classify,expired,budget,now,commit}){
 let after=null,current=run;
 for(;;){
  if(expired())return {yield:true,deadline:true};
  if(!budget('sweep_read'))return {yield:true};
  const rows=await earlierLiveResults(env,{runKey:current.run_key,after,limit:OWED_LIVE_PAGE});
  for(const row of rows){
   after={run_key:row.run_key,pass_no:row.pass_no,kind:row.kind,unit_id:row.unit_id};
   const owed=await classify(row);
   if(owed===null)return {yield:true};
   if(!owed)continue;
   // The successor keeps the ORIGINAL source kind: the classifier derives it from the unit's immutable digest, never from whether a source row exists now.
   const source=owed;
   let verdict=null;
   try{verdict=await order(row.run_source_generation,current.source_generation);}catch{verdict=null;}
   if(verdict!==-1)continue;
   const movie=row.unit_id.split(':').pop();
   if(!liveTargets.has(row.unit_id)){
    if(expired())return {yield:true,deadline:true};
    if(!budget('unit',UNIT_COST))return {yield:true};
    const done=await handoffOwed(env,{run:current,fingerprint:current.fingerprint,items:[{target:row.unit_id,movie,source,sources:[source]}],at:now()});
    if(done.state==='skipped')return {stop:'film_person_not_open'};
    current=done.run;commit(current);liveTargets.add(row.unit_id);
   }
   if(expired())return {yield:true,deadline:true};
   if(!budget('sweep_settle'))return {yield:true};
   const settled=await settleResult(env,{row,state:'superseded',settledBy:'transferred',at:now(),asserts:[successorCoverageGuard(current.run_key,row.unit_id)]});
   if(settled.state==='skipped')return {stop:'film_person_not_open'};
  }
  if(rows.length<OWED_LIVE_PAGE)return {};
 }
}
// env must carry the pass fence (`producerFence`), exactly as the pass itself does. params: {listed (raw Watchlist ids of the snapshot), now (real clock, ISO),
// limit?, maxPages?, clock?, deadlineAt?, admit? (the instance meter), leaseGate?, observe?}.
// Returns the gate answer of `beforePassComplete`: undefined (nothing owed, nothing changed), {run}, {yield:true,deadline?,run?} or {stop:true,code,run?}.
export function owedAdmissionGate(env,{listed=[],now=()=>new Date().toISOString(),limit=OWED_PAGE_LIMIT,maxPages=OWED_MAX_PAGES,clock=Date.now,deadlineAt=Infinity,admit,leaseGate,observe,order,classify:classifyOpt}={}){
 if(typeof now!=='function'||!Array.isArray(listed)||!Number.isInteger(limit)||limit<1||limit>200)throw failed('film_person_invalid');
 return async ({run}={}) => {
  if(!run)throw failed('film_person_invalid');
  let current=run,changed=false;
  const classify=classifyOpt??owedClassifier(env,{admit});
  const timeUp=()=>clock()>=deadlineAt;
  const expired=()=>timeUp()||(typeof leaseGate==='function'&&leaseGate()===false);
  const budget=(op,detail)=>typeof admit!=='function'||admit(op,detail)!==false;
  const answer=extra=>({...extra,...(changed?{run:current}:{})});
  const handed=[];
  try{
   // 1. the movies this run already holds a live unit for.
   const liveTargets=new Set();
   const ordinaryPrecondition=[];
   for(let after=null;;){
    if(expired())return answer({yield:true,deadline:true});
    if(!budget('sweep_read'))return answer({yield:true});
    const page=await liveRunResults(env,{origin:'epg',runKey:current.run_key,after,limit:OWED_LIVE_PAGE});
    for(const row of page){
     if(row.kind==='film_facts'){
      liveTargets.add(row.unit_id);
      if(row.code===OWED_CODE)ordinaryPrecondition.push(row);
     }
     after={pass_no:row.pass_no,kind:row.kind,unit_id:row.unit_id};
    }
    if(page.length<OWED_LIVE_PAGE)break;
   }
   // 1a. ordinary plan `film_person_precondition` for a listed or Discovery eligible ownerless movie: convert in place to the owed digest (AIR-975 inert).
   const adopted=await adoptOrdinaryPrecondition({env,run:current,listed,rows:ordinaryPrecondition,classify,expired,budget,now,commit:r=>{current=r;changed=true;}});
   if(adopted.stop)return answer({stop:true,code:adopted.stop});
   for(const item of adopted.items||[])handed.push(item.target);
   if(adopted.yield)return answer({yield:true,...(adopted.deadline?{deadline:true}:{})});
   // 1b. owed units of EARLIER generations that no plan covers (the "plan covers" case is superseded `newer_run` by the ordinary sweep): transferred into this run under the current
   // fence with their ORIGINAL source kind. There is no departure retirement (no authoritative witness exists). Without a generation order nothing is touched.
   if(typeof order==='function'){
    const moved=await transferEarlier({env,run:current,liveTargets,order,classify,expired,budget,now,commit:r=>{current=r;changed=true;}});
    if(moved.stop)return answer({stop:true,code:moved.stop});
    if(moved.yield)return answer({yield:true,...(moved.deadline?{deadline:true}:{})});
   }
   // The Watchlist candidates: ONE read drops non-movie keys, held keys and owned movies, so an owned or unresolved prefix never consumes a page.
   if(expired())return answer({yield:true,deadline:true});
   if(!budget('sweep_read'))return answer({yield:true});
   const candidates=await watchCandidates(env,{listed,liveTargets});
   // 2. select, hand off, recover. The population is exhausted only when a selection read did not fill its pages.
   // A page of raw keys that yields nothing owed (already owned, unresolved, ineligible) still advances the keyset in this call; only a page that recorded work counts against `maxPages`.
   let watchAfter='',discoveryAfter='',exhausted=false;
   for(let productive=0;productive<maxPages&&!exhausted;){
    if(expired())return answer({yield:true,deadline:true});
    if(!budget('sweep_read'))return answer({yield:true});
    const picked=await selectOwedAdmission(env,{listed:candidates,limit,afterListed:watchAfter,afterDiscovery:discoveryAfter,runKey:current.run_key,liveTargets});
    watchAfter=picked.watchAfter;discoveryAfter=picked.discoveryAfter;exhausted=picked.exhausted;
    if(picked.items.length)productive++;
    for(let i=0;i<picked.items.length;i+=OWED_HANDOFF_CHUNK){
     if(expired())return answer({yield:true,deadline:true});
     const chunk=[];
     for(const item of picked.items.slice(i,i+OWED_HANDOFF_CHUNK)){if(!budget('unit',UNIT_COST))break;chunk.push(item);}
     if(!chunk.length)return answer({yield:true});
     const done=await handoffOwed(env,{run:current,fingerprint:current.fingerprint,items:chunk,at:now()});
     if(done.state==='skipped')return answer({stop:true,code:'film_person_not_open'});
     current=done.run;changed=true;
     for(const item of chunk){liveTargets.add(item.target);handed.push(item.target);}
     for(const item of chunk){
      // Recovery can write a Film: it is admitted like any other effect, and a refusal leaves the recorded unit open for the next call's resume.
      if(expired())return answer({yield:true,deadline:true});
      if(!budget('unit',UNIT_COST))return answer({yield:true});
      try{await recoverOwedAdmission(env,item,{now:now()});}
      catch(error){if(SYSTEMIC.has(error?.code))return answer({stop:true,code:error.code});/* a movie-scoped refusal leaves this unit open */}
     }
     if(chunk.length<Math.min(OWED_HANDOFF_CHUNK,picked.items.length-i))return answer({yield:true});
    }
   }
   if(!exhausted)return answer({yield:true});
   // 3. every live owed unit of this run.
   const resume=await resumeOwedFacts(env,{run:current,at:now,commitStops:false,admit,expired,classify});
   if(typeof observe==='function'){try{observe({handedOff:handed.length,resumed:resume.resumed.length,skipped:resume.skipped.length,partial:resume.partial===true});}catch{/* observation only */}}
   if(resume.stopped)return answer({stop:true,code:resume.code});
   if(resume.state==='superseded')return answer({stop:true,code:'producer_generation_superseded'});
   if(resume.resumed.length)changed=true;
   if(resume.partial)return {yield:true,...(resume.reason==='deadline'?{deadline:true}:{}),run:await latest(env,current)};
   return changed?{run:await latest(env,current)}:undefined;
  }catch(error){
   // Whatever was committed is acknowledged (or read back after a lost reply) BEFORE the stop, so the driver's stop commits on the live revision.
   const code=typeof error?.code==='string'&&/^[a-z][a-z_0-9]{0,79}$/.test(error.code)?error.code:'film_person_unavailable';
   return {stop:true,code,run:await latest(env,current)};
  }
 };
}

// The composition the live pass will use on GO: ordinary receipt drain first, then the owed gate, plus retainOwn, with the caller's meter.
// `runProducerWorkflow` does not call this. `listed` is the raw Watchlist id list of the sealed snapshot.
export function composeOwedPass(env,{listed=[],now=()=>new Date().toISOString(),order,admit,clock=Date.now,deadlineAt=Infinity,leaseGate,plan,fence,buildPlan,drainAdmit,receiptAck,drainGate,drainTime,limit,maxPages,observe}={}){
 const classify=owedClassifier(env,{admit});
 const owed=owedAdmissionGate(env,{listed,now,order,classify,admit,clock,deadlineAt,leaseGate,...(limit!==undefined?{limit}:{}),...(maxPages!==undefined?{maxPages}:{}),observe});
 const beforePassComplete=async args=>{
  const current=plan||(typeof buildPlan==='function'?await buildPlan():null);
  if(current){
   const drained=await drainEpgReceipts(env,current,fence,drainAdmit||(()=>true),receiptAck||(()=>{}),drainGate||(()=>true),drainTime);
   if(drained?.yield)return drained.deadline===true?{yield:true,deadline:true}:{yield:true};
  }
  return owed(args);
 };
 return {beforePassComplete,retainOwn:retainOwedUnit(env,{classify}),classify};
}

// Retry bindings: owed units are resumed first (`beforeDue`), then kept out of ordinary due supersede (`retainOwn`). Live `retryEpgProducerResultsFenced` does not pass them.
export function owedRetryBindings(env,{listed=[],now=()=>new Date().toISOString(),order,admit,clock=Date.now,deadlineAt=Infinity,leaseGate}={}){
 const classify=owedClassifier(env,{admit});
 return {
  retainOwn:retainOwedUnit(env,{classify}),
  beforeDue:owedAdmissionGate(env,{listed,now,order,classify,admit,clock,deadlineAt,leaseGate}),
 };
}
