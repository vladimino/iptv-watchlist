// AIR-697 (ADR 0290). The Person Enrichment executor: its own Workflow instance, lease, statement budget and tick rows, independent of the Film queue of the Catalog Enrichment drain. The typed Person state, producer, writer,
// signals, selection order (ADR 0287) and cooldowns are shared with the rest of Catalog Enrichment. It is the only owner of Person work; the Catalog Enrichment control (pause), the owner's pause of people (ADR 0303) and the `person` scope row stop it.
// Load: one instance, a fixed duty cycle (`DUTY`: it sleeps as long as it worked), a doubling pause while D1 answers `overloaded`, a delay between units under D1 pressure (`d1-pacing.js`), and no write under an EPG publication hold.
import {backgroundHeld,backgroundPaused,ownerRunEnv} from './background-pause.js';
import {createGateReuse,database,many,one} from './film-person-authority.js';
import {withD1Cost} from './d1-cost.js';
import {countingEnv,rateOf,epgPublicationWindow,EPG_RECHECK_MS} from './catalog-enrichment-drain.js';
import {readControl} from './catalog-enrichment-store.js';
import {createPacer,raisedPace,timerSleep,PACE_STEP_WAIT_MS} from './d1-pacing.js';
import {reportTick} from './catalog-enrichment-episode-d1.js';
import {scopeOn,consumeSignals,consumeSignalsOf,peekDue,settleNameReceipts,runUnit,unitKey,aiPage,runAi} from './person-enrichment-lane.js';
import {readAiCursor,writeAiCursor,AI_REST_MS,mootSignals,rearmRechecks,metrics,claimMetrics,deferThrownWork} from './person-enrichment-store.js';
import {nextLane} from './person-enrichment-plan.js';
import {readPersonFooterCounts} from './person-footer-counts.js';
import {priorityWork} from './person-enrichment-priority.js';
import {initPersonTick,tallyPersonUnit,tallyPersonAi,tallyNameCheck} from './person-enrichment-counters.js';
import {runNameCheck} from './person-name-check.js';

export const LEASE_PROJECTION='person_enrichment',TICK_PREFIX='person:';
export const PERSON_BUDGET=Object.freeze({statements:1500,reserve:100,sliceMs:30000,overheadShare:1/3,guardMs:10000,prioritySignals:10});
export const DUTY=0.5;
export const MIN_SLEEP_MS=5000;
export const OVERLOAD_DELAYS_MS=Object.freeze([60e3,2*60e3,4*60e3,8*60e3,15*60e3]);
// the tick readers walk `catalog_enrichment_tick_recent` (started_at) from the newest row and never further back than this window
export const TICK_WINDOW_MS=24*3600e3;
const RECENT_TICKS_SQL='SELECT counts_json FROM catalog_enrichment_tick INDEXED BY catalog_enrichment_tick_recent WHERE started_at>=? AND tick_id>=? AND tick_id<? ORDER BY started_at DESC LIMIT 20';
export const SLICES_PER_INSTANCE=200;
// Cloudflare allows one Workflow instance 10,000 subrequests (every D1 round trip and upstream fetch) before "Too many subrequests": the instance hands over well before that, with room for a whole slice
export const INSTANCE_CALLS=6000;
// longer than the longest sleep plus one slice: the lease is held across sleeps, and a dead instance is replaced by the reconcile after it expires
export const LEASE_TTL_MS=20*60e3;

// ---- the lease: one `projection_run` row; a compare-and-swap, the only single-instance authority ----
export async function acquirePersonLease(env,{leaseId,now,ttlMs=LEASE_TTL_MS}){
 const until=new Date(Date.parse(now)+ttlMs).toISOString();
 await database(env).prepare('INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES (?,?,?,?) ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,started_at=excluded.started_at WHERE projection_run.lease_id IS NULL OR projection_run.lease_id=excluded.lease_id OR projection_run.lease_until<=?')
  .bind(LEASE_PROJECTION,leaseId,until,now,now).run();
 const row=await one(database(env),'SELECT lease_id,lease_until FROM projection_run WHERE projection=?',[LEASE_PROJECTION]);
 return row?.lease_id===leaseId&&row.lease_until===until;
}
export async function releasePersonLease(env,{leaseId,now}){
 await database(env).prepare('UPDATE projection_run SET lease_id=NULL,lease_until=NULL,finished_at=? WHERE projection=? AND lease_id=?').bind(now,LEASE_PROJECTION,leaseId).run();
}

// A fixed vocabulary for a swallowed Person failure: never a message, a payload or an id.
const failureClass=error=>{const text=String(error?.message??'')+' '+String(error?.cause?.message??'');return /overloaded/i.test(text)?'d1_overloaded':/D1_|\bD1\b|SQLITE|database|no such/i.test(text)?'d1_error':'other';};
const SAFE_CODE=/^[a-z0-9_]{1,60}$/i;
function logFailure(stage,error){
 try{console.warn(JSON.stringify({event:'person_enrichment_failed',stage,code:SAFE_CODE.test(String(error?.code??''))?String(error.code):null,name:SAFE_CODE.test(String(error?.name??''))?String(error.name):null,class:failureClass(error)}));}catch{/* logging never changes the outcome */}
}

// A page beside due history units is small: a full page costs about 40 s of D1 round trips and model time, more than a whole slice, and stalled the history queue.
const BESIDE_PAGE=5;
// ---- ONE slice ----
// opts: {runId, clock:()=>iso, fetchImpl, coordinator, personAi, budget, shouldYield?, leaseId?, release?, gateReuse?} -> {stop, until?, workMs, counts}
export async function drainPerson(rawEnv,opts){
 const clock=opts.clock||(()=>new Date().toISOString());
 const counted=countingEnv(rawEnv,{now:()=>Date.parse(clock())});
 return withD1Cost({scope:'person_slice'},counted.counter,()=>personSlice(rawEnv,{...opts,clock},counted),result=>({stop:result?.stop}));
}
async function personSlice(rawEnv,{runId,clock,fetchImpl:rawFetch,coordinator=null,personAi=null,budget=PERSON_BUDGET,shouldYield=null,leaseId='person-lease-'+runId,release=true,gateReuse=true,paceMs=0,paceSleep=null},{env,counter}){
 const limits={...PERSON_BUDGET,...budget};
 const sent={n:0};
 const fetchImpl=rawFetch?(...args)=>{sent.n++;return rawFetch(...args);}:rawFetch;
 const now=()=>Date.parse(clock());
 const pace=createPacer({lane:'person',counter,delayMs:paceMs,sleep:paceSleep});
 // the pacing waits are not work: they are left out of the slice time and of `workMs`
 let looped=false,waitedMs=0;
 if(gateReuse)env.gateReuse=createGateReuse();
 const startedAt=clock(),startedMs=Date.parse(startedAt);
 const counts={personUnits:0,personSignals:0,personRearmed:0,personSettled:0,personAi:0,personErrors:0,personAiTokens:0,personAiMicroUsd:0,personAiUnknown:0,personAiUnusable:0,personAiExhausted:0,personAiBrokenExhausted:0,committedLive:0,committedBackground:0,personSignalMs:0,personUnitMs:0,steps:0,statements:0,failedStatements:0,requests:0};
 const finish=(stop,extra={})=>{
  if(looped)pace.observe();
  return {stop,...extra,...(pace.delayMs?{paceMs:pace.delayMs}:{}),workMs:Math.max(0,Date.parse(clock())-startedMs-waitedMs),counts:{...counts,statements:counter.statements,failedStatements:counter.failed,requests:sent.n,...rateOf(counter)}};
 };
 // a stop before the first unit also frees the lease an earlier slice of this instance holds (the release names the lease id, so it frees no other instance's)
 const stopped=async stop=>{try{await releasePersonLease(env,{leaseId,now:clock()});}catch{/* the lease expires */}return finish(stop);};
 const control=await readControl(env);
 if(control.state!=='active')return stopped(control.state==='paused'?'paused':'not_active');
 if(await backgroundPaused(env,'people',{instanceId:leaseId}))return stopped('paused'); // AIR-1157 (ADR 0303): the owner's pause of people, or «stop all»
 const generation=control.generation;
 const scope=await scopeOn(env);
 if(!scope)return stopped('scope_off');
 if(!await acquirePersonLease(env,{leaseId,now:clock()}))return finish('lease_held');
 const held=async()=>shouldYield?await shouldYield():await epgPublicationWindow(env,Date.parse(clock()));
 const tickId=TICK_PREFIX+runId;
 let result,tick=false;
 try{
  const hold=await held();
  if(hold)result=finish('held',{until:Number.isFinite(hold.until)?hold.until:Date.parse(clock())+EPG_RECHECK_MS});
  else{
   try{await database(env).prepare("INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES (?,?,'started','{}') ON CONFLICT(tick_id) DO NOTHING").bind(tickId,startedAt).run();tick=true;}catch{/* the diagnostics never block the work */}
   result=await work();
  }
 }catch(error){
  counts.personErrors++;counts.lastError=String(error?.code||'person_slice').slice(0,80);
  logFailure('slice',error);
  result=finish(failureClass(error)==='d1_overloaded'?'overloaded':'error_backoff');
 }finally{
  if(tick)await reportTick(env,{tickId,attemptGen:null,state:['idle','budget'].includes(result?.stop)?'finished':'stopped',finishedAt:clock(),counts:result?.counts||counts,stop:result?.stop||'error',budget:{statements:limits.statements}}).catch(()=>false);
  // a slice that stops the instance frees the lease at once; between the slices of one instance it stays
  if(release||['idle','paused','not_active','scope_off','lease_lost'].includes(result?.stop))try{await releasePersonLease(env,{leaseId,now:clock()});}catch{/* the lease expires */}
 }
 return result;

 async function work(){
  initPersonTick(counts);
  const room=()=>counter.statements+limits.reserve<limits.statements&&Date.parse(clock())-startedMs-waitedMs<limits.sliceMs;
  const aiCost=cost=>{if(!cost)return;if(cost.known){counts.personAiTokens+=cost.inputTokens+cost.outputTokens;counts.personAiMicroUsd+=Math.round(cost.usd*1e6);}else counts.personAiUnknown++;};
  const addAi=ran=>{
   if(ran.unusable)counts.personAiUnusable+=ran.unusableCalls||1;
   if(ran.strongAsked)counts.personAiStrongAsked=(counts.personAiStrongAsked||0)+ran.strongAsked;
   if(ran.strongWritten)counts.personAiStrongWritten=(counts.personAiStrongWritten||0)+ran.strongWritten;
   counts.personAiExhausted+=ran.exhausted||0;
   counts.personAiBrokenExhausted+=ran.brokenExhausted||0;
   for(const [attempt,n] of Object.entries(ran.writtenByAttempt||{})){const by=counts.personAiWrittenByAttempt||={};by[attempt]=(by[attempt]||0)+n;}
   for(const cost of ran.costs||[ran.cost])aiCost(cost);
  };
  // the background (history) share is measured in committed units across slices: the newest ticks of this executor BY TIME are the baseline (tick ids carry unpadded slice numbers)
  let baseLive=0,baseBackground=0;
  try{for(const row of await many(database(env),RECENT_TICKS_SQL,[new Date(startedMs-TICK_WINDOW_MS).toISOString(),TICK_PREFIX,'person;'])){const c=JSON.parse(row.counts_json);baseLive+=Number(c.committedLive)||0;baseBackground+=Number(c.committedBackground)||0;}}catch{/* no baseline */}
  // a thrown AI unit leaves its row unchanged: the first one of a slice only skips that row or page, the second turns AI off for the slice. `spared`: failures that do not stop the slice
  let aiThrows=0,priorityThrows=0,spared=0,overloaded=false,aiCursor=null,aiSettled=false;
  const aiOn=()=>typeof personAi==='function'&&aiThrows<2;
  const skip=new Set();
  // The TIME share of the slice that signal admission and maintenance may take while units are due: statements are not the measure, one costs what the placement of the instance makes it cost
  let overheadMs=0;
  const overhead=async(fn,{lapsed=false}={})=>{
   const from=now(),canStart=()=>room()&&(lapsed||overheadMs+now()-from<limits.sliceMs*limits.overheadShare);
   try{return await fn(canStart);}finally{const spent=Math.max(0,now()-from);overheadMs+=spent;counts.personSignalMs+=spent;}
  };
  const failed=(stage,error)=>{counts.personErrors++;counts.lastError=String(error?.code||'person_'+stage).slice(0,80);logFailure(stage,error);if(failureClass(error)==='d1_overloaded')overloaded=true;};

  // the FIFO inbox inside its share of the slice (AIR-816: admission must not take the whole run while units are due)
  let consumed=0;
  const inbox=(options)=>overhead(async canStart=>{
   const n=await consumeSignals(env,{scope,generation,leaseId,now:clock(),canStart});
   counts.personSignals+=n;consumed=n;
  },options);
  await inbox();
  await overhead(async canStart=>{
   // AIR-946: signals of merged-away Persons are closed here
   if(canStart())try{await mootSignals(env,{generation,leaseId,now:clock()});}catch{counts.personErrors++;spared++;}
   if(canStart())try{counts.personSettled+=await settleNameReceipts(env,{now:clock()});}catch{counts.personErrors++;spared++;/* a settlement failure never blocks the units: they are re-driven by their own state */}
   if(canStart())counts.personRearmed+=await rearmRechecks(env,{generation,leaseId,now:clock()});
   // At most about once an hour (`claimMetrics`); a tick without the keys was not measured, never 0. Once the trigger-maintained totals of ADR 0309 are ready they are the
   // measurement: one row, counted in people. The whole-table aggregate of work rows runs only while they are not; a failed totals read does not fall back to it.
   if(canStart())try{if(await claimMetrics(env,{now:clock()})){const people=await readPersonFooterCounts(env);if(people){counts.personPeople=people.total;counts.personPeopleQueued=people.queued;counts.personPeopleNameQueue=people.nameQueue;counts.personPeoplePortraitQueue=people.portraitQueue;counts.personPeopleRuName=people.ruName;counts.personPeoplePortrait=people.portrait;counts.personPeopleDeferred=people.deferred;counts.personPeopleAttention=people.attention;}else{const m=await metrics(env);counts.personBacklog=m.backlog;counts.personComplete=m.complete;counts.personTotal=m.total;counts.personRetries=m.rows.reduce((sum,row)=>sum+row.retries,0);counts.personPortraitPresent=m.portrait?.present??0;counts.personPortraitAbsent=m.portrait?.absent??0;counts.personPortraitUnusable=m.portrait?.unusable??0;counts.personPortraitFailing=m.portrait?.failing??0;counts.personPortraitSourcesPresent=m.portraitSources?.present??0;counts.personPortraitSourcesAbsent=m.portraitSources?.absent??0;counts.personPortraitSourcesUnusable=m.portraitSources?.unusable??0;}}}catch{/* a failed measurement is simply not reported */}
  });
  // ADR 0296: one bounded pass of the name check per slice; off unless its switch is on
  if(room())try{const checked=await runNameCheck(env,{runner:personAi,generation,leaseId,now:clock()});tallyNameCheck(counts,checked);aiCost(checked.cost);}catch(error){spared++;failed('name_check',error);}
  if(aiOn())aiCursor=await readAiCursor(env);
  // ADR 0287: the order of the Persons of the top set and of Watchlist and programme Films, loaded again when its queue runs out
  let priority={queue:[],done:false};
  const loadPriority=async()=>{
   try{
    const loaded=await priorityWork(env,{now:clock(),aiOn:aiOn(),skip,key:unitKey,
     consume:ids=>overhead(async canStart=>{const n=await consumeSignalsOf(env,{ids,generation,leaseId,now:clock(),canStart,limit:limits.prioritySignals});counts.personSignals+=n;return n;}),
     aiItem:async(ids,after)=>{const {persons,next}=await aiPage(env,{now:clock(),ids,after});return {next,item:persons.length?{source:'ai-page',personId:'',part:'name',dueSince:'',aiPage:true,priority:true,persons}:null};}});
    priority={queue:loaded.queue.map(item=>({...item,priority:true})),done:!loaded.queue.length};
   }catch(error){priority={queue:[],done:true};spared++;failed('priority',error);}
  };
  // the walk must advance although history units are (nearly) always due: the first background pick of a slice is one AI page, the history unit waits for the next pick
  let paged=false;
  const aiPageItem=()=>({source:'ai-page',personId:'',part:'name',dueSince:'',aiPage:true});
  const resting=()=>{const w=aiCursor.ordinary;return w.after===null&&w.restUntil!==null&&w.restUntil>clock();};

  // The stop controls, the lease and the publication hold are re-read every `guardMs`, not before every unit: every write batch asserts control, lease and scope itself
  let checkedAt=null;
  for(;;){
   if(overloaded)return finish('overloaded');
   if(!room())return finish('budget');
   // D1 pacing (`d1-pacing.js`), before the guard block: a wait longer than `guardMs` re-reads the controls and renews the lease
   if(looped)pace.observe();
   looped=true;
   if(waitedMs>=PACE_STEP_WAIT_MS)return finish('budget');
   const waitFrom=now();
   if(await pace.wait())waitedMs+=Math.max(0,now()-waitFrom);
   if(checkedAt===null||now()-checkedAt>=limits.guardMs){
    checkedAt=now();
    const fresh=await readControl(env);
    if(fresh.state!=='active')return finish(fresh.state==='paused'?'paused':'not_active');
    if(await backgroundPaused(env,'people',{instanceId:leaseId}))return finish('paused');
    if(fresh.generation!==generation)return finish('generation_moved');
    if(!await acquirePersonLease(env,{leaseId,now:clock()}))return finish('lease_lost');
    const hold=await held();
    if(hold)return finish('held',{until:Number.isFinite(hold.until)?hold.until:Date.parse(clock())+EPG_RECHECK_MS});
   }
   const alive=item=>item.aiPage||!skip.has(unitKey(item));
   priority.queue=priority.queue.filter(item=>alive(item)&&(aiOn()||(item.source!=='ai'&&!item.aiPage)));
   if(!priority.queue.length&&!priority.done)await loadPriority();
   const due=await peekDue(env,{now:clock(),skip,aiOn:aiOn()});
   if(priority.queue[0])due.live=priority.queue[0];
   if(aiOn()&&!aiSettled&&!due.background&&!resting())due.background=aiPageItem();
   const klass=nextLane({personLive:!!due.live,personHistory:!!due.background,committedLive:baseLive+counts.committedLive,committedBackground:baseBackground+counts.committedBackground});
   const beside=klass==='background'&&!paged&&!due.background.aiPage&&aiOn()&&!aiSettled&&!resting();
   const pick=beside?{...aiPageItem(),beside}:klass?due[klass]:null;
   if(!pick){
    // no unit is due: the share lapses, the rest of the slice admits signals
    await inbox({lapsed:true});
    if(consumed)continue;
    if(!room())return finish('budget');
    return finish('idle');
   }
   const from=now(),admitted=overheadMs;
   await run(pick,klass);
   counts.personUnitMs+=Math.max(0,now()-from-(overheadMs-admitted));
   if(counts.personErrors-spared>=3)return finish('error_backoff');
  }

  async function run(pick,klass){
   priority.queue=priority.queue.filter(item=>item!==pick&&(item.aiPage||unitKey(item)!==unitKey(pick)));
   const commit=()=>{counts.personUnits++;if(klass==='live')counts.committedLive++;else counts.committedBackground++;};
   try{
    if(pick.priority&&pick.aiPage){
     const ran=await runAi(env,{persons:pick.persons,aiRunner:personAi,generation,leaseId,now:clock()});
     if(ran.ran){counts.personAi+=ran.results.length;addAi(ran);}
     tallyPersonAi(counts,{ran,at:clock()});
     counts.steps++;
     if(ran.ran===true||ran.settled>0)commit();
    }else if(pick.aiPage){
     // one page of the AI fallback; the walk continues where the last slice left it (stored before the model call, so a thrown page is passed by it too)
     paged=true;
     const w=aiCursor.ordinary;
     const page=await aiPage(env,{now:clock(),after:w.after,...(pick.beside?{limit:BESIDE_PAGE}:{})});
     w.after=page.next;
     // every completed pass rests, whether it asked the model or not and also when its last page ran beside history work
     if(page.next===null){w.restUntil=new Date(Date.parse(clock())+AI_REST_MS).toISOString();aiSettled=true;}
     await writeAiCursor(env,aiCursor);
     const ran=await runAi(env,{persons:page.persons,aiRunner:personAi,generation,leaseId,now:clock()});
     if(ran.ran){counts.personAi+=ran.results.length;addAi(ran);}
     tallyPersonAi(counts,{ran,at:clock()});
     counts.steps++;
     if(ran.ran||ran.settled>0)commit();
    }else{
     const unit=await runUnit(env,{work:pick,generation,leaseId,now:clock(),fetchImpl,coordinator,aiRunner:typeof personAi==='function'?personAi:null});
     counts.steps++;
     if(pick.source==='ai'){if(unit.ran){counts.personAi+=unit.results?.length||0;addAi(unit);}tallyPersonAi(counts,{ran:unit,at:clock()});}
     else tallyPersonUnit(counts,{work:pick,result:unit,at:clock()});
     const progressed=pick.source==='ai'?(unit.ran===true&&unit.results?.some(item=>item.status==='applied'))||unit.settled>0:unit.recorded===true||unit.status==='applied';
     if(progressed)commit();
     else skip.add(unitKey(pick));
    }
   }catch(error){
    if(pick.source==='ai'||pick.aiPage){aiThrows++;spared++;}
    if(!pick.aiPage)skip.add(unitKey(pick)); // a thrown page is passed by its cursor
    failed('unit',error);
    if(pick.source!=='ai'&&!pick.aiPage)try{await deferThrownWork(env,{work:pick,generation,now:clock()});}catch{/* the in-slice skip still holds */}
    // a head of priority units that throw must not stop all Person work: the second one turns the priority off for the slice and skips the rest of that head, and neither counts towards the three errors that end it
    if(pick.priority&&!pick.aiPage&&priorityThrows<2){spared++;if(++priorityThrows===2){for(const item of priority.queue)if(!item.aiPage)skip.add(unitKey(item));priority={queue:[],done:true};}}
   }
  }
 }
}

// ---- orchestration ----
export const instanceId=now=>'person-'+now;
const releasedOrExpired=async(env,now)=>{
 const row=await one(database(env),'SELECT lease_id,lease_until FROM projection_run WHERE projection=?',[LEASE_PROJECTION]);
 return !row?.lease_id||row.lease_until<=now;
};
// The reconcile (the periodic cron, the owner resume and the activation wake): creates an instance when no live lease exists. Two instances are harmless: the lease admits one.
export async function reconcilePerson(env,{clock=Date.now,create=null,ownerAt=null,parent=null}={}){
 const workflow=env?.PERSON_ENRICHMENT_WORKFLOW;
 if(!create&&typeof workflow?.create!=='function')return {result:'no_binding'};
 try{
  const control=await readControl(env);
  if(control.state!=='active')return {result:'held',reason:'control'};
  if(await backgroundHeld(env,'people',{ownerAt,instanceId:parent}))return {result:'held',reason:'background_paused'};
  if(!await scopeOn(env))return {result:'held',reason:'scope_off'};
  if(!await releasedOrExpired(env,new Date(clock()).toISOString())){
   // ADR 0307: a run that is still live from before the pause would stop at its next boundary; the owner's press looks it up, which permits it.
   if(ownerAt){
    const holder=(await one(database(env),'SELECT lease_id FROM projection_run WHERE projection=?',[LEASE_PROJECTION]))?.lease_id;
    if(holder)await env.PERSON_ENRICHMENT_WORKFLOW?.get?.(holder)?.catch?.(()=>{});
   }
   return {result:'running'};
  }
  const id=instanceId(clock());
  await (create?create(id):workflow.create({id}));
  return {result:'created',id};
 }catch(error){logFailure('reconcile',error);return {result:'unavailable'};}
}
export async function runPersonWorkflow(env,payload,step,deps={}){
 const id=String(deps.instanceId??payload?.id??'');
 const clock=deps.clock||(()=>new Date().toISOString());
 env=ownerRunEnv(env,'PERSON_ENRICHMENT_WORKFLOW','people',{parent:id});
 let overloads=0,calls=0,slices=SLICES_PER_INSTANCE,paceMs=0;
 for(let slice=0;slice<SLICES_PER_INSTANCE;slice++){
  const out=await step.do('slice-'+slice,async()=>{
   try{
    const result=await drainPerson(env,{runId:id+'-'+slice,clock,fetchImpl:deps.fetchImpl,coordinator:deps.coordinator?deps.coordinator():null,personAi:deps.personAi||null,leaseId:id,release:false,...(deps.budget?{budget:deps.budget}:{}),...(deps.shouldYield?{shouldYield:deps.shouldYield}:{}),paceMs,paceSleep:deps.paceSleep||timerSleep});
    return {stop:result.stop,...(result.paceMs?{paceMs:result.paceMs}:{}),workMs:result.workMs,until:result.until??null,calls:result.counts.statements+result.counts.requests};
   }catch(error){
    logFailure('workflow',error);
    const overloaded=failureClass(error)==='d1_overloaded';
    return {stop:overloaded?'overloaded':'error_backoff',workMs:0,until:null,...(overloaded?{paceMs:raisedPace(paceMs)}:paceMs?{paceMs}:{})};
   }
  });
  paceMs=out.paceMs||0; // part of the cached step result, so a replay carries the same delay
  if(['idle','paused','not_active','scope_off','lease_held','lease_lost'].includes(out.stop))return {stop:out.stop,slices:slice+1};
  overloads=out.stop==='overloaded'||out.stop==='error_backoff'?overloads+1:0;
  const pause=overloads?OVERLOAD_DELAYS_MS[Math.min(overloads,OVERLOAD_DELAYS_MS.length)-1]
   :out.stop==='held'?EPG_RECHECK_MS
   :Math.max(MIN_SLEEP_MS,Math.round(out.workMs*(1-DUTY)/DUTY));
  // a slice that failed before it could report is counted as a whole one
  calls+=out.calls??PERSON_BUDGET.statements;
  if(calls>=INSTANCE_CALLS){slices=slice+1;break;}
  await step.sleep('pause-'+slice,pause);
 }
 // the step history of one instance is bounded: hand over to a fresh one
 await step.do('handover',async()=>{
  await releasePersonLease(env,{leaseId:id,now:clock()});
  return reconcilePerson(env,{clock:()=>Date.parse(clock()),parent:id});
 });
 return {stop:'handover',slices};
}
