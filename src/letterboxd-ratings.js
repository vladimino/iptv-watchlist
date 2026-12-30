// The Letterboxd ratings run (ADR 0060): Diary history and its rating facts, then the removal queue, in a run of its own
// with a leased, checkpointed run record, driven by the Letterboxd Sync Workflow (the former ratings_sync_start / ratings_sync_step entry points are gone). Only the run record is owned
// (compare-and-swap while `lease.step` is the step's own id); the Diary cursor, history, facts, queue and events change
// by their monotone merges, so a step that outlived its lease can add real progress and never move anything back.
// The pipeline is permanently separate (ADR 0074). It works only on version 2 storage: the removal queue at schema version 2 and
// the Diary cursor in its merge form. Any other stored state is refused by start and step (`storage_unsupported`) and nothing
// is written, converted or read through R2 (ADR 0161). The RATINGS_PIPELINE binding is ignored.
// LETTERBOXD_DIARY_HISTORY is retired and unread (ADR 0075). A run always starts in the Diary phase.
// REMOVAL_RATING_LOOKUP is retired and unread (ADR 0077). A film the Diary did not rate stays eligible for the
// bounded member-page lookup unless a stored fact already holds a confirmed rating and the current Diary page did
// not list that film. A film the page lists without a rating is still looked up. The binding does not skip the
// lookup. A null or absent rating is not watched. A new reference that reopens an entry does not by itself request.
// One step probes at most five stored ratings, reads the films-list floor once, and does not request a film it has not
// probed. A short lease leaves the rest pending and the step continues.
// ratings_sync_status is a read and never writes. Contract: docs/reference/integrations/letterboxd-ratings.md.
// Concatenated into the Worker like the other server modules: one global, no exports.
const LetterboxdRatings=(()=>{
 const KEYS={run:'letterboxd/ratings/run.json'};
 const CONTRACT_VERSION=1,RUN_SCHEMA_VERSION=1;
 const LEASE_MS=3*60000,LEASE_MARGIN_MS=45000,ABANDONED_MS=30*60000;
 const STEP_LOOKUPS=5,SETTLE_PER_STEP=100,RECENT=10;
 const DIARY_ERRORS=['failed','blocked','rate_limited'];
 const MIN_MS=60000;
 const iso=ms=>new Date(ms).toISOString();
 const clone=value=>JSON.parse(JSON.stringify(value));
 // AIR-694: `how` tells the three ways a step loses its lease apart in the diagnostic: the clock ran out, another writer took the record, the record compare-and-swap kept failing.
 class LeaseLost extends Error{constructor(how='expired'){super('Ratings step lease lost');this.how=how;}}
 // AIR-347 / ADR 0089: the executor's mode and control records, and every write of an env that carries a hard epoch fence, are
 // D1-only. A held or lost authority is never read as permission to write R2 (it would split the authoritative state).
 const D1_ONLY=new Set(['letterboxd/ratings/executor.json','letterboxd/ratings/orchestration.json']);
 const unavailable=()=>Object.assign(new Error('Ratings D1 authority is not open'),{code:'ratings_domain_unavailable'});
 async function read(env,key){
  if(typeof RatingsD1!=='undefined'&&RatingsD1.ratingsMutableKey(key)){const owned=await RatingsD1.readOwned(env,key);if(owned.owned)return {object:owned.etag?{etag:owned.etag}:null,value:owned.value};if(env?.ratingsFence?.hard||D1_ONLY.has(key))throw unavailable();}
  const object=await env.BUCKET.get(key);return {object,value:object?await object.json():null};
 }
 const put=async(env,key,object,value)=>{
  const strict=D1_ONLY.has(key)||env?.ratingsFence?.hard===true;
  if(typeof RatingsD1!=='undefined'&&RatingsD1.ratingsMutableKey(key)){const owned=await RatingsD1.putOwned(env,key,object?.etag??null,value);if(owned.owned)return owned.saved;if(strict||env?.ratingsFence)throw unavailable();}
  else if(strict&&D1_ONLY.has(key))throw unavailable();
  return env.BUCKET.put(key,JSON.stringify(value),{httpMetadata:{contentType:'application/json'},onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
 };

 // The storage schema guard (ADR 0161). The queue must be at schema version 2 and the Diary cursor in its merge form. This is a
 // read of the two objects and writes nothing. A version 1 object, an absent object or any other shape is unsupported: the
 // pipeline neither converts it nor falls back to another store, and no code in the Worker can convert it.
 // The D1 authority is checked first. A held marker (a D1 domain that is not the writer) or an unreadable one is never read as
 // permission to use the R2 copies of the two keys: they are stale, and the writers would fall through to them. Only an open marker
 // or a store without Ratings D1 tables (local development, the test harness) has a readable authoritative copy.
 async function authorityState(env){
  if(typeof RatingsD1==='undefined')return 'open';
  try{
   const db=env?.DB??(typeof env?.prepare==='function'?env:null);
   const authority=await RatingsD1.readRatingsAuthority(db,env);
   return authority.tables&&authority.cutover==='held'?'held':'open';
  }catch{return 'unavailable';}
 }
 async function storageState(env){
  const authority=await authorityState(env);
  if(authority!=='open')return {supported:false,authority,queueV2:false,cursorV2:false,queue:null,cursor:null};
  const [queue,cursor]=await Promise.all([read(env,REMOVAL_LOOKUP_KEY),read(env,LetterboxdDiary.KEYS.state)]);
  // AIR-909 / ADR 0246 B G5: once Stage B is open the queue and cursor are I4 rows, which have no version-1 form. The
  // document version guard is replaced by that schema; an absent cursor row is a Diary that has not run, not a version 1 cursor.
  const rows=typeof PersonalStageB!=='undefined'&&typeof PersonalStageB.stageBMarker==='function'&&(await PersonalStageB.stageBMarker(env)).authority==='d1';
  const queueV2=rows||removalQueueV2(queue.value),cursorV2=rows||LetterboxdDiary.cursorMigrated(cursor.value);
  return {supported:queueV2&&cursorV2,authority,queueV2,cursorV2,queue:queue.value,cursor:cursor.value};
 }
 const storageOf=state=>({supported:state.supported,authority:state.authority,queueV2:state.queueV2,cursorV2:state.cursorV2});
 const pipelineOf=(supported,run)=>!supported?'blocked':run?.isolation?'isolated':run?.state==='running'?'running':'idle';

 const leaseLive=(run,now)=>!!run?.lease?.step&&Date.parse(run.lease.expiresAt)>now;
 // A running record is stale when an active step's lease has expired (`interrupted`) or no step has begun or ended for
 // 30 minutes (`abandoned`). Only a start or a step closes it; the status only reports it.
 function staleness(run,now){
  if(run?.state!=='running')return null;
  if(run.lease?.step)return Date.parse(run.lease.expiresAt)>now?null:'interrupted';
  return now-Date.parse(run.updatedAt||run.startedAt)>ABANDONED_MS?'abandoned':null;
 }
 // An absent legacyPagesLinked is zero: a run recorded before this field still matches a new run that linked no page.
 // Zero does not match one. Every other checkpoint field still treats absence as null, not as zero.
 const checkpointValue=(checkpoint,key)=>key==='legacyPagesLinked'?(checkpoint?.[key]??0):(checkpoint?.[key]??null);
 const sameCheckpoint=(a,b)=>!!a&&!!b&&['diaryPagesRead','diaryNextPage','diaryMode','removalChecked','legacyPagesLinked'].every(key=>checkpointValue(a,key)===checkpointValue(b,key));
 const summaryOf=run=>({runId:run.runId,trigger:run.trigger,state:run.state,outcome:run.outcome??null,cause:run.cause??null,interruptedPhase:run.interruptedPhase??null,startedAt:run.startedAt,endedAt:run.finishedAt||run.closedAt||null,checkpoint:clone(run.checkpoint||{})});
 const withRecent=run=>({...run,recent:[summaryOf(run),...(run.recent||[])].slice(0,RECENT)});
 // Closed as `unknown`, never resumed. Two consecutive interrupted runs that died in the same phase at the same
 // checkpoint isolate the pipeline: starts answer `isolated` until an owner-approved manual start clears it.
 function closeStale(run,cause,now){
  const at=iso(now),previous=(run.recent||[])[0];
  const isolation=cause==='interrupted'&&previous?.cause==='interrupted'&&previous.interruptedPhase===run.phase&&sameCheckpoint(previous.checkpoint,run.checkpoint)
   ?{since:at,phase:run.phase,checkpoint:clone(run.checkpoint),runIds:[previous.runId,run.runId]}:run.isolation||null;
  return withRecent({...run,state:'unknown',cause,interruptedPhase:run.phase,closedAt:at,updatedAt:at,lease:{step:null,expiresAt:null},isolation});
 }
 function finish(run,now){
  const at=iso(now),diaryOutcome=run.diary?.outcome??null,pages=run.checkpoint?.diaryPagesRead??0;
  // A Diary that confirmed no page is not a success, including a summary that is not one of the named errors. `partial` is a step budget, not a completed empty read.
  const empty=pages===0&&!!diaryOutcome&&diaryOutcome!=='partial'&&!DIARY_ERRORS.includes(diaryOutcome);
  const failed=DIARY_ERRORS.includes(diaryOutcome)||empty;
  // A recorded diary outcome is the cause when it failed, and null when the page was read. `diary_off` is only a
  // missing summary. The retired binding does not take that path (ADR 0075).
  return withRecent({...run,state:failed?'error':'finished',phase:'done',outcome:diaryOutcome,cause:failed?(DIARY_ERRORS.includes(diaryOutcome)?diaryOutcome:'failed'):diaryOutcome?null:'diary_off',finishedAt:at,updatedAt:at,lease:{step:null,expiresAt:null}});
 }

 // AIR-361: one aggregated `ratings` event per terminal run, in the shared Events Log (R2). The run record in D1 is the durable
 // source: the event is built from the committed terminal state only, with an id derived from the runId (never the instance, the
 // hour or the generation time) and the time the run really ended. D1 and R2 are not atomic, so delivery is reconciled: written
 // right after the terminal commit, again whenever the record is looked at by a start, a terminal read of the executor or the
 // next call, marked on the run once delivered, and carried (bounded) on the next run record when it cannot be delivered before
 // that record is replaced. Delivery never reads Diary, never repeats a step and never changes the run's outcome.
 const EVENT_STATES=['finished','error','unknown'],EVENT_CAUSES=['failed','blocked','rate_limited','interrupted','abandoned','diary_off'];
 // Delivery is attempted at a bounded rate, never given up on: an undelivered event stays owed with a retry time (15 minutes doubling
 // to a day). Only when more than EVENT_PENDING_MAX outcomes are owed at once (two months of daily runs with the Events Log
 // unreachable) is the oldest discarded, and `eventsDropped` on the run record counts it, so the loss is visible.
 const EVENT_PENDING_MAX=60,EVENT_RETRY_BASE_MS=15*MIN_MS,EVENT_RETRY_MAX_MS=24*60*MIN_MS;
 // AIR-1108: an event is news. A run that finished cleanly and changed nothing has nothing to report; an error, an interruption, a diary that was off or gapped, and any counted change stay.
 function ratingsNews(event){
  if(!event||event.state!=='finished'||event.cause||event.feed_gap||event.details||!event.diary)return true;
  const {diary,removal}=event;
  return !!(diary.added||diary.updated||diary.written||diary.conflicts||(diary.unresolvedNew??diary.unresolved)>0||removal?.rated||removal?.resolved);
 }
 function ratingsEventOf(run,{slotOwned=false}={}){
  if(!run?.runId||!EVENT_STATES.includes(run.state))return null;
  // AIR-570 / ADR 0186: a run started by a Letterboxd Sync slot reports through the slot's own `ratings` Event (the slot outbox), never through this pipeline: one Event source, no duplicate.
  // The Sync itself asks for the same AIR-361 contract with `slotOwned` and freezes it into its outbox row.
  if(run.slotKey&&!slotOwned)return null;
  const ended=Date.parse(run.finishedAt||run.closedAt||'');if(!Number.isFinite(ended))return null;
  const n=value=>Number.isInteger(value)&&value>=0?value:0,diary=run.diary||null,counts=diary?.counts||{},facts=diary?.facts||{},lookup=run.removal?.lookup||{};
  const cause=EVENT_CAUSES.includes(run.cause)?run.cause:null;
  // AIR-694: a run closed as `unknown` never confirmed what it did not finish. A group is reported only when its phase confirmed it (Diary: the step summary with its counts and facts was committed; removal: a removal step committed its settled/lookup counters). A checkpoint, a planned or applied page record or an intents-only container is NOT evidence of an aggregate, otherwise it is null = unknown, never zero. The phase the run was interrupted in is exported with it.
  const unknownRun=run.state==='unknown',diaryKnown=!unknownRun||(!!run.diary?.counts&&!!run.diary?.facts),removalKnown=!unknownRun||!!(run.removal?.settled||run.removal?.lookup);
  // Removal counters do not overlap: `rated` counts removed films whose rating was found in this run (by Diary or by a member-page
  // lookup), `resolved` counts removal references of the Events Log that were settled with a rating (including films rated earlier).
   const event={id:run.runId+'-ratings',type:'ratings',at:new Date(ended).toISOString(),runId:run.runId,trigger:run.trigger==='manual'?'manual':'scheduled',state:run.state,cause,
   ...(Number(run.publicationMode)===2?{pub:2}:{}),
   coverage:diary?.historicalCoverage==='incomplete'?'recent_window':null,
   ...(unknownRun&&['diary','removal'].includes(run.interruptedPhase)?{interruptedPhase:run.interruptedPhase}:{}),
   diary:diary&&diaryKnown?{pages:n(counts.pages),rows:n(counts.rows),added:n(counts.added),updated:n(counts.updated),written:n(facts.written),unchanged:n(facts.unchanged),skipped:n(facts.skipped),conflicts:n(facts.conflicts),...(n(counts.tv)?{tv:counts.tv}:{}),...(n(counts.unresolved)?{unresolved:counts.unresolved}:{}),...(Number.isInteger(diary.unmatchedNew)&&(diary.unmatchedNew||n(counts.unresolved))?{unresolvedNew:diary.unmatchedNew}:{})}:null,
   ...(diary?.feedGap?{feed_gap:diary.feedGap}:{}),
   removal:removalKnown?{pending:n(run.pinned?.removalPending),checked:n(lookup.checked),rated:n(diary?.removalResolved)+n(lookup.rated),resolved:n(run.removal?.settled?.resolved)}:null,
   ...detailsOf(run)};
  // A slot's run is always handed to the slot, which decides for itself (`slotEventNews` in letterboxd-sync.js). A standalone run with no news owes nothing.
  return slotOwned||ratingsNews(event)?event:null;
 }
 // AIR-393: optional `details`, only for the films this run changed. Absent for a run that changed none (or one recorded before this
 // field): the event is then the short summary it always was.
 function detailsOf(run){
  // The stored contributions keep every confirmed film (a page holds about 50, the hard ceiling is STORE_CAP per group), so the exact count is known when the
  // event is built: it shows the first CHANGES_CAP films and counts the rest. Past the ceiling the count is a lower bound and the event says it is incomplete.
  // AIR-443: a page contribution written before this change has no `news` marker: its `rated` list held Diary reconciliation (a rating the user was told about earlier) and
  // its `resolved` list held settled references, so neither can be told from news and neither is passed on. The removal contribution (`removal.changes`) held lookups only.
  const pages=Object.keys(run?.diary?.pageChanges||{}).sort().map(key=>run.diary.pageChanges[key]).filter(page=>page&&page.state==='applied').map(page=>page.news===2?page:{...page,rated:[],resolved:[],more:{...(page.more||{}),rated:0,resolved:0}});
  const merged=[...pages,run?.removal?.changes].reduce((all,part)=>part?mergeChanges(all,part,STORE_CAP):all,mergeChanges(null,null,STORE_CAP));
  // The user-facing lists are news: a first fact (`added`), a real change (`updated`) and a rating first found for a removed film by a lookup (`rated`), each film once. `resolved` is
  // service work (the `removal.resolved` counter keeps that measure) and is not listed, and neither is a `rated` film that the run already reported as `added` or `updated`.
  const reported=new Set([...merged.added,...merged.updated].map(item=>item.id));
  merged.rated=merged.rated.filter(item=>!reported.has(item.id));merged.resolved=[];delete merged.more.resolved;
  // Incompleteness is judged on what the event can show: the hidden bookkeeping groups do not make it incomplete.
  const incomplete=pages.some(page=>page.incomplete===true)||Object.values(merged.more).some(count=>count>0);
  const shown={},more={};
  for(const group of CHANGE_GROUPS){
   const list=merged[group];if(list.length)shown[group]=list.slice(0,CHANGES_CAP).map(({titleLocked,...item})=>item);
   const rest=list.length-Math.min(list.length,CHANGES_CAP)+(merged.more[group]||0);if(rest>0)more[group]=rest;
  }
  if(!Object.keys(shown).length&&!Object.keys(more).length)return incomplete?{details:{incomplete:true}}:{};
  return {details:{...(incomplete?{incomplete:true}:{}),...shown,...(Object.keys(more).length?{more}:{})}};
 }
 async function deliverEvent(env,event){
  if(!event||typeof writeRatingsEvent!=='function')return false;
  try{const result=await writeRatingsEvent(env,event);return result!=='failed';}catch{return false;}
 }
 const retryDelay=attempts=>Math.min(EVENT_RETRY_MAX_MS,EVENT_RETRY_BASE_MS*2**Math.min(attempts,7));
 // What a terminal record owes: the events already pending on it, plus its own when it is not marked delivered.
 function owedEvents(run){
  const list=(Array.isArray(run?.pendingEvents)?run.pendingEvents:[]).filter(item=>item?.event?.id);
  const own=run&&!run.ratingsEventAt?ratingsEventOf(run):null;
  if(own&&!list.some(item=>item.event.id===own.id))list.push({event:own,attempts:0,nextAt:0});
  return list;
 }
 // The pending list for the record that replaces `base`, bounded; the discarded count stays on the record.
 function carryOwed(base){
  const owed=owedEvents(base),dropped=Math.max(0,owed.length-EVENT_PENDING_MAX);
  return {pendingEvents:owed.slice(dropped),eventsDropped:(base?.eventsDropped||0)+dropped};
 }
 // Delivers what is due for the committed record as it stands and marks it. Never throws; a lost compare-and-swap only means a
 // later look repeats the same idempotent puts.
 async function reconcileEvent(env,now=Date.now()){
  const {object,value:run}=await read(env,KEYS.run);
  if(!run)return {written:0};
  const pending=Array.isArray(run.pendingEvents)?run.pendingEvents:[],keep=[];let written=0,changed=false;
  for(const item of pending){
   if(!item?.event?.id)continue;
   if(Number(item.nextAt||0)>now){keep.push(item);continue;}
   if(await deliverEvent(env,item.event)){written++;changed=true;continue;}
   keep.push({event:item.event,attempts:(item.attempts||0)+1,nextAt:now+retryDelay(item.attempts||0)});changed=true;
  }
  let marked=null;
  if(!run.ratingsEventAt){const event=ratingsEventOf(run);if(event&&await deliverEvent(env,event)){written++;marked=iso(now);changed=true;}}
  if(!changed)return {written:0};
  const next={...run,...(marked?{ratingsEventAt:marked}:{})};
  if(keep.length)next.pendingEvents=keep;else delete next.pendingEvents;
  await put(env,KEYS.run,object,next).catch(()=>null);
  return {written};
 }

 // The start of a run. `busy` never hands out the running id; a stale record is closed first.
 async function start(env,{trigger,clearIsolation=false,slotKey=null}={},now=Date.now()){
  const reply=(runId,created,nextAction,reason,extra={})=>({runId,created,nextAction,reason,...extra});
  const state=await storageState(env);
  if(!state.supported)return reply(null,false,'stop','storage_unsupported',{storage:storageOf(state)});
  let pointer=null;
  // AIR-570 / ADR 0186 decision 2: a run of a Letterboxd Sync slot reads no EPG state (the pin below is only recorded, never used); an unreadable EPG authority cannot fail it.
  if(!slotKey&&typeof PublishedEpg!=='undefined'&&typeof PublishedEpg.currentGeneration==='function'){
   const live=await PublishedEpg.currentGeneration(env);
   if(live)pointer={phase:live.phase,programmeRunId:live.programmeRunId};
  }
  if(!pointer&&!slotKey)pointer=(await read(env,EPG_GENERATION_KEY)).value;
  const pinned={programmeRunId:pointer?.phase==='published'&&pointer.programmeRunId?pointer.programmeRunId:null,removalPending:Object.values(state.queue?.films||{}).filter(entry=>entry.state==='pending').length};
  for(let attempt=0;attempt<5;attempt++){
   const {object,value:stored}=await read(env,KEYS.run);
   let base=stored,reason='started';
   if(base?.state==='running'){const stale=staleness(base,now);if(!stale)return reply(null,false,'stop','busy');base=closeStale(base,stale,now);}
   if(base?.isolation){if(clearIsolation&&trigger==='manual')base={...base,isolation:null,isolationClearedAt:iso(now)};else reason='isolated';}
   const at=iso(now);
   const carried=reason==='started'?carryOwed(base):null;
   const next=reason==='started'?{schemaVersion:RUN_SCHEMA_VERSION,runId:crypto.randomUUID(),trigger,state:'running',phase:'diary',lease:{step:null,expiresAt:null},...(typeof publicationAdmits==='function'&&publicationAdmits(env)?{publicationMode:2}:{}),
    ...(slotKey?{slotKey}:{}),startedAt:at,updatedAt:at,lastStepAt:null,finishedAt:null,closedAt:null,checkpoint:{diaryPagesRead:0,diaryNextPage:1,diaryMode:'incremental',removalChecked:0,legacyPagesLinked:0},pinned,
    outcome:null,cause:null,interruptedPhase:null,diary:null,removal:null,isolation:base?.isolation||null,...(base?.unmatched?.length?{unmatched:base.unmatched}:{}),...(base?.isolationClearedAt?{isolationClearedAt:base.isolationClearedAt}:{}),lastStartAt:at,recent:base?.recent||[],...(carried.pendingEvents.length?{pendingEvents:carried.pendingEvents}:{}),...(carried.eventsDropped?{eventsDropped:carried.eventsDropped}:{})}:base!==stored?base:null;
   if(next&&await put(env,KEYS.run,object,next)===null)continue;
   // Only the committed record is reconciled: an event is never delivered for a close that this start has not committed.
   if(next)await reconcileEvent(env,now).catch(()=>null);
   if(reason==='started')return reply(next.runId,true,'continue','started');
   return reply(null,false,'stop',reason,reason==='isolated'?{isolation:base.isolation}:{});
  }
  throw new Error('Ratings run changed during start');
 }

 // One bounded step of the run named by runId. `clock` reads the time at each lease check (tests
 // drive it); `now` is the time the step begins.
 async function step(env,{runId}={},{now=Date.now(),clock=()=>Date.now()}={}){
  const reply=(run,nextAction,reason,extra={})=>({runId:run?.runId??null,state:run?.state??null,phase:run?.phase??null,nextAction,reason,nextCatchUpAt:null,step:null,summary:null,...extra});
  const storage=await storageState(env);
  if(!storage.supported)return reply(null,'stop','storage_unsupported',{storage:storageOf(storage)});
  const stepId=crypto.randomUUID();
  let owned=null;
  for(let attempt=0;attempt<5&&!owned;attempt++){
   const {object,value:run}=await read(env,KEYS.run);
   if(!run)return reply(null,'stop','not_running');
   if(run.runId!==runId)return reply(null,'stop','run_mismatch');
   if(run.state!=='running')return reply(run,'stop',run.state,{summary:{diary:run.diary,removal:run.removal}});
   if(leaseLive(run,now))return reply(run,'wait','busy',{nextCatchUpAt:run.lease.expiresAt});
   const stale=staleness(run,now);
   if(stale){const closed=closeStale(run,stale,now);if(await put(env,KEYS.run,object,closed)===null)continue;await reconcileEvent(env).catch(()=>null);return reply(closed,'stop','unknown',{cause:stale});}
   const at=iso(now),next={...run,lease:{step:stepId,expiresAt:iso(now+LEASE_MS)},updatedAt:at,lastStepAt:at};
   const saved=await put(env,KEYS.run,object,next);if(saved===null)continue;
   owned={run:next,etag:saved.etag};
  }
  if(!owned)throw new Error('Ratings run changed during step');
  const remaining=()=>Date.parse(owned.run.lease.expiresAt)-clock();
  // The only write to the run record during a step: refused once the lease has run out or another writer holds the record.
  const own=async mutate=>{
   for(let attempt=0;attempt<5;attempt++){
    if(!(remaining()>0))throw new LeaseLost('expired');
    const next=mutate(clone(owned.run));
    const saved=await put(env,KEYS.run,{etag:owned.etag},next);
    if(saved!==null){owned={run:next,etag:saved.etag};return next;}
    const {object,value}=await read(env,KEYS.run);
    if(!object||value?.state!=='running'||value.lease?.step!==stepId)throw new LeaseLost('record_taken');
    owned={run:value,etag:object.etag};
   }
   throw new LeaseLost('cas_retries');
  };
  const released=run=>({...run,lease:{step:null,expiresAt:null},updatedAt:iso(clock())});
  const stepInfo={id:stepId,phase:owned.run.phase,diaryPages:0,lookups:0};
  // AIR-694: bounded timings of this step (milliseconds since it started; numbers and enums only, never a row, URL or title), logged ONLY when the lease is lost, to tell a slow fetch from slow facts, identity or settlement work.
  const stepStart=clock(),marks={},mark=name=>{marks[name]=Math.max(0,Math.round(clock()-stepStart));};
  try{
   if(owned.run.phase==='diary'){
    const diary=await diaryPhase(env,owned.run,{stepId,own,remaining,clock,mark});
    stepInfo.diaryPages=diary.pages;
    const next=await own(run=>released({...run,phase:diary.more?'diary':'removal',diary:diary.summary,checkpoint:{...run.checkpoint,diaryNextPage:diary.next?.page??null,diaryMode:diary.next?.mode??run.checkpoint.diaryMode}}));
    return reply(next,'continue','more_work',{step:stepInfo,summary:{diary:next.diary,removal:next.removal}});
   }
   mark('removalStart');const removal=await removalPhase(env,owned.run,{own,remaining,clock,stepId});
   stepInfo.lookups=removal.lookup.checked;
   const merged=run=>({...run,removal:{settled:addCounts(run.removal?.settled,removal.settled),lookup:addCounts(run.removal?.lookup,removal.lookup),pausedUntil:removal.lookup.pausedUntil||run.removal?.pausedUntil||null,...(run.removal?.intents?.length?{intents:run.removal.intents}:{}),...removalChangeFields(run,removal.changes,stepId)}});
   const next=await own(run=>removal.more?released(merged(run)):finish(merged(run),clock()));
   if(!removal.more)await reconcileEvent(env).catch(()=>null);
   return reply(next,removal.more?'continue':'stop',removal.more?'more_work':next.state,{step:stepInfo,summary:{diary:next.diary,removal:next.removal}});
  }catch(e){
   if(e instanceof LeaseLost){
    try{console.warn(JSON.stringify({event:'ratings_step_lease_lost',runId:owned.run.runId,phase:stepInfo.phase,how:e.how,elapsedMs:Math.max(0,Math.round(clock()-stepStart)),leaseMs:LEASE_MS,diaryPages:stepInfo.diaryPages,lookups:stepInfo.lookups,marks}));}catch{}
    return reply(owned.run,'stop','lease_lost',{step:stepInfo});
   }
   try{await own(run=>released({...run,lastStepError:{at:iso(clock()),phase:run.phase,message:String(e.message).slice(0,160)}}));}catch{}
   throw e;
  }
 }
 // AIR-393: the films a run changed, kept on the run record (bounded, no Diary rows, no payload) so the terminal event can name them.
 // Groups: `added` (a new watched fact, with its rating when the entry has one), `updated` (a different rating; `from` only when the
 // earlier one was a stored number), `rated` (a removed film whose rating was found in this run) and `resolved` (a removal reference of
 // the Events Log settled with a rating). A film appears once per group. Over the cap the rest are only counted in `more`.
 const CHANGE_GROUPS=['added','updated','rated','resolved'],CHANGES_CAP=25,STORE_CAP=100,REMOVAL_INTENTS_MAX=200;
 const half=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0.5&&value<=5&&value*2%1===0?value:null;
 function changeEntry(raw){
  const id=String(raw?.id??'').trim();if(!id||id.length>64)return null;
  const title=typeof raw.title==='string'&&raw.title.trim()?raw.title.trim().slice(0,200):null,year=Number.isInteger(raw.year)&&raw.year>=1888&&raw.year<=2100?raw.year:null;
  const tmdb=/^[1-9]\d{0,11}$/.test(String(raw.tmdb??''))?String(raw.tmdb):null,rating=half(raw.rating),from=half(raw.from);
  // titleLocked stays on the run plan so a later identity label cannot fill a typed empty title. detailsOf drops it;
  // the published event stays {id, title, year, tmdb, rating, from}.
  return {id,title,year,tmdb,rating,...(raw.from!==undefined?{from}:{}),...(raw.titleLocked===true?{titleLocked:true}:{})};
 }
 function mergeChanges(base,incoming,cap=CHANGES_CAP){
  const out={added:[],updated:[],rated:[],resolved:[],more:{}};
  for(const group of CHANGE_GROUPS){
   const seen=new Set(),list=[],carried=Number.isInteger(base?.more?.[group])?base.more[group]:0,extra=Number.isInteger(incoming?.more?.[group])?incoming.more[group]:0;
   for(const raw of [...(base?.[group]||[]),...(incoming?.[group]||[])]){const item=changeEntry(raw);if(!item||seen.has(item.id))continue;seen.add(item.id);list.push(item);}
   const over=Math.max(0,list.length-cap);if(over)list.length=cap;
   out[group]=list;if(carried+extra+over>0)out.more[group]=carried+extra+over;
  }
  return out;
 }
 // The removal contribution of a step is merged once: a step id already recorded is skipped, so a repeated merge cannot count the same films twice.
 function removalChangeFields(run,incoming,stepId){
  const steps=Array.isArray(run.removal?.changeSteps)?run.removal.changeSteps:[];
  if(!incoming||steps.includes(stepId))return run.removal?.changes?{changes:run.removal.changes,changeSteps:steps}:{};
  return {changes:mergeChanges(run.removal?.changes,incoming,STORE_CAP),changeSteps:[...steps,stepId].slice(-60)};
 }
 const changeCount=changes=>CHANGE_GROUPS.reduce((n,group)=>n+(changes?.[group]?.length||0)+(changes?.more?.[group]||0),0);
 // The title of a removed film is the one its removal event carries (the event that listed it when it left the watchlist).
 async function removedLabel(env,id){
  try{
   const queue=await loadJSON(env,REMOVAL_LOOKUP_KEY),refs=(queue?.films?.[id]?.refs)||[];
   for(const ref of refs.slice(0,3)){
    const event=ref?.eventKey?await loadJSON(env,ref.eventKey):null,film=(event?.type==='watchlist'&&Array.isArray(event.removed)?event.removed:[]).find(item=>String(item?.id)===String(id));
    if(film)return {title:film.title??null,year:film.year??null};
   }
  }catch{}
  return {title:null,year:null};
 }
 // The title a change may store. A resolved canonical title wins over a prefilled title. A conflict, a missing tier and a
 // withheld redirect store no title and take nothing from the change, a removal event or a later identity label
 // (`titleLocked`). An unresolved id keeps the historical order: its own title, then the removal event, then a label.
 function ratingsChangeLabel(item,known,removal){
  const state=known?.titleState,text=value=>typeof value==='string'&&value.trim()?value.trim():null;
  const locked=state==='title_conflict'||state==='title_missing'||state==='withheld';
  if(locked)return {title:null,year:Number.isInteger(known.year)?known.year:null,tmdb:known.tmdb||null,titleLocked:true};
  if(state==='resolved'&&text(known.title))return {title:text(known.title),year:Number.isInteger(known.year)?known.year:null,tmdb:known.tmdb||null,titleLocked:true};
  return {title:text(item?.title)||text(removal?.title)||text(known?.title),year:Number.isInteger(item?.year)?item.year:Number.isInteger(removal?.year)?removal.year:Number.isInteger(known?.year)?known.year:null,tmdb:item?.tmdb||known?.tmdb||null,titleLocked:false};
 }
 async function labelledChanges(env,groups){
  const ids=CHANGE_GROUPS.flatMap(group=>(groups[group]||[]).map(item=>item.id));
  let labels=new Map();
  if(ids.length&&typeof ratingsFilmLabels==='function')try{labels=await ratingsFilmLabels(env,ids);}catch(error){if(['film_person_held','film_person_unavailable','film_person_generation_moved','canonical_read_unavailable','canonical_read_not_authoritative'].includes(error?.code))throw error;}
  const out={};
  for(const group of CHANGE_GROUPS){
   out[group]=[];
   for(const [index,item] of (groups[group]||[]).entries()){
    const known=labels.get(String(item.id))||{};
    const state=known.titleState,open=state!=='title_conflict'&&state!=='title_missing'&&state!=='withheld'&&state!=='resolved';
    // Only an unresolved id an event can show (the first 25 of a group) is named from its removal event.
    const removal=open&&!item.title&&(group==='added'||group==='rated'||group==='resolved')&&index<CHANGES_CAP?await removedLabel(env,item.id):{};
    const chosen=ratingsChangeLabel(item,known,removal);
    out[group].push({...item,...chosen});
   }
  }
  return out;
 }
 // AIR-489: a label the verified source check found, put on the planned films of the page before the event is finalised.
 // It fills an unresolved id only. A resolved title, a conflict, a missing tier and a withheld redirect stay as labelled.
 const withIdentityLabels=(plan,labels)=>{const fix=list=>(list||[]).map(item=>{if(item?.titleLocked)return item;const known=labels.get(item.id);if(!known)return item;return {...item,title:item.title||known.title||null,year:item.year??known.year??null,tmdb:item.tmdb||known.tmdb||null};});return {...plan,added:fix(plan.added),updated:fix(plan.updated),rated:fix(plan.rated)};};
 function addCounts(left,right){
  const out={...(left||{})};
  for(const [key,value] of Object.entries(right||{}))out[key]=typeof value==='number'?(out[key]||0)+value:value;
  return out;
 }

 // The Diary phase: the first page once per run (ADR 0067, ADR 0075). A run that already read it does not fetch.
 // The retired binding is not consulted. After the page: its history merge, its facts and the diary resolution of
 // queued films, the cursor join, then the run checkpoint. `more` is only a retry of that same page when the lease
 // stopped the step before the request. A failed, blocked or rate-limited page is recorded and is not treated as read.
 async function diaryPhase(env,run,{stepId,own,remaining,clock,mark=()=>{}}){
  const cp=run.checkpoint;
  const prior=run.diary||null;
  if((cp.diaryPagesRead||0)>=1)return {pages:0,more:false,next:null,summary:prior};
  const facts={films:0,written:0,unchanged:0,older:0,skipped:0,conflicts:0,rated:0,unrated:0,ambiguous:0,partial:0};
  let pagesRead=cp.diaryPagesRead||0,stepPages=0,leaseLost=null,resolved=0,unratedLids=[],identityCounts={},unmatchedNew=null;
  // AIR-393: the films this page changes are *planned* from the view before any fact is written and saved on the run record under the page's
  // key (`diary.pageChanges[page]`, state `planned`), so a kill after the facts are written cannot lose them. A plan is an intent, not a
  // receipt: only a contribution in state `applied` reaches the event, and it is made `applied` with the page checkpoint after the facts were
  // applied. On the first attempt it is narrowed to the writes that really happened. On a replay of the page (a plan already stored) it keeps
  // only what the stored view and queue show now, so a write another writer won or the page lost as older is not claimed. A page whose
  // details could not be captured is saved as `incomplete`, and the event says so, never a complete-looking list.
  const stored=prior?.pageChanges&&typeof prior.pageChanges==='object'?prior.pageChanges:{},pageNow={},planned={};
  const afterPage=async({page,rows,next,history,readAt})=>{
  mark('pageRead');
   if(!rows.length)return;
   const evidence=LetterboxdDiary.ratingEvidence(history,null,{page,rows,next}).map(item=>({...item,readAt}));
   for(const item of evidence)facts[item.ratingState]++;
   const key=String(page??1),earlier=stored[key]&&stored[key].state==='planned'?stored[key]:null;let plan=earlier,incomplete=false;const fresh=!earlier;
   if(fresh){
    try{
     const groups={added:[],updated:[],rated:[],resolved:[]};
     const named=new Map(evidence.filter(item=>!item.lid).map(item=>[item.ref,{title:item.title,year:item.year,tmdb:item.tmdb}]));
     for(const change of await LetterboxdFacts.planDiaryChanges(env,evidence))(change.kind==='added'?groups.added:groups.updated).push({id:change.lid,...(named.get(change.lid)||{}),rating:change.rating,...(change.kind==='updated'?{from:change.from}:{})});
     // AIR-443: a removed film whose rating the Diary supplies is not news here: a first fact is already `added` and a fact that exists is a rating the user was told about earlier.
     if(changeCount(groups)){
      plan={...mergeChanges(null,await labelledChanges(env,groups),STORE_CAP),state:'planned',news:2};planned[key]=plan;
      await own(current=>({...current,updatedAt:iso(clock()),diary:{...(current.diary||{}),pageChanges:{...(current.diary?.pageChanges||{}),[key]:plan}}}));
     }
    }catch(e){if(e instanceof LeaseLost){leaseLost=e.how;return;}plan=null;incomplete=true;}
   }
   mark('planned');
   const result=await LetterboxdFacts.applyDiaryEvidence(env,evidence);
   mark('factsApplied');
   for(const key of ['films','written','unchanged','older','skipped','conflicts'])facts[key]+=result[key];
   // AIR-489 / ADR 0166: the facts above are durable; only now is the source of a still unbridged id checked (bounded, never fatal, never before the facts).
   let identityLabels=new Map();
   // AIR-1302: a TV viewing already names its Film by the TV claim, so its source page is not checked for a movie id.
   if(typeof LetterboxdDiaryIdentity!=='undefined'){
    try{
     const slugs=new Map(rows.filter(row=>row.lid&&row.slug).map(row=>[row.lid,row.slug]));
     const found=await LetterboxdDiaryIdentity.resolve(env,evidence.filter(item=>item.lid&&!item.tv).map(item=>({lid:item.lid,slug:slugs.get(item.lid)||null})),{clock,remaining});
     identityLabels=found.labels;identityCounts=addCounts(identityCounts,found.counts);
    }catch{}
   }
   mark('identityDone');
   // A film the identity check has just admitted gets its kept observations as facts in this same step.
   let late={settled:{},changes:[]};
   if(result.unresolved.length)try{late=await LetterboxdFacts.attributeDiaryObservations(env);}catch{/* they stay kept; the next page read repeats this */}
   const isLate=lid=>Object.hasOwn(late.settled,lid),unresolved=result.unresolved.filter(lid=>!isLate(lid)),attributed=[...result.attributed,...late.changes],attributedLids=new Set(attributed.map(change=>change.lid));
   facts.written+=attributedLids.size;facts.unchanged+=result.unresolved.filter(lid=>isLate(lid)&&!attributedLids.has(lid)).length;
   if(unresolved.length)facts.unresolved=(facts.unresolved||0)+unresolved.length;
   unratedLids=[...new Set(evidence.filter(item=>item.rating==null&&item.lid).map(item=>item.lid))];
   // A rating that was only kept as a source observation is not stored as a fact, so it settles no removal entry.
   // A viewing of a Film without a single lid still settles the removal of any lid that Film claims (ADR 0275 decision 4).
   const byLid=[];for(const item of evidence)if(item.lid)byLid.push(item);else for(const lid of await LetterboxdDiaryFeed.lidsOfFilm?.(env,item.filmId)??[])byLid.push({...item,lid});
   const proved=byLid.filter(item=>item.lid&&item.rating!=null&&!unresolved.includes(item.ref??item.lid)).map(item=>{const ref=item.ref??item.lid;return {lid:item.lid,rating:isLate(ref)?late.settled[ref]:result.ratings[ref]??item.rating};}).filter(item=>item.rating!=null);
   let resolvedLids=new Set();
   if(proved.length){const at=iso(clock());await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{let changed=false;resolvedLids=new Set();for(const item of proved)if(resolveRemovalByDiary(q,item.lid,item.rating,at)){changed=true;resolved++;resolvedLids.add(item.lid);}return changed?q:null;});}
   if(!plan&&!incomplete&&attributed.length)plan={added:[],updated:[],rated:[],resolved:[],more:{},news:2};
   if(plan){
    try{
     if(fresh){const written=new Set((result.changes||[]).map(change=>change.lid));plan={...plan,added:plan.added.filter(item=>written.has(item.id)),updated:plan.updated.filter(item=>written.has(item.id)),rated:plan.rated.filter(item=>resolvedLids.has(item.id))};}
     else{
      const shown=await LetterboxdFacts.confirmDiaryEffects(env,plan),queue=(await read(env,REMOVAL_LOOKUP_KEY)).value;
      plan={...plan,...shown,rated:plan.rated.filter(item=>removalQueueV2(queue)&&queue.films[item.id]?.state==='rated'&&queue.films[item.id]?.lastResult==='diary'&&queue.films[item.id]?.rating===item.rating)};
     }
     // A kept observation that became a fact is reported by what it changed, also for a film no longer on the page; the plan was made while the film had no identity.
     if(attributed.length){
      const groups={added:[],updated:[],rated:[],resolved:[]},others=list=>list.filter(item=>!attributedLids.has(item.id));
      for(const change of attributed)groups[change.kind].push({id:change.lid,rating:change.rating,...(change.kind==='updated'?{from:change.from}:{})});
      plan={...plan,...mergeChanges({...plan,added:others(plan.added),updated:others(plan.updated)},await labelledChanges(env,groups),STORE_CAP)};
     }
     if(identityLabels.size)plan=withIdentityLabels(plan,identityLabels);
     pageNow[key]={...plan,state:'applied'};
    }catch{pageNow[key]={added:[],updated:[],rated:[],resolved:[],more:{},state:'applied',incomplete:true};}
   }else if(incomplete)pageNow[key]={added:[],updated:[],rated:[],resolved:[],more:{},state:'applied',incomplete:true};
  };
  // AIR-1108 / ADR 0297: an unmatched item is news only when the last page read did not hold it. The run record carries those identities to the next run; the page's set and its
  // count of new items are written with the page checkpoint, so a step killed before it repeats the comparison, and a record without the set counts every item as new.
  const onPage=async({next,unmatched})=>{
  mark('pageSaving');
   pagesRead++;stepPages++;
   try{await own(current=>{
    const known=new Set(current.unmatched||[]);unmatchedNew=unmatched.filter(key=>!known.has(key)).length;
    const {unmatched:_previous,...rest}=current;
    return {...rest,updatedAt:iso(clock()),...(unmatched.length?{unmatched:[...unmatched]}:{}),
     ...(Object.keys(pageNow).length||unmatchedNew?{diary:{...(current.diary||{}),...(unmatchedNew?{unmatchedNew}:{}),...(Object.keys(pageNow).length?{pageChanges:{...(current.diary?.pageChanges||{}),...pageNow}}:{})}}:{}),
     checkpoint:{...current.checkpoint,diaryPagesRead:pagesRead,diaryNextPage:next?.page??null,diaryMode:next?.mode??current.checkpoint.diaryMode}};
   });return true;}
   catch(e){if(e instanceof LeaseLost){leaseLost=e.how;return false;}throw e;}
  };
  // ADR 0275 decision 6: the gap is on the run record before the merge, so a killed step cannot lose it.
  const onGap=async gap=>{await own(current=>({...current,updatedAt:iso(clock()),diary:{...(current.diary||{}),feedGap:current.diary?.feedGap||gap}}));};
  const diary=await LetterboxdDiary.syncHistory(env,{now:clock(),afterPage,onGap,remaining:()=>remaining()-LEASE_MARGIN_MS,beforePage:async()=>remaining()>LEASE_MARGIN_MS,onPage,writer:{runId:run.runId,step:stepId},progressWrites:true});
  if(leaseLost)throw new LeaseLost(typeof leaseLost==='string'?leaseLost:'expired');
  const failed=DIARY_ERRORS.includes(diary.lastOutcome),more=!failed&&!!diary.next;
  const summary={outcome:diary.lastOutcome,stopReason:diary.stopReason,pagesRead,...(unmatchedNew===null?{}:{unmatchedNew}),historicalCoverage:'incomplete',...(prior?.feedGap||diary.feedGap?{feedGap:prior?.feedGap||diary.feedGap}:{}),counts:addCounts(prior?.counts,{pages:diary.counts.pages,rows:diary.counts.rows,added:diary.counts.added,updated:diary.counts.updated,tv:diary.counts.tv,unresolved:diary.counts.unresolved,conflicts:diary.counts.conflicts,overflowSuspected:diary.counts.overflowSuspected?1:0}),
   facts:addCounts(prior?.facts,{...facts,enabled:true}),...(Object.keys(identityCounts).length||prior?.identity?{identity:addCounts(prior?.identity,identityCounts)}:{}),removalResolved:(prior?.removalResolved||0)+resolved,...(Object.keys({...stored,...planned,...pageNow}).length?{pageChanges:{...stored,...planned,...pageNow}}:{}),unratedLids,resumePage:diary.cursor.resumePage??null,coverage:diary.cursor.coverage||null,at:diary.lastAttemptAt};
  return {pages:stepPages,more,next:diary.next,summary};
 }

 // The removal phase: first, while a rated legacy entry still has no finished event scan, one page of `events/items/`
 // (ADR 0071). That page only adds references for an exact film id and does not reopen the entry. Then the event writes
 // of rated entries with unresolved references, at most 100 per step, least recently checked first; the run visits each
 // reference once (those checked since the run started are skipped) and goes on with further steps while unvisited ones
 // are left, so references that never resolve neither keep a run going nor hide later ones. A legacy scan that has not
 // finished also continues, and retention does not run until it has: an unmatched legacy entry is still `refs: []` and
 // the version 1 rules would otherwise delete it. Then the retention rules, then at most five lookups per step with the
 // claim-before-request, three-attempt, 403/429 pause and expiry rules of the queue; the run goes on while due entries
 // remain. Each claim moves the entry's next attempt at least an hour ahead, so a run ends. A paused queue ends the
 // lookups for this run. The retired binding does not (ADR 0077). A confirmed stored rating resolves a due entry
 // first, at most five probes, with no claim and no member-page GET, including one a new reference just reopened.
 // A film not probed in this step is not requested. No legacy candidate means no event list.
 async function removalPhase(env,run,{own,remaining,clock,stepId}){
  // AIR-393: what this step settles or finds is written to the run record as an *intent* before the effect, and confirmed against the stored
  // queue afterwards, so a kill after the lookup or the settlement cannot lose the film. A step that died leaves its intents; the next step
  // confirms them before it starts. A film is claimed only when the queue (or the reference) shows the effect now, so an intent whose effect never
  // happened is dropped. Like the Diary replay this is a check of the stored state, not of the writer.
  const planned=[],intentKey=item=>item.kind+'|'+item.id+'|'+(item.eventKey||'');
  const plan=async list=>{
   if(!list.length)return;
   planned.push(...list);
   await own(current=>({...current,updatedAt:iso(clock()),removal:{...(current.removal||{}),intents:[...(current.removal?.intents||[]),...list].slice(-REMOVAL_INTENTS_MAX)}}));
  };
  const confirm=async(list,tag)=>{
   if(!list.length)return;
   const queue=(await read(env,REMOVAL_LOOKUP_KEY)).value,groups={added:[],updated:[],rated:[],resolved:[]};
   for(const item of list){
    const entry=removalQueueV2(queue)?queue.films[item.id]:null;
    if(item.kind==='rated'){if(entry?.state==='rated'&&half(entry.rating)!=null)groups.rated.push({id:item.id,rating:entry.rating});}
    // AIR-443: settling a removal reference with a rating that is already known is service work (the `removal.resolved` counter), not a news line.
   }
   let labelled=groups;if(changeCount(groups)){try{labelled=await labelledChanges(env,groups);}catch{}}
   const done=new Set(list.map(intentKey));
   await own(current=>({...current,updatedAt:iso(clock()),removal:{...(current.removal||{}),intents:(current.removal?.intents||[]).filter(item=>!done.has(intentKey(item))),...removalChangeFields(current,labelled,tag)}}));
  };
  const left=Array.isArray(run.removal?.intents)?run.removal.intents:[];
  if(left.length)await confirm(left,'recover:'+stepId);
  const planResolved=list=>plan(list.map(item=>({kind:'resolved',...item})));
  const legacyLink=await linkLegacyRemovalRefs(env,{limit:LEGACY_LINK_PAGE,now:clock()});
  // The counter moves only when this step's queue write committed. A lost compare-and-swap does not count another scan's page.
  if(legacyLink.advanced)await own(current=>({...current,updatedAt:iso(clock()),checkpoint:{...current.checkpoint,legacyPagesLinked:(current.checkpoint.legacyPagesLinked||0)+1}}));
  const settled=await settleRemovalRefs(env,{limit:SETTLE_PER_STEP,now:clock(),checkedBefore:run.startedAt,onPlan:planResolved});
  const finish=async value=>{await confirm(planned,'step:'+stepId);return value;};
  const lookup={checked:0,rated:0,notRated:0,failed:0,refused:0,stoppedBy:null,pausedUntil:null};
  let more=false;
  if(settled.left>0||legacyLink.more){lookup.stoppedBy=settled.left>0?'settling':'legacy_link';return finish({settled,lookup,more:true});}
  await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>removalQueueV2(q)&&pruneRemovalQueue(q,clock())?q:null);
  const budget=STEP_LOOKUPS;
  const started=clock();
  let queue=(await read(env,REMOVAL_LOOKUP_KEY)).value;
  if(!removalQueueV2(queue)){lookup.stoppedBy='queue_unsupported';return finish({settled,lookup,more});}
  if(queue.pausedUntil&&Date.parse(queue.pausedUntil)>started){lookup.stoppedBy=queue.pausedBy||'blocked';lookup.pausedUntil=queue.pausedUntil;return finish({settled,lookup,more});}
  const facts=await resolveDueRemovalFacts(env,started,{skip:run.diary?.unratedLids||[],limit:REMOVAL_FACT_BATCH,getBudget:budget,beforeEach:()=>remaining()>LEASE_MARGIN_MS});
  queue=facts.queue||queue;
  // AIR-604 (ADR 0211 decision 5): the shared Letterboxd cooldown, read BEFORE each claim so that a skip never charges an attempt. An enforced cooldown extends the queue pause to max(pausedUntil, until)
  // and stops the phase cleanly (`stoppedBy: upstream_cooldown`); the run outcome comes from the Diary part, so a skip is neither a failure nor a quarantine charge. `off` reads only the mode row.
  const cooldown=typeof UpstreamCooldown==='undefined'?null:UpstreamCooldown.createCoordinator(env,{caller:'removal-rating',now:clock});
  for(const id of facts.gettable){
   if(!(remaining()>LEASE_MARGIN_MS)){more=true;break;}
   const gate=cooldown?await cooldown.peek('letterboxd'):{skip:false};
   if(gate.skip){
    const until=iso(gate.until);
    queue=await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>removalQueueV2(q)?{...q,pausedUntil:Date.parse(q.pausedUntil||'')>gate.until?q.pausedUntil:until,pausedBy:Date.parse(q.pausedUntil||'')>gate.until?q.pausedBy:'upstream_cooldown'}:null)||queue;
    lookup.stoppedBy='upstream_cooldown';lookup.pausedUntil=queue.pausedUntil||until;break;
   }
   const t=clock(),at=iso(t),token=crypto.randomUUID();
   await plan([{kind:'rated',id}]);
   const before=queue.films[id],prior=before?{attempts:before.attempts,lastAttemptAt:before.lastAttemptAt,nextAttemptAt:before.nextAttemptAt,lastResult:before.lastResult}:null;
   queue=await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>removalQueueV2(q)&&claimRemovalEntry(q,id,t,at,token)?q:null);
   if(!removalClaimHeld(queue,id,at,token))continue;
   let result=null,error=null,skipped=null;try{result=await refreshPersonalRating(env,{id,url:queue.films[id].url});}catch(e){if(e?.code==='upstream_cooldown'&&prior)skipped=e;else error=String(e.message);}
   if(skipped){
    // AIR-604: the cooldown appeared between the pre-claim check and the real request (the plan and the claim are awaited). The claim is RELEASED: the entry returns to its exact pre-claim
    // attempt, time and result, so the skip consumes no attempt; the pause is max(pausedUntil, until).
    queue=await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{
     const held=q?.films?.[id];if(!removalQueueV2(q)||!held||held.state!=='pending'||held.claim?.token!==token)return null;
     q.films[id]={...held,...prior,claim:null};
     if(!(Date.parse(q.pausedUntil||'')>skipped.until)){q.pausedUntil=iso(skipped.until);q.pausedBy='upstream_cooldown';}
     return q;
    })||queue;
    lookup.stoppedBy='upstream_cooldown';lookup.pausedUntil=queue.pausedUntil||iso(skipped.until);break;
   }
   let accepted=false;
   queue=await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{accepted=applyRemovalOutcome(q,id,result,error,at,t,token);return accepted?q:null;});
   const entry=queue.films[id];lookup.checked++;if(!accepted)lookup.refused++;
   if(accepted&&entry?.state==='rated'){lookup.rated++;const inline=await settleRemovalRefs(env,{ids:[id],onPlan:planResolved});for(const key of ['written','resolved','waiting','mismatched'])settled[key]+=inline[key];}else if(accepted&&entry?.lastResult==='not_rated')lookup.notRated++;else if(error)lookup.failed++;
   await own(current=>({...current,updatedAt:iso(clock()),checkpoint:{...current.checkpoint,removalChecked:(current.checkpoint.removalChecked||0)+1}}));
   if(accepted&&(entry?.lastResult==='blocked'||entry?.lastResult==='rate_limited')){lookup.stoppedBy=entry.lastResult;lookup.pausedUntil=queue.pausedUntil;break;}
  }
  if(!more&&!lookup.stoppedBy){
   const after=(await read(env,REMOVAL_LOOKUP_KEY)).value;
   if(removalQueueV2(after)&&!(after.pausedUntil&&Date.parse(after.pausedUntil)>clock())&&removalDue(after,clock(),1).length)more=true;
  }
  return finish({settled,lookup,more});
 }

 // A version 1 hand-over still in sync.json (`removalLookups`): films the saved watchlist event removed get that event
 // as their reference; any other film becomes a legacy entry.
 function syncHandover(sync){
  const stored=(Array.isArray(sync?.removalRefs)?sync.removalRefs:sync?.removalRefs?.films?.length&&sync.removalRefs.ref?[sync.removalRefs]:[]).map(item=>({films:(item.films||[]).map(removalLookupFilm).filter(Boolean),ref:item.ref})).filter(item=>item.films.length&&item.ref);
  const films=(Array.isArray(sync?.removalLookups)?sync.removalLookups:[]).map(removalLookupFilm).filter(Boolean);if(!films.length)return stored;
  const event=(sync.events||[]).find(item=>item?.type==='watchlist'&&Array.isArray(item.removed));
  const removed=new Set((event?.removed||[]).map(film=>String(film.id)));
  const ref=event&&Number.isFinite(Date.parse(event.at))&&event.id?{eventKey:removalEventKey(event),sourceRunId:sync.runId,at:event.at}:null;
  return [...stored,{films:films.filter(film=>ref&&removed.has(film.id)),ref},{films:films.filter(film=>!(ref&&removed.has(film.id))),ref:null}].filter(item=>item.films.length);
 }

 // ratings_sync_status: reads only, never closes a stale run.
 function presentRun(run,now){
  if(!run)return null;
  const {lease,...rest}=run;
  return {...rest,lease:{live:leaseLive(run,now),expiresAt:lease?.expiresAt??null},stale:staleness(run,now)};
 }
 function freshnessOf(run){
  const runs=run?[...(run.state==='running'?[]:[summaryOf(run)]),...(run.recent||[])]:[];
  const latest=list=>list.map(item=>item.endedAt).filter(Boolean).sort().at(-1)||null;
  return {lastFinishedAt:latest(runs.filter(item=>['finished','error'].includes(item.state))),lastSuccessAt:latest(runs.filter(item=>item.state==='finished'))};
 }
 async function status(env,now=Date.now()){
  // The run record is read only from a served domain: a held, r2 or unreadable marker is reported, not read through (ADR 0162).
  const state=await storageState(env);
  const run=state.authority==='open'?(await read(env,KEYS.run)).value:null;
  const queue=state.queue,entries=Object.values(queue?.films||{}),cursor=state.cursor;
  return {contractVersion:CONTRACT_VERSION,switch:'separate',pipeline:pipelineOf(state.supported,run),storage:storageOf(state),
   run:presentRun(run,now),
   diary:{enabled:LetterboxdDiary.enabled(env),lastOutcome:cursor?.lastOutcome??null,stopReason:cursor?.stopReason??null,coverage:cursor?.coverage||null,historicalCoverage:cursor?.coverage?.window==='recent'?'incomplete':'unknown',overflowSuspected:cursor?.counts?.overflowSuspected===true,resumePage:cursor?.resumePage??null,lastAttemptAt:cursor?.lastAttemptAt??null,lastSuccessAt:cursor?.lastSuccessAt??null},
   removal:{schemaVersion:queue?.schemaVersion??null,lookupEnabled:true,entries:entries.length,pending:entries.filter(entry=>entry.state==='pending').length,unresolved:entries.reduce((n,entry)=>n+removalUnresolvedRefs(entry),0),unresolvedEntries:entries.filter(entry=>removalUnresolvedRefs(entry)>0).length,
    refIssues:Object.fromEntries(REMOVAL_REF_ISSUES.map(issue=>[issue,entries.reduce((n,entry)=>n+(entry.refs||[]).filter(ref=>ref.resolved!==true&&ref.issue===issue).length,0)])),
    legacy:entries.filter(entry=>entry.legacy===true).length,expired:entries.filter(entry=>entry.state==='expired').length,droppedRefs:queue?.droppedRefs||0,pausedUntil:queue?.pausedUntil&&Date.parse(queue.pausedUntil)>now?queue.pausedUntil:null},
   freshness:freshnessOf(run),orchestration:await orchestrationOf(env,now),letterboxdSync:await letterboxdSyncOf(env,now),readAt:iso(now),sideEffects:'none'};
 }
 // ADR 0186: the Letterboxd Sync slot model next to the Ratings one: null while the executor is dormant (no mode row), so today's status is unchanged. Read only; a failed read is reported, never thrown.
 async function letterboxdSyncOf(env,now){
  if(typeof LetterboxdSync==='undefined'||!env?.DB)return null;
  try{const model=await LetterboxdSync.readModel(env,{now});return model.mode==='external'&&model.health==='external'?null:model;}catch{return {mode:null,health:'unreadable',sideEffects:'none'};}
 }
 // The executor read model (ADR 0089 decision 7). A failed read is reported, never thrown into the status.
 async function orchestrationOf(env,now){
  if(typeof RatingsOrchestration==='undefined')return null;
  try{return await RatingsOrchestration.readModel(env,now);}catch{return {mode:null,health:'unknown',failure:{class:null,code:'evidence_unreadable'},sideEffects:'none'};}
 }
 // The footer's letterboxd_ratings source under the separate pipeline, from the run record alone.
 function health(run,now){
  const fresh=freshnessOf(run),failures=run?[...(run.state==='running'?[]:[summaryOf(run)]),...(run.recent||[])].filter(item=>['error','unknown'].includes(item.state)).map(item=>item.endedAt).filter(Boolean).sort():[];
  const base={lastSuccessAt:fresh.lastSuccessAt,lastFailureAt:failures.at(-1)||null};
  if(!run)return {...base,state:'unknown',code:'no_data'};
  const stale=staleness(run,now);
  if(run.isolation||stale||run.state==='unknown')return {...base,state:'degraded',code:'ratings_pending'};
  // A Diary failure is known as soon as the summary is stored, while removal is still running. Waiting for the run to close hid it behind "running" and a later false slot success.
  const diaryStop=String(run.diary?.stopReason||'');
  if(run.state==='running'&&DIARY_ERRORS.includes(run.diary?.outcome)&&run.phase==='removal'){
   const code=run.diary.outcome==='blocked'?(diaryStop.startsWith('challenge')?'ratings_challenge':'ratings_blocked'):run.diary.outcome==='rate_limited'?(diaryStop.startsWith('upstream_cooldown')?'ratings_cooldown':'ratings_rate_limit'):'ratings_failed';
   return {...base,state:run.diary.outcome==='failed'?'failed':'degraded',code,lastFailureAt:run.diary.at||base.lastFailureAt};
  }
  if(run.state==='running')return {...base,state:'running',code:'running'};
  if(run.state==='error'){
   const code=run.cause==='blocked'?(diaryStop.startsWith('challenge')?'ratings_challenge':'ratings_blocked'):run.cause==='rate_limited'?(diaryStop.startsWith('upstream_cooldown')?'ratings_cooldown':'ratings_rate_limit'):'ratings_failed';
   return {...base,state:run.cause==='failed'?'failed':'degraded',code};
  }
  return {...base,state:'ok',code:'ok'};
 }
 // The request contract of the `handle` adapter: a JSON object with only the listed fields. No HTTP route and no MCP tool reaches `handle` any more; it stays for the fence tests and the external-path gate.
 const FIELDS={start:{trigger:value=>value==='scheduled'||value==='manual',clearIsolation:value=>typeof value==='boolean'},step:{runId:value=>typeof value==='string'&&/^[A-Za-z0-9-]{1,80}$/.test(value)}};
 const REQUIRED={start:['trigger'],step:['runId']};
 function validate(action,body){
  const fields=FIELDS[action];if(!fields)return 'Unknown action';
  if(!body||typeof body!=='object'||Array.isArray(body))return 'Invalid request';
  if(Object.keys(body).some(key=>!Object.hasOwn(fields,key)))return 'Unknown field';
  for(const key of REQUIRED[action])if(body[key]===undefined)return 'Missing '+key;
  for(const [key,value] of Object.entries(body))if(!fields[key](value))return 'Invalid '+key;
  if(action==='start'&&body.clearIsolation===true&&body.trigger!=='manual')return 'clearIsolation requires trigger manual';
  return null;
 }
 // AIR-347: once the owner has closed admission or switched the domain to Cloudflare, the external writer path answers
 // `switch_in_progress` or `external_writer_fenced` and writes nothing (ADR 0089 decision 2). Reads are not gated.
 async function fencedReply(env,action,body){
  const gate=typeof RatingsOrchestration==='undefined'?{reason:null,etag:null}:await RatingsOrchestration.externalGate(env,action,body);
  if(!gate.reason)return {fenceEnv:gate.fence?{...env,ratingsFence:gate.fence}:env};
  const reason=gate.reason;
  return {reply:action==='start'?{runId:null,created:false,nextAction:'stop',reason}:{runId:body.runId,state:null,phase:null,nextAction:'stop',reason,nextCatchUpAt:null,step:null,summary:null}};
 }
 // The external writer's commits carry a soft epoch fence: the mode document's etag as read at admission. In D1 every commit
 // asserts it in its own batch, so an operation admitted before `close_admission` cannot commit after it, and the verified
 // drain needs no knowledge of operations that have not leased yet.
 async function handle(env,action,body){
  const error=validate(action,body);if(error)return {status:400,body:{error}};
  const gated=await fencedReply(env,action,body);if(gated.reply)return {status:200,body:gated.reply};
  const fe=gated.fenceEnv;
  return {status:200,body:await (action==='start'?start(fe,body):step(fe,body))};
 }
 return {KEYS,CONTRACT_VERSION,readDocument:read,writeDocument:put,ratingsEventOf,reconcileEvent,mergeChanges,detailsOf,labelledChanges,withIdentityLabels,removalChangeFields,validate,handle,LEASE_MS,LEASE_MARGIN_MS,ABANDONED_MS,STEP_LOOKUPS,SETTLE_PER_STEP,storageState,staleness,start,step,status,health,syncHandover,readRun:async env=>(await read(env,KEYS.run)).value};
})();
