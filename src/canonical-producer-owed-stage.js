// AIR-953 / ADR 0241 decision 9, S8b. INERT. Nothing in the Worker imports this module: `runProducerWorkflow` does not pass `owedAdmission`, so the live
// Producer pass, the Discovery sweep and the EPG film_facts writer are unchanged. Activation (AIR-954) is the single wiring of `owedAdmissionGate` and
// `retainOwedUnit` into the pass of `src/canonical-producer-workflow.js`, under its own GO.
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
import {database,failed,one} from './film-person-authority.js';
import {earlierLiveResults,liveRunResults,readRun,settleResult,successorCoverageGuard} from './canonical-producer-store.js';
import {movieOf} from './canonical-producer-workflow.js';
import {SYSTEMIC,OWED_LIVE_PAGE,isOwedUnit,owedShape,selectOwedAdmission,watchCandidates,handoffOwed,recoverOwedAdmission,resumeOwedFacts} from './canonical-producer-admission-handoff.js';

export const OWED_PAGE_LIMIT=50;
export const OWED_MAX_PAGES=40;
// The store bounds one slice at SLICE_STATEMENT_CAP (48) statements, four of them fixed; one owed movie costs at most two (the unit result, and the bump of one that
// already exists). A selection page is handed off in chunks of OWED_HANDOFF_CHUNK, one Producer slice each.
export const OWED_HANDOFF_CHUNK=10;
const UNIT_COST={kind:'film_facts',credits:0};

// The driver's `left_plan` sweeps (same run and earlier runs), the transfer of earlier-generation units and the resume all classify a unit with ONE shared classifier. A cheap shape
// check rejects every ordinary unit without a read or a hash; only a unit of the owed shape is classified, once per pass (memoized), and each classification is admitted against the
// caller's meter. Returns true, false, or null when the meter refused (the caller then yields or keeps the unit): a failed or refused classification never authorizes disposal.
export function owedClassifier(env,{admit}={}){
 const memo=new Map();
 return async row=>{
  if(!owedShape(row))return false;
  const key=row.unit_id+'|'+row.unit_digest;
  if(memo.has(key))return memo.get(key);
  if(typeof admit==='function'&&admit('sweep_read')===false)return null;
  const answer=await isOwedUnit(env,row);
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
  return answer;
 };
}

async function latest(env,run){
 try{
  const fresh=await readRun(env,{origin:'epg',runKey:run.run_key});
  return fresh&&fresh.revision>=run.revision?fresh:run;
 }catch{return run;}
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
   let verdict=null;
   try{verdict=await order(row.run_source_generation,current.source_generation);}catch{verdict=null;}
   if(verdict!==-1)continue;
   const movie=row.unit_id.split(':').pop();
   if(!liveTargets.has(row.unit_id)){
    if(expired())return {yield:true,deadline:true};
    if(!budget('unit',UNIT_COST))return {yield:true};
    const done=await handoffOwed(env,{run:current,fingerprint:current.fingerprint,items:[{target:row.unit_id,movie,source:'discovery',sources:await sourcesOf(env,movie)}],at:now()});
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
// The source kind recorded for the successor: Discovery when a Discovery row of the movie exists (any state read succeeds), else Watchlist. It only selects which digest the writer later checks.
async function sourcesOf(env,movie){
 const row=await one(database(env),"SELECT 1 AS present FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=? AND state IN ('current','pending')",[movie]);
 return [row?'discovery':'watchlist'];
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
   for(let after=null;;){
    if(expired())return answer({yield:true,deadline:true});
    if(!budget('sweep_read'))return answer({yield:true});
    const page=await liveRunResults(env,{origin:'epg',runKey:current.run_key,after,limit:OWED_LIVE_PAGE});
    for(const row of page){if(row.kind==='film_facts')liveTargets.add(row.unit_id);after={pass_no:row.pass_no,kind:row.kind,unit_id:row.unit_id};}
    if(page.length<OWED_LIVE_PAGE)break;
   }
   // 1b. owed units of EARLIER generations that no plan covers (the plan's own coverage already superseded the covered ones): transferred into this run under the current
   // fence while their source is still eligible, or superseded `source_exit` once the source authoritatively left. Without a generation order nothing is touched.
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
