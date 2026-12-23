import assert from 'node:assert/strict';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,diaryPages,diaryPage,diaryRow,migrated,QUEUE,CURSOR,HISTORY,RUN,SEPARATE,H,MIN,DAY,eventKeyOf,film,plain,g} from './ratings-harness.mjs';

// ADR 0060 decisions 4, 5, 7 and 8, and ADR 0069: the ratings run record, its lease and checkpoints, the start and
// step answers, stale runs, isolation, scheduled starts with no minimum interval, and a status that only reads.
const T0=Date.parse('2026-10-31T08:00:00.000Z');
const eq=(actual,expected,message)=>assert.deepEqual(plain(actual),plain(expected),message);
function setup({pages=12,extra={}}={}){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 const env=baseEnv(bucket,{...SEPARATE,...extra});
 if(pages)diaryPages(net,{pages});
 return {clock,net,bucket,ctx,env,R:g(ctx,'LetterboxdRatings')};
}
const at=ms=>new Date(ms).toISOString();
async function drain(R,env,runId,limit=20){const replies=[];for(let i=0;i<limit;i++){const reply=plain(await R.step(env,{runId}));replies.push(reply);if(reply.nextAction!=='continue')break;}return replies;}
// A run always reads Diary page 1 first (ADR 0075). Removal sections publish one unrelated row so that page succeeds.
function quietDiary(net){net.diary.set(1,diaryPage([diaryRow('diary-only',8,'2026-10-29','99001')],false));}
async function finishDiary(R,env,runId){
 const step=plain(await R.step(env,{runId}));
 assert.equal(step.step.diaryPages,1,'the retired binding still reads Diary page 1');
 assert.equal(step.nextAction,'continue');assert.equal(step.phase,'removal');
 return step;
}

// 1. An absent, inline, invalid or separate binding on unsupported storage: start and step answer storage_unsupported and
// write nothing. The status reads pipeline blocked and switch separate. The binding is not consulted.
{
 const {bucket,env,R,net}=setup();
 for(const sample of [env,{...env,RATINGS_PIPELINE:undefined},{...env,RATINGS_PIPELINE:'inline'},{...env,RATINGS_PIPELINE:'Separate'}]){
  const pending=plain(await R.start(sample,{trigger:'manual'}));
  assert.equal(pending.reason,'storage_unsupported');assert.deepEqual(plain(pending.storage),{supported:false,authority:'open',queueV2:false,cursorV2:false});
  assert.equal((await R.step(sample,{runId:'x'})).reason,'storage_unsupported');
  const status=plain(await R.status(sample));
  assert.equal(status.pipeline,'blocked');assert.equal(status.switch,'separate');assert.equal(status.sideEffects,'none');
 }
 assert.equal(bucket.writes().length,0,'nothing written');assert.equal(net.fetches.length,0,'nothing requested');
 for(const value of [undefined,'off','on','garbage']){
  assert.equal(plain(await R.start({...env,LETTERBOXD_DIARY_HISTORY:value},{trigger:'manual'})).reason,'storage_unsupported',String(value));
 }
 assert.equal(net.fetches.length,0,'an unsupported start still requests nothing');
}

// 2. A run reads Diary page 1 once, even when it links a next page and the cursor still says resumePage 2, then the
// removal phase. The run finishes as a recent window: lastSuccessAt moves, reachedEnd is not claimed, and page 2 is
// never requested. The next run reads page 1 again and does not resume a backfill.
{
 const {bucket,env,R,net}=setup();
 migrated(bucket,{cursor:{resumePage:2}});
 const started=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(started.reason,'started');assert.equal(started.nextAction,'continue');assert.equal(started.created,true);
 const replies=await drain(R,env,started.runId);
 eq(replies.map(reply=>[reply.nextAction,reply.reason,reply.step?.diaryPages??null]),[['continue','more_work',1],['stop','finished',0]]);
 eq(net.diaryFetches(),['https://letterboxd.com/demo-user/rss/']);
 const run=bucket.value(RUN);
 assert.equal(run.state,'finished');assert.equal(run.phase,'done');assert.equal(run.checkpoint.diaryPagesRead,1);assert.equal(run.checkpoint.diaryNextPage,null);
 assert.equal(run.diary.outcome,'recent_window');assert.equal(run.diary.stopReason,'recent_window_only');assert.equal(run.diary.historicalCoverage,'incomplete');
 assert.equal(run.lease.step,null,'the lease is released');
 assert.equal(run.recent[0].runId,started.runId);
 assert.equal(Object.keys(bucket.value(HISTORY).entries).length,50,'one page, not the pages behind it');
 const cursor=bucket.value(CURSOR);
 assert.equal(cursor.schemaVersion,2);assert.equal(cursor.writer.runId,started.runId);
 assert.equal(cursor.resumePage,2,'the stored resume page is kept and is not a fetch plan');
 assert.equal(cursor.coverage.window,'recent');assert.equal(cursor.coverage.reachedEnd,false);
 assert.equal(cursor.lastOutcome,'recent_window');assert.ok(cursor.lastSuccessAt);
 assert.equal(cursor.counts.overflowSuspected,false,'ADR 0275: the overflow fact is a feed gap, and a first read into an empty history has none');
 assert.ok([...bucket.records.keys()].some(key=>key.startsWith('letterboxd/facts/')),'the rating facts of the page are written');
 assert.equal(net.watchlistFetches().length,0,'the ratings run never reads the watchlist');
 assert.ok(!bucket.log.some(item=>item.key==='watchlist.json'||item.key==='sync.json'||item.key==='programme.json'),'nor the sync or EPG objects');
 net.fetches.length=0;
 const second=plain(await R.start(env,{trigger:'manual'}));
 const more=await drain(R,env,second.runId);
 eq(net.diaryFetches(),['https://letterboxd.com/demo-user/rss/']);
 assert.equal(more.at(-1).reason,'finished');
 assert.equal(bucket.value(CURSOR).coverage.reachedEnd,false);assert.equal(bucket.value(CURSOR).resumePage,2);
 assert.equal(bucket.value(RUN).diary.outcome,'recent_window');
 assert.equal(bucket.value(RUN).recent.length,2);
 assert.equal(plain(await R.status(env)).diary.historicalCoverage,'incomplete');
}

// 2b. ADR 0075: absent, on, off and garbage bindings take the same Diary-first path. Exactly page 1. enabled is the capability.
for(const value of [undefined,'on','off','garbage','']){
 const {bucket,env,R,net}=setup({pages:1,extra:{LETTERBOXD_DIARY_HISTORY:value}});
 migrated(bucket);
 const started=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(bucket.value(RUN).phase,'diary',String(value));
 const replies=await drain(R,env,started.runId);
 eq(replies.map(reply=>[reply.nextAction,reply.reason,reply.step?.diaryPages??null]),[['continue','more_work',1],['stop','finished',0]],String(value));
 eq(net.diaryFetches(),['https://letterboxd.com/demo-user/rss/']);
 const run=bucket.value(RUN);
 assert.equal(run.diary.outcome,'recent_window');assert.equal(run.cause,null);assert.equal(run.state,'finished');
 assert.equal(plain(await R.status(env)).diary.enabled,true);
 assert.equal(Object.keys(bucket.value(HISTORY).entries).length,50);
}

// 3. A step whose lease is already too short reads nothing (`step_budget`) and the next step reads page 1, still not page 2.
{
 const {bucket,env,R,net,clock}=setup();
 migrated(bucket);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 const step=plain(await R.step(env,{runId},{now:clock.now,clock:()=>clock.now+R.LEASE_MS-1000}));
 assert.equal(step.step.diaryPages,0);assert.equal(step.nextAction,'continue');assert.equal(step.phase,'diary');
 assert.equal(bucket.value(CURSOR).stopReason,'step_budget');assert.equal(net.diaryFetches().length,0);
 const next=plain(await R.step(env,{runId}));
 assert.equal(next.step.diaryPages,1);
 eq(net.diaryFetches(),['https://letterboxd.com/demo-user/rss/']);
}

// 4. Diary failures of page 1 end the Diary phase and the run is an error; the removal phase still runs, and no later
// page is requested. 403 is blocked, 429 rate limited, anything else failed. A successful page is a recent window, not an error.
for(const [status,outcome,code,state] of [[403,'blocked','ratings_blocked','degraded'],[429,'rate_limited','ratings_rate_limit','degraded'],[500,'failed','ratings_failed','failed']]){
 const {bucket,env,R,net}=setup({pages:3});
 migrated(bucket);
 net.diary.set(1,status);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 const replies=await drain(R,env,runId);
 assert.equal(replies[0].phase,'removal','a failed page 1 still advances to removal');
 assert.equal(replies[0].step.diaryPages,0,'that page is not counted as read');
 assert.equal(replies.at(-1).reason,'error',outcome);
 assert.equal(replies.at(-1).state,'error',outcome);
 const run=bucket.value(RUN);
 assert.equal(run.state,'error');assert.equal(run.diary.outcome,outcome);assert.equal(run.cause,outcome);assert.equal(run.diary.pagesRead,0);
 eq(net.diaryFetches(),['https://letterboxd.com/demo-user/rss/']);
 assert.equal(bucket.value(CURSOR).lastSuccessAt,null);
 eq(R.health(run,T0),{lastSuccessAt:null,lastFailureAt:run.finishedAt,state,code});
}
{
 const {bucket,env,R,net}=setup({pages:12});
 migrated(bucket);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,runId);
 assert.equal(bucket.value(RUN).diary.outcome,'recent_window');assert.equal(bucket.value(RUN).state,'finished');
 assert.equal(R.health(bucket.value(RUN),T0).code,'ok');
 assert.equal(net.diaryFetches().length,1);
}
{
 const {bucket,env,R,net}=setup({pages:1,extra:{LETTERBOXD_DIARY_HISTORY:'off'}});
 migrated(bucket);
 net.diary.set(1,403);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(bucket.value(RUN).phase,'diary');
 const replies=await drain(R,env,runId);
 assert.equal(replies[0].phase,'removal');assert.equal(replies[0].step.diaryPages,0);
 assert.equal(replies.at(-1).reason,'error');assert.equal(replies.at(-1).state,'error');
 assert.equal(bucket.value(RUN).state,'error');assert.equal(bucket.value(RUN).cause,'blocked');assert.equal(bucket.value(RUN).diary.outcome,'blocked');
 eq(net.diaryFetches(),['https://letterboxd.com/demo-user/rss/']);
}

// 5. The removal phase: settle first, then at most five lookups with claim tokens; a rating reaches every unresolved
// removal event. A 403 pauses the queue and ends the lookups; the next run requests no member page while it is paused.
{
 const {bucket,env,R,net,ctx}=setup({pages:0,extra:{LETTERBOXD_DIARY_HISTORY:undefined}});
 const films={};
 const ids=['a','b','c','d','e','f','g'];
 const eventAt=at(T0-2*H);
 await ctx.writeEvent(env,{id:'run-1-watchlist',type:'watchlist',at:eventAt,total:0,baseline:false,added:[],removed:ids.map(id=>({id,title:id,year:2000}))});
 for(const [n,id] of ids.entries())films[id]={url:film(id).url,state:'pending',attempts:0,enqueuedAt:at(T0-H+n),nextAttemptAt:at(T0-H),lastAttemptAt:null,lastResult:null,claim:null,refs:[{eventKey:eventKeyOf(eventAt,'run-1-watchlist'),sourceRunId:'run-1',at:eventAt,resolved:false}]};
 migrated(bucket,{films});quietDiary(net);
 net.members.set('a',4);net.members.set('b','none');net.members.set('c',404);net.members.set('d',3.5);net.members.set('e',403);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(bucket.value(RUN).phase,'diary','a run starts in the Diary phase');
 await finishDiary(R,env,runId);
 const reply=plain(await R.step(env,{runId}));
 assert.equal(reply.reason,'finished');assert.equal(reply.step.lookups,5);
 eq(net.memberFetches().map(url=>url.split('/').at(-2)),['a','b','c','d','e']);
 const queue=bucket.value(QUEUE);
 eq(['a','b','c','d','e'].map(id=>[queue.films[id].state,queue.films[id].lastResult]),[['rated','saved'],['pending','not_rated'],['not_found','not_found'],['rated','saved'],['pending','blocked']]);
 assert.ok(Date.parse(queue.pausedUntil)>T0);assert.equal(queue.pausedBy,'blocked');
 eq(['a','d'].map(id=>queue.films[id].refs[0].resolved),[true,true]);
 const event=bucket.value(eventKeyOf(eventAt,'run-1-watchlist'));
 eq(event.removed.filter(item=>item.rating!=null).map(item=>[item.id,item.rating]),[['a',4],['d',3.5]]);
 assert.equal(bucket.value(RUN).removal.lookup.stoppedBy,'blocked');
 net.fetches.length=0;
 const again=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,again.runId);
 assert.equal(net.memberFetches().length,0,'a paused queue is not requested');
 assert.equal(bucket.value(RUN).removal.lookup.stoppedBy,'blocked');
 // A paused queue stays paused for an absent, off, empty, garbage or on binding. There is no lookup_off stop.
 for(const value of [undefined,'off','','garbage','on']){
  const next={...env};
  if(value===undefined)delete next.REMOVAL_RATING_LOOKUP;else next.REMOVAL_RATING_LOOKUP=value;
  const third=plain(await R.start(next,{trigger:'manual'}));
  await drain(R,next,third.runId);
  assert.equal(bucket.value(RUN).removal.lookup.stoppedBy,'blocked',String(value));
  assert.equal(net.memberFetches().length,0,'a paused queue is not requested');
 }
}

// 5f. The retired binding does not choose the lookup. A film the Diary rated is not requested. A film it did not
// rate is. Absent, on, off, empty and garbage take that same path. lookupEnabled stays the capability.
{
 for(const value of [undefined,'on','off','','garbage']){
  const {bucket,env,R,net}=setup({pages:0,extra:value===undefined?{}:{REMOVAL_RATING_LOOKUP:value}});
  if(value===undefined)delete env.REMOVAL_RATING_LOOKUP;
  const films={
   proved:{url:film('proved').url,state:'pending',attempts:0,enqueuedAt:at(T0-H),nextAttemptAt:at(T0-H),lastAttemptAt:null,lastResult:null,claim:null,refs:[]},
   missing:{url:film('missing').url,state:'pending',attempts:0,enqueuedAt:at(T0-H),nextAttemptAt:at(T0-H),lastAttemptAt:null,lastResult:null,claim:null,refs:[]},
  };
  migrated(bucket,{films});
  net.diary.set(1,diaryPage([diaryRow('proved',8,'2026-10-29','99001')],false));
  net.members.set('missing',3);
  const {runId}=plain(await R.start(env,{trigger:'manual'}));
  await finishDiary(R,env,runId);
  const reply=plain(await R.step(env,{runId}));
  assert.equal(reply.reason,'finished',String(value));
  eq(net.memberFetches().map(url=>url.split('/').at(-2)),['missing'],String(value));
  const queue=bucket.value(QUEUE);
  eq([queue.films.proved.state,queue.films.proved.lastResult,queue.films.missing.state],[ 'rated','diary','rated'],String(value));
  assert.equal((await R.status(env)).removal.lookupEnabled,true,String(value));
 }
}
{
 const {bucket,env,R,net}=setup({pages:0,extra:{REMOVAL_RATING_LOOKUP:'off'}});
 const films={due:{url:film('due').url,state:'pending',attempts:0,enqueuedAt:at(T0-H),nextAttemptAt:at(T0-H),lastAttemptAt:null,lastResult:null,claim:null,refs:[]}};
 migrated(bucket,{films});
 net.diary.set(1,403);net.members.set('due',4);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 const replies=await drain(R,env,runId);
 assert.equal(replies[0].phase,'removal');
 assert.equal(replies.at(-1).state,'error');
 assert.equal(bucket.value(RUN).cause,'blocked');
 eq(net.memberFetches().map(url=>url.split('/').at(-2)),['due']);
 assert.equal(bucket.value(QUEUE).films.due.state,'rated');
}

// 5g. ADR 0077 decision 2. A confirmed stored rating is not requested, including after addRemovalRef reopens a rated
// entry. The event receives the fact-precedence winner, not the stale queue rating. A null rating is not watched.
{
 const {bucket,env,R,net,ctx}=setup({pages:0});
 const Facts=g(ctx,'LetterboxdFacts');
 const oldAt=at(T0-2*DAY),ownerAt=at(T0-DAY),newAt=at(T0-H);
 const oldKey=eventKeyOf(oldAt,'run-known-old'),newKey=eventKeyOf(newAt,'run-known-new'),blankKey=eventKeyOf(newAt,'run-blank');
 migrated(bucket,{films:{
  known:{url:film('known').url,state:'rated',rating:3,attempts:1,enqueuedAt:oldAt,nextAttemptAt:null,lastAttemptAt:oldAt,lastResult:'saved',checkedAt:oldAt,claim:null,refs:[{eventKey:oldKey,sourceRunId:'run-old',at:oldAt,resolved:true}]},
  blank:{url:film('blank').url,state:'pending',attempts:0,enqueuedAt:newAt,nextAttemptAt:newAt,lastAttemptAt:null,lastResult:null,claim:null,refs:[]},
 }});
 await Facts.recordFilmFacts(env,'known',{watched:true,rating:3},{observedAt:oldAt,source:'letterboxd_diary',sourceRef:'diary:viewing:known'});
 await Facts.recordFilmFacts(env,'known',{rating:4.5},{observedAt:ownerAt,source:'owner'});
 await Facts.recordFilmFacts(env,'blank',{watched:true,rating:null},{observedAt:ownerAt,source:'owner'});
 assert.equal(await Facts.confirmedFilmRating(env,'known'),4.5);
 assert.equal(await Facts.confirmedFilmRating(env,'blank'),null);
 await ctx.writeEvent(env,{id:'run-known-old',type:'watchlist',at:oldAt,total:0,baseline:false,added:[],removed:[{id:'known',title:'Known',year:1999,rating:3,ratingObservedAt:oldAt}]});
 await ctx.writeEvent(env,{id:'run-known-new',type:'watchlist',at:newAt,total:0,baseline:false,added:[],removed:[{id:'known',title:'Known',year:1999}]});
 await ctx.writeEvent(env,{id:'run-blank',type:'watchlist',at:newAt,total:0,baseline:false,added:[],removed:[{id:'blank',title:'Blank',year:2002}]});
 await g(ctx,'enqueueRemovalRefs')(env,[film('known')],{eventKey:newKey,sourceRunId:'run-new',at:newAt});
 await g(ctx,'enqueueRemovalRefs')(env,[film('blank')],{eventKey:blankKey,sourceRunId:'run-new',at:newAt});
 assert.equal(bucket.value(QUEUE).films.known.state,'pending','a new reference reopens the rated entry');
 assert.equal(bucket.value(QUEUE).films.known.rating,3,'the stale queue rating stays until the fact resolves it');
 assert.equal(bucket.value(QUEUE).films.known.attempts,0);
 net.diary.set(1,diaryPage([diaryRow('other',8,'2026-10-29','99001')],false));
 net.members.set('known',1);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 await finishDiary(R,env,runId);
 const reply=plain(await R.step(env,{runId}));
 assert.equal(reply.reason,'finished');
 assert.equal(reply.step.lookups,1);
 eq(net.memberFetches().map(url=>url.split('/').at(-2)),['blank']);
 const queue=bucket.value(QUEUE);
 assert.equal(queue.films.known.state,'rated');
 assert.equal(queue.films.known.rating,4.5);
 assert.equal(queue.films.known.lastResult,'fact');
 assert.equal(queue.films.known.attempts,0,'a stored rating is not claimed');
 assert.equal(queue.films.known.claim,null);
 assert.ok(queue.films.known.refs.every(ref=>ref.resolved===true));
 assert.equal(bucket.value(newKey).removed[0].rating,4.5);
 assert.equal(bucket.value(oldKey).removed[0].rating,3,'a rating already on an event stays');
 assert.equal(queue.films.blank.state,'pending');
 assert.notEqual(queue.films.blank.state,'rated');
 assert.equal(queue.films.blank.attempts,1,'the unrated film still takes the claim');
 assert.equal(bucket.value(blankKey).removed[0].rating,undefined);
 const blankFact=bucket.value('letterboxd/facts/films/lb-blank.json');
 assert.equal(blankFact.rating.value,null);
 assert.equal(blankFact.watched.value,true,'the null rating did not become a new watched write');
 const knownShot=plain(queue.films.known),eventShot=plain(bucket.value(newKey)),blankShot=plain(queue.films.blank);
 await g(ctx,'enqueueRemovalRefs')(env,[film('known')],{eventKey:newKey,sourceRunId:'run-new',at:newAt});
 assert.equal(bucket.value(QUEUE).films.known.state,'rated','the same reference does not reopen it');
 net.fetches.length=0;
 const second=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,second.runId);
 assert.equal(net.memberFetches().length,0);
 eq(bucket.value(QUEUE).films.known,knownShot);
 eq(bucket.value(newKey),eventShot);
 eq(bucket.value(QUEUE).films.blank,blankShot);
}

// 5h. Fact probes are bounded (ADR 0077). Many due films, known and unknown, spread across continue steps. A short
// lease probes nothing and requests nothing. A known rating is never fetched. An unknown one stays within five GETs
// a step. A repeated reference does not reopen twice. The films-list floor is read once per step.
{
 const {bucket,env,R,net,ctx,clock}=setup({pages:0});
 const Facts=g(ctx,'LetterboxdFacts'),enqueue=g(ctx,'enqueueRemovalRefs');
 const known=8,unknown=8,oldAt=at(T0-2*DAY),ownerAt=at(T0-DAY);
 const films={};
 for(let i=0;i<known;i++){
  const id='k'+i,prior=at(T0-3*DAY+i*1000);
  films[id]={url:film(id).url,state:'rated',rating:3,attempts:1,enqueuedAt:prior,nextAttemptAt:null,lastAttemptAt:prior,lastResult:'saved',checkedAt:prior,claim:null,refs:[{eventKey:eventKeyOf(prior,'old-'+id),sourceRunId:'run-old',at:prior,resolved:true}]};
 }
 for(let i=0;i<unknown;i++)films['u'+i]={url:film('u'+i).url,state:'pending',attempts:0,enqueuedAt:at(T0-H+i*1000),nextAttemptAt:at(T0-H+i*1000),lastAttemptAt:null,lastResult:null,claim:null,refs:[]};
 migrated(bucket,{films});
 for(let i=0;i<known;i++){
  const id='k'+i;
  await Facts.recordFilmFacts(env,id,{watched:true,rating:3},{observedAt:oldAt,source:'letterboxd_diary',sourceRef:'diary:viewing:'+id});
  await Facts.recordFilmFacts(env,id,{rating:4.5},{observedAt:ownerAt,source:'owner'});
  const prior=at(T0-3*DAY+i*1000),reopen=T0-2*H+i*1000,reopenAt=at(reopen);
  await ctx.writeEvent(env,{id:'old-'+id,type:'watchlist',at:prior,total:0,baseline:false,added:[],removed:[{id,title:id,year:1999,rating:3,ratingObservedAt:prior}]});
  await ctx.writeEvent(env,{id:'new-'+id,type:'watchlist',at:reopenAt,total:0,baseline:false,added:[],removed:[{id,title:id,year:1999}]});
  const ref={eventKey:eventKeyOf(reopenAt,'new-'+id),sourceRunId:'run-new',at:reopenAt};
  await enqueue(env,[film(id)],ref,reopen);
  if(i===0)await enqueue(env,[film(id)],ref,reopen);
  net.members.set(id,1);
 }
 for(let i=0;i<unknown;i++){
  const id='u'+i,when=T0-H+i*1000,whenAt=at(when);
  await ctx.writeEvent(env,{id:'new-'+id,type:'watchlist',at:whenAt,total:0,baseline:false,added:[],removed:[{id,title:id,year:2001}]});
  await enqueue(env,[film(id)],{eventKey:eventKeyOf(whenAt,'new-'+id),sourceRunId:'run-new',at:whenAt},when);
  net.members.set(id,2);
 }
 assert.equal(bucket.value(QUEUE).films.k0.refs.length,2,'the same new reference is stored once');
 assert.equal(bucket.value(QUEUE).films.k0.state,'pending');
 net.diary.set(1,diaryPage([diaryRow('other',8,'2026-10-29','99001')],false));
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 await finishDiary(R,env,runId);
 const mark=bucket.log.length;
 const yielded=plain(await R.step(env,{runId},{now:clock.now,clock:()=>clock.now+R.LEASE_MS-1000}));
 assert.equal(yielded.nextAction,'continue');
 assert.equal(yielded.step.lookups,0);
 assert.equal(net.memberFetches().length,0);
 assert.ok(Object.values(bucket.value(QUEUE).films).every(entry=>entry.state==='pending'),'a short lease leaves every due entry pending');
 const yieldedOps=bucket.log.slice(mark);
 assert.equal(yieldedOps.filter(item=>item.op==='get'&&item.key.startsWith('letterboxd/facts/films/')).length,0);
 assert.equal(yieldedOps.filter(item=>item.op==='get'&&item.key==='letterboxd/facts/scans/films-list.json').length,0);
 const logAt=bucket.log.length;
 const first=plain(await R.step(env,{runId}));
 assert.equal(first.nextAction,'continue');
 assert.equal(first.step.lookups,0,'known ratings in this batch are not fetched');
 const ops=bucket.log.slice(logAt);
 assert.equal(ops.filter(item=>item.op==='get'&&item.key.startsWith('letterboxd/facts/films/')).length,5);
 assert.equal(ops.filter(item=>item.op==='get'&&item.key==='letterboxd/facts/scans/films-list.json').length,1);
 const afterFirst=bucket.value(QUEUE);
 for(let i=0;i<5;i++)assert.equal(afterFirst.films['k'+i].state,'rated','k'+i);
 for(let i=5;i<known;i++)assert.equal(afterFirst.films['k'+i].state,'pending','k'+i+' waits');
 for(let i=0;i<unknown;i++)assert.equal(afterFirst.films['u'+i].state,'pending','u'+i+' is not fetched before it is probed');
 const replies=await drain(R,env,runId);
 assert.equal(replies.at(-1).reason,'finished');
 eq(net.memberFetches().map(url=>url.split('/').at(-2)),Array.from({length:unknown},(_,i)=>'u'+i));
 assert.ok(replies.every(reply=>(reply.step?.lookups??0)<=5));
 const queue=bucket.value(QUEUE);
 for(let i=0;i<known;i++){
  const id='k'+i,reopenAt=at(T0-2*H+i*1000);
  assert.equal(queue.films[id].state,'rated');
  assert.equal(queue.films[id].rating,4.5);
  assert.equal(queue.films[id].lastResult,'fact');
  assert.equal(queue.films[id].attempts,0);
  assert.equal(bucket.value(eventKeyOf(reopenAt,'new-'+id)).removed[0].rating,4.5);
  assert.equal(bucket.value(eventKeyOf(at(T0-3*DAY+i*1000),'old-'+id)).removed[0].rating,3);
 }
 for(let i=0;i<unknown;i++)assert.equal(queue.films['u'+i].state,'rated');
 const knownShot=plain(queue.films.k0),eventShot=plain(bucket.value(eventKeyOf(at(T0-2*H),'new-k0')));
 net.fetches.length=0;
 const second=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,second.runId);
 assert.equal(net.memberFetches().length,0);
 eq(bucket.value(QUEUE).films.k0,knownShot);
 eq(bucket.value(eventKeyOf(at(T0-2*H),'new-k0')),eventShot);
}

// 5b. Settlements are bounded per step: 150 unresolved references take two steps, the lookups come after them.
{
 const {bucket,env,R,net,ctx}=setup({pages:0,extra:{LETTERBOXD_DIARY_HISTORY:undefined}});
 const films={};
 for(let r=0;r<15;r++){const eventAt=at(T0-(r+1)*H);await ctx.writeEvent(env,{id:'run-'+r+'-watchlist',type:'watchlist',at:eventAt,total:0,baseline:false,added:[],removed:Array.from({length:10},(_,n)=>({id:'s'+n,title:'S'+n,year:2000}))});}
 for(let n=0;n<10;n++)films['s'+n]={url:film('s'+n).url,state:'rated',rating:4,attempts:1,enqueuedAt:at(T0-H),nextAttemptAt:null,lastAttemptAt:null,lastResult:'saved',claim:null,refs:Array.from({length:15},(_,r)=>({eventKey:eventKeyOf(at(T0-(r+1)*H),'run-'+r+'-watchlist'),sourceRunId:'run-'+r,at:at(T0-(r+1)*H),resolved:false}))};
 films.todo={url:film('todo').url,state:'pending',attempts:0,enqueuedAt:at(T0-H),nextAttemptAt:at(T0-H),lastAttemptAt:null,lastResult:null,claim:null,refs:[]};
 migrated(bucket,{films});quietDiary(net);net.members.set('todo',2.5);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 await finishDiary(R,env,runId);
 const first=plain(await R.step(env,{runId}));
 eq([first.nextAction,first.summary.removal.settled.resolved,first.summary.removal.lookup.stoppedBy,net.memberFetches().length],['continue',100,'settling',0]);
 const second=plain(await R.step(env,{runId}));
 eq([second.reason,second.summary.removal.settled.resolved,net.memberFetches().length],['finished',150,1]);
 assert.ok(Object.values(bucket.value(QUEUE).films).every(entry=>entry.refs.every(ref=>ref.resolved)));
}

// 5c. References to events that were never written neither keep a run going nor hide a valid reference behind them:
// a run visits each reference once, least recently checked first; the missing ones stay unresolved with their issue.
{
 const {bucket,env,R,net,ctx}=setup({pages:0,extra:{LETTERBOXD_DIARY_HISTORY:undefined}});
 const films={};
 for(let n=0;n<10;n++)films['w'+n]={url:film('w'+n).url,state:'rated',rating:3,attempts:1,enqueuedAt:at(T0-H),nextAttemptAt:null,lastAttemptAt:null,lastResult:'saved',claim:null,refs:Array.from({length:15},(_,r)=>({eventKey:eventKeyOf(at(T0-(r+1)*H),'lost-'+r+'-watchlist'),sourceRunId:'lost-'+r,at:at(T0-(r+1)*H),resolved:false}))};
 const validAt=at(T0-2*H);
 await ctx.writeEvent(env,{id:'kept-watchlist',type:'watchlist',at:validAt,total:0,baseline:false,added:[],removed:[{id:'z-valid',title:'Z',year:2000}]});
 films['z-valid']={url:film('z-valid').url,state:'rated',rating:4.5,attempts:1,enqueuedAt:at(T0-H),nextAttemptAt:null,lastAttemptAt:null,lastResult:'saved',claim:null,refs:[{eventKey:eventKeyOf(validAt,'kept-watchlist'),sourceRunId:'kept',at:validAt,resolved:false}]};
 migrated(bucket,{films});quietDiary(net);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 await finishDiary(R,env,runId);
 const first=plain(await R.step(env,{runId}));
 eq([first.nextAction,first.summary.removal.settled.waiting,first.summary.removal.settled.resolved,first.summary.removal.lookup.stoppedBy],['continue',100,0,'settling'],'100 missing references come first by id');
 const second=plain(await R.step(env,{runId}));
 eq([second.reason,second.summary.removal.settled.waiting,second.summary.removal.settled.resolved,net.memberFetches().length],['finished',150,1,0],'the same run reaches the valid reference and ends');
 const queue=bucket.value(QUEUE);
 eq([queue.films['z-valid'].refs[0].resolved,bucket.value(eventKeyOf(validAt,'kept-watchlist')).removed[0].rating],[true,4.5]);
 assert.ok(Object.entries(queue.films).filter(([id])=>id!=='z-valid').every(([,entry])=>entry.refs.every(ref=>!ref.resolved&&ref.issue==='event_missing')));
 eq(plain(await R.status(env)).removal.refIssues,{event_missing:150,film_not_in_event:0,event_unrated:0,event_identity:0});
}

// 5d. Across runs: a run that stopped after its first settle step leaves the unvisited references first in line, so
// the next run reaches the valid one in its first step instead of rescanning the same hundred.
{
 const {bucket,env,R,clock,ctx,net}=setup({pages:0,extra:{LETTERBOXD_DIARY_HISTORY:undefined}});
 const films={};
 for(let n=0;n<10;n++)films['w'+n]={url:film('w'+n).url,state:'rated',rating:3,attempts:1,enqueuedAt:at(T0-H),nextAttemptAt:null,lastAttemptAt:null,lastResult:'saved',claim:null,refs:Array.from({length:10},(_,r)=>({eventKey:eventKeyOf(at(T0-(r+1)*H),'lost-'+r+'-watchlist'),sourceRunId:'lost-'+r,at:at(T0-(r+1)*H),resolved:false}))};
 const validAt=at(T0-2*H);
 await ctx.writeEvent(env,{id:'kept-watchlist',type:'watchlist',at:validAt,total:0,baseline:false,added:[],removed:[{id:'z-valid',title:'Z',year:2000}]});
 films['z-valid']={url:film('z-valid').url,state:'rated',rating:2,attempts:1,enqueuedAt:at(T0-H),nextAttemptAt:null,lastAttemptAt:null,lastResult:'saved',claim:null,refs:[{eventKey:eventKeyOf(validAt,'kept-watchlist'),sourceRunId:'kept',at:validAt,resolved:false}]};
 migrated(bucket,{films});quietDiary(net);
 const one=plain(await R.start(env,{trigger:'manual'}));
 await finishDiary(R,env,one.runId);
 const first=plain(await R.step(env,{runId:one.runId}));
 eq([first.nextAction,first.summary.removal.settled.resolved],['continue',0]);
 clock.now+=31*MIN;
 const two=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(two.reason,'started');assert.equal(bucket.value(RUN).recent[0].cause,'abandoned');
 await finishDiary(R,env,two.runId);
 const next=plain(await R.step(env,{runId:two.runId}));
 eq([next.reason,next.summary.removal.settled.resolved,next.summary.removal.settled.waiting],['more_work',1,99],'the valid reference is settled first, then the least recently checked missing ones');
 const last=plain(await R.step(env,{runId:two.runId}));
 eq([last.reason,last.summary.removal.settled.resolved,last.summary.removal.settled.waiting],['finished',1,100]);
 assert.equal(bucket.value(QUEUE).films['z-valid'].refs[0].resolved,true);
}

// 5e. Five lookups per step, not per run: twelve due films take three steps, each answering continue while due films
// remain; the run ends once none is due (each claim moves the next attempt an hour ahead).
{
 const {bucket,env,R,net}=setup({pages:0,extra:{LETTERBOXD_DIARY_HISTORY:undefined}});
 const films={},ids=Array.from({length:12},(_,n)=>'due'+String(n).padStart(2,'0'));
 for(const [n,id] of ids.entries()){films[id]={url:film(id).url,state:'pending',attempts:0,enqueuedAt:at(T0-H+n),nextAttemptAt:at(T0-H),lastAttemptAt:null,lastResult:null,claim:null,refs:[]};net.members.set(id,n%2?'none':3);}
 migrated(bucket,{films});quietDiary(net);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 const replies=await drain(R,env,runId);
 eq(replies.map(reply=>[reply.nextAction,reply.step.lookups]),[['continue',0],['continue',5],['continue',5],['stop',2]]);
 assert.equal(replies.at(-1).reason,'finished');
 eq(net.memberFetches().map(url=>url.split('/').at(-2)),ids,'every due film once, oldest first');
 assert.equal(bucket.value(RUN).checkpoint.removalChecked,12);
 assert.equal(plain(await R.status(env)).removal.pending,6,'not-rated films wait 24 hours for their next attempt');
}

// 6. A film the Diary proves resolves its queue entry without a lookup, and its removal events get the rating.
{
 const {bucket,env,R,net,ctx}=setup({pages:0});
 const eventAt=at(T0-H);
 await ctx.writeEvent(env,{id:'run-2-watchlist',type:'watchlist',at:eventAt,total:0,baseline:false,added:[],removed:[{id:'gone',title:'Gone',year:2001}]});
 migrated(bucket,{films:{gone:{url:film('gone').url,state:'pending',attempts:0,enqueuedAt:eventAt,nextAttemptAt:eventAt,lastAttemptAt:null,lastResult:null,claim:null,refs:[{eventKey:eventKeyOf(eventAt,'run-2-watchlist'),sourceRunId:'run-2',at:eventAt,resolved:false}]}}});
 net.diary.set(1,diaryPage([diaryRow('gone',9,'2026-10-29','5001'),diaryRow('other',6,'2026-10-28','5002')],false));
 net.members.set('gone',2);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,runId);
 const entry=bucket.value(QUEUE).films.gone;
 assert.equal(entry.state,'rated');assert.equal(entry.lastResult,'diary');assert.equal(entry.rating,4.5);assert.equal(entry.refs[0].resolved,true);
 assert.equal(net.memberFetches().length,0,'no lookup for a film the Diary rated');
 assert.equal(bucket.value(eventKeyOf(eventAt,'run-2-watchlist')).removed[0].rating,4.5);
 assert.equal(bucket.value(RUN).diary.removalResolved,1);
}

// 7. Concurrency and lost responses.
{
 const {bucket,env,R,clock,net}=setup();
 migrated(bucket);
 // Two starts racing: one starts, the other answers busy and never sees the running id.
 let nested=null;
 bucket.hooks.beforePut=async key=>{if(key===RUN&&!nested){nested=R.start(env,{trigger:'manual'});await nested;}};
 const outer=plain(await R.start(env,{trigger:'manual'}));
 bucket.hooks.beforePut=null;
 const inner=plain(await nested);
 eq([inner.reason,outer.reason].sort(),['busy','started']);
 const runId=(inner.runId||outer.runId);
 assert.equal([inner.runId,outer.runId].filter(Boolean).length,1,'busy returns no runId');
 // A step while another step holds the lease waits until the lease expires.
 let waited=null;
 bucket.hooks.beforeGet=async key=>{if(key==='letterboxd/diary/history.json'&&!waited){waited=plain(await R.step(env,{runId}));}};
 const first=plain(await R.step(env,{runId}));
 bucket.hooks.beforeGet=null;
 assert.equal(waited.nextAction,'wait');assert.equal(waited.reason,'busy');assert.equal(waited.nextCatchUpAt,at(clock.now+R.LEASE_MS));
 assert.equal(first.nextAction,'continue');
 // A lost response: the caller repeats the step. The diary page was already read, so the repeat is the removal phase
 // and does not fetch page 1 again.
 const fetches=net.diaryFetches().length;
 const repeat=plain(await R.step(env,{runId}));
 assert.equal(repeat.nextAction,'stop');assert.equal(bucket.value(RUN).checkpoint.diaryPagesRead,1);
 assert.equal(net.diaryFetches().length,fetches);
 // Another runId is a mismatch and writes nothing.
 const writes=bucket.writes().length;
 eq(plain(await R.step(env,{runId:'00000000-0000-4000-8000-999999999999'})).reason,'run_mismatch');
 assert.equal(bucket.writes().length,writes);
 await drain(R,env,runId);
}
// An EPG enqueue racing a removal step's claim: both changes survive in the queue.
{
 const {bucket,env,R,net,ctx}=setup({pages:0,extra:{LETTERBOXD_DIARY_HISTORY:undefined}});
 const eventAt=at(T0-H),ref={eventKey:eventKeyOf(eventAt,'run-3-watchlist'),sourceRunId:'run-3',at:eventAt};
 migrated(bucket,{films:{a:{url:film('a').url,state:'pending',attempts:0,enqueuedAt:eventAt,nextAttemptAt:eventAt,lastAttemptAt:null,lastResult:null,claim:null,refs:[{...ref,resolved:false}]}}});
 quietDiary(net);
 net.members.set('a',4);
 let raced=false;
 bucket.hooks.beforePut=async key=>{if(key===QUEUE&&!raced){raced=true;await g(ctx,'enqueueRemovalRefs')(env,[film('fresh')],{eventKey:eventKeyOf(at(T0),'run-4-watchlist'),sourceRunId:'run-4',at:at(T0)});}};
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,runId);
 bucket.hooks.beforePut=null;
 const queue=bucket.value(QUEUE);
 assert.equal(queue.films.a.state,'rated');assert.equal(queue.films.a.claim,null);
 assert.equal(queue.films.fresh.refs[0].sourceRunId,'run-4','the EPG reference is not lost');
}

// 8. A killed step leaves its lease; once it expires the run is `interrupted`, closed as `unknown` by the next start or
// step, never resumed. Two identical interruptions isolate the pipeline; only a manual start with clearIsolation clears it.
{
 const {bucket,env,R,clock,net}=setup();
 migrated(bucket);
 const kill=()=>{let dead=false;bucket.hooks.beforePut=key=>{if(dead||key===HISTORY){dead=true;throw new Error('isolate killed');}};bucket.hooks.beforeGet=()=>{if(dead)throw new Error('isolate killed');};return ()=>{bucket.hooks.beforePut=null;bucket.hooks.beforeGet=null;};};
 const interrupted=async()=>{
  const {runId}=plain(await R.start(env,{trigger:'manual'}));
  const revive=kill();await assert.rejects(R.step(env,{runId}),/killed/);revive();
  assert.ok(bucket.value(RUN).lease.step,'the dead step still holds the lease');
  const writes=bucket.writes().length,fetches=net.fetches.length;
  clock.now+=R.LEASE_MS+1;
  const status=plain(await R.status(env));
  assert.equal(status.run.stale,'interrupted');assert.equal(status.run.state,'running');assert.equal(status.run.lease.live,false);
  assert.equal(bucket.writes().length,writes,'the status closes nothing');assert.equal(net.fetches.length,fetches);
  return runId;
 };
 const first=await interrupted();
 eq(plain(await R.step(env,{runId:first})),{runId:first,state:'unknown',phase:'diary',nextAction:'stop',reason:'unknown',nextCatchUpAt:null,step:null,summary:null,cause:'interrupted'});
 assert.equal(bucket.value(RUN).interruptedPhase,'diary');assert.equal(bucket.value(RUN).isolation,null);
 const second=await interrupted();
 const isolated=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(isolated.reason,'isolated');assert.equal(isolated.runId,null);
 eq(isolated.isolation.runIds,[first,second]);assert.equal(isolated.isolation.phase,'diary');
 assert.equal(bucket.value(RUN).state,'unknown','the start closed the stale run');
 assert.equal(plain(await R.status(env)).pipeline,'isolated');
 assert.equal(R.health(bucket.value(RUN),clock.now).code,'ratings_pending');
 eq(plain(await R.handle(env,'start',{trigger:'scheduled',clearIsolation:true})),{status:400,body:{error:'clearIsolation requires trigger manual'}});
 assert.equal(plain(await R.start(env,{trigger:'scheduled'})).reason,'isolated');
 const cleared=plain(await R.start(env,{trigger:'manual',clearIsolation:true}));
 assert.equal(cleared.reason,'started');assert.equal(bucket.value(RUN).isolation,null);assert.ok(bucket.value(RUN).isolationClearedAt);
 // An abandoned run: no step for 30 minutes.
 clock.now+=R.ABANDONED_MS+1;
 assert.equal(plain(await R.status(env)).run.stale,'abandoned');
 const after=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(after.reason,'started');assert.equal(bucket.value(RUN).recent[0].cause,'abandoned');assert.equal(bucket.value(RUN).recent[0].state,'unknown');
}

// 9. A step that outlives its lease: the progress it made stays (history and cursor joins), its run record write is
// refused and the answer is lease_lost.
{
 const {bucket,env,R,clock,net}=setup();
 migrated(bucket);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 const reply=plain(await R.step(env,{runId},{now:clock.now,clock:()=>clock.now+(net.diaryFetches().length?R.LEASE_MS+1:0)}));
 assert.equal(reply.reason,'lease_lost');assert.equal(reply.nextAction,'stop');
 assert.equal(net.diaryFetches().length,1,'no request after the lease is lost');
 assert.equal(Object.keys(bucket.value(HISTORY).entries).length,50,'the page read is kept');
 assert.equal(bucket.value(CURSOR).coverage.newestWatchedDate,'2026-10-30');
 assert.equal(bucket.value(RUN).checkpoint.diaryPagesRead,0,'the run record is not written after the loss');
}

// 10. Scheduled starts have no minimum interval after a finished run or an error run. A live run is busy.
// A start that lost the compare-and-swap cannot replace the newer record. A manual start is unchanged.
{
 const {bucket,env,R,clock,net}=setup({pages:1});
 migrated(bucket);
 const first=plain(await R.start(env,{trigger:'scheduled'}));
 assert.equal(first.reason,'started');
 assert.equal(bucket.value(RUN).lastStartAt,bucket.value(RUN).startedAt);
 await drain(R,env,first.runId);
 assert.equal(bucket.value(RUN).state,'finished');
 clock.now+=2*H;
 const soon=plain(await R.start(env,{trigger:'scheduled'}));
 assert.equal(soon.reason,'started');assert.equal(soon.created,true);assert.notEqual(soon.runId,first.runId);
 assert.equal('nextStartAt' in soon,false);
 assert.equal(bucket.value(RUN).lastStartAt,at(T0+2*H));
 await drain(R,env,soon.runId);
 const manual=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(manual.reason,'started');await drain(R,env,manual.runId);
 clock.now+=MIN;
 net.diary.set(1,403);
 const failed=plain(await R.start(env,{trigger:'scheduled'}));
 assert.equal(failed.reason,'started');
 assert.equal((await drain(R,env,failed.runId)).at(-1).reason,'error');
 clock.now+=MIN;
 const afterError=plain(await R.start(env,{trigger:'scheduled'}));
 assert.equal(afterError.reason,'started');
 eq(plain(await R.start(env,{trigger:'scheduled'})),{runId:null,created:false,nextAction:'stop',reason:'busy'});
 assert.equal(bucket.value(RUN).runId,afterError.runId);assert.equal(bucket.value(RUN).state,'running');
 await drain(R,env,afterError.runId);
 let nested=null;
 bucket.hooks.beforePut=async key=>{if(key===RUN&&!nested){nested=R.start(env,{trigger:'scheduled'});await nested;}};
 const outer=plain(await R.start(env,{trigger:'scheduled'}));
 bucket.hooks.beforePut=null;
 const inner=plain(await nested);
 assert.equal(inner.reason,'started');assert.equal(outer.reason,'busy');assert.equal(outer.runId,null);
 assert.equal(bucket.value(RUN).runId,inner.runId,'the stale compare-and-swap does not replace the newer run');
 assert.ok(bucket.log.some(item=>item.op==='conflict'&&item.key===RUN));
}

// 11. The run does not need today's EPG: no published generation, no programme, the run still reads and finishes.
{
 const {bucket,env,R}=setup({pages:1});
 migrated(bucket);
 const {runId}=plain(await R.start(env,{trigger:'manual'}));
 assert.equal(bucket.value(RUN).pinned.programmeRunId,null);
 assert.equal((await drain(R,env,runId)).at(-1).reason,'finished');
}

// 12. A rating revised days later. The viewing is dated 20 Oct. The 20 Oct run stores 4.0; the 25 Oct run reads the
// same viewing id as 4.5. That observation id sorts below 4.0, and the fact and the removal event still become 4.5.
{
 const {bucket,env,R,net,ctx,clock}=setup({pages:0});
 const Facts=g(ctx,'LetterboxdFacts');
 const watched='2026-10-20T00:00:00.000Z',ref='diary:viewing:401';
 const bare=value=>Facts.observation({factKey:'lb-note',fact:'rating',value,observedAt:watched,source:'letterboxd_diary',sourceRef:ref});
 assert.ok((await bare(4.5)).observationId<(await bare(4)).observationId,'4.5 sorts below 4.0 for this film');
 clock.now=Date.parse('2026-10-20T18:00:00.000Z');
 migrated(bucket);
 net.diary.set(1,diaryPage([diaryRow('note',8,'2026-10-20','401')],false));
 const first=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,first.runId);
 const fact=()=>bucket.value('letterboxd/facts/films/lb-note.json');
 assert.equal(fact().rating.value,4);assert.equal(fact().rating.ingestedAt,'2026-10-20T18:00:00.000Z');
 const eventAt=at(clock.now+MIN);
 await ctx.writeEvent(env,{id:'run-edit-watchlist',type:'watchlist',at:eventAt,total:0,baseline:false,added:[],removed:[{id:'note',title:'Note',year:2001}]});
 await g(ctx,'enqueueRemovalRefs')(env,[film('note')],{eventKey:eventKeyOf(eventAt,'run-edit-watchlist'),sourceRunId:'run-edit',at:eventAt});
 assert.equal(bucket.value(QUEUE).films.note.state,'pending');
 clock.now=Date.parse('2026-10-25T18:00:00.000Z');
 net.diary.set(1,diaryPage([diaryRow('note',9,'2026-10-20','401')],false));
 const second=plain(await R.start(env,{trigger:'manual'}));
 await drain(R,env,second.runId);
 assert.equal(fact().rating.value,4.5);
 assert.equal(fact().rating.observedAt,watched);
 assert.equal(fact().rating.ingestedAt,'2026-10-25T18:00:00.000Z');
 assert.equal(fact().rating.sourceRef,ref);
 assert.equal(bucket.value(QUEUE).films.note.rating,4.5);
 assert.equal(bucket.value(eventKeyOf(eventAt,'run-edit-watchlist')).removed[0].rating,4.5);
 assert.equal(net.memberFetches().length,0,'the later page rates the removal; no member lookup');
 assert.equal(net.diaryFetches().length,2);
}

// ADR 0275 decision 6: a feed that shares no viewing id with a non-empty history records `feed_gap` on the run and in its ratings Event; a later run without a gap records none.
{
 const {bucket,env,R,net,clock}=setup({pages:0});
 migrated(bucket);
 const round=async(id,date)=>{net.diary.set(1,diaryPage([diaryRow(id,8,date,id==='first'?'601':'602')],false));const started=plain(await R.start(env,{trigger:'manual'}));await drain(R,env,started.runId);clock.now+=MIN;return bucket.value(RUN);};
 const events=()=>Object.entries(bucket.snapshot()).filter(([key])=>key.startsWith('events/items/')).map(([,value])=>value).filter(value=>value.type==='ratings');
 assert.equal((await round('first','2026-10-01')).diary.feedGap,undefined);
 const gap={lastStoredDate:'2026-10-01',feedOldestDate:'2026-10-20',feedNewestDate:'2026-10-20'};
 assert.deepEqual(plain((await round('second','2026-10-20')).diary.feedGap),gap);
 assert.equal((await round('second','2026-10-20')).diary.feedGap,undefined);
 assert.deepEqual(events().filter(event=>event.feed_gap).map(event=>plain(event.feed_gap)),[gap],'the fact stays on that Event');
}

console.log('Ratings run (ADR 0060, ADR 0067, ADR 0069): disabled and storage_unsupported write nothing, one Diary page per run even with a stored resume page, step_budget retries that same page, Diary blocked/rate-limited/failed and a recent window, five lookups with a 403 pause, the retired binding still looks up an unrated film and skips one the Diary rated, a stored fact rates a reopened entry without a member-page GET, fact probes stay within five films a step and yield on a short lease, Diary-resolved queue entries, a rating revised days later replaces the fact and the removal event, racing starts, a leased step, lost responses, run_mismatch, interrupted and abandoned runs closed as unknown, isolation and its manual clearing, lease_lost keeping progress, scheduled starts with no minimum interval, busy while a run is live, a stale compare-and-swap leaving the newer run, and a run without EPG passed');
