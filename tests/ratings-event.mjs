// AIR-361: one aggregated `ratings` event per terminal run in the shared Events Log. Id from the runId, time from the run's real
// end, data only from the committed terminal state, no per-film detail; delivery survives a crash between the D1 terminal commit
// and the R2 put without repeating Diary, without duplicates and with bounded retries.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,diaryPages,diaryPage,diaryRow,migrated,RUN,SEPARATE,H,MIN,DAY,eventKeyOf,plain,g} from './ratings-harness.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

const T0=Date.parse('2026-11-05T15:37:00.000Z');
const eq=(actual,expected,message)=>assert.deepEqual(plain(actual),plain(expected),message);
function setup({pages=1}={}){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 const env=baseEnv(bucket,{...SEPARATE});
 migrated(bucket);
 if(pages)diaryPages(net);
 return {clock,net,bucket,ctx,env,R:g(ctx,'LetterboxdRatings')};
}
const events=bucket=>[...bucket.records.keys()].filter(key=>key.startsWith('events/items/')).sort().map(key=>({key,...bucket.records.get(key)}));
const ratings=bucket=>events(bucket).filter(event=>event.type==='ratings');
async function runOnce(R,env,clock,trigger='scheduled'){
 const started=plain(await R.start(env,{trigger}));assert.equal(started.created,true,JSON.stringify(started));
 let reply;for(let i=0;i<20;i++){reply=plain(await R.step(env,{runId:started.runId}));clock.now+=1000;if(reply.nextAction!=='continue')break;}
 return {runId:started.runId,reply};
}

// 1. A natural successful run: exactly one event with the real end time; 50 read, the written count is not the read count.
{
 const {bucket,env,R,clock,net}=setup();
 const {runId,reply}=await runOnce(R,env,clock);
 assert.equal(reply.state,'finished');
 const run=bucket.value(RUN),found=ratings(bucket);
 assert.equal(found.length,1,'one ratings event');
 const event=found[0];
 assert.equal(event.id,runId+'-ratings');assert.equal(event.runId,runId);assert.equal(event.at,run.finishedAt,'the time is the real end of the run');
 assert.equal(event.key,eventKeyOf(run.finishedAt,runId+'-ratings'),'reverse-timestamp key');
 assert.equal(event.state,'finished');assert.equal(event.cause,null);assert.equal(event.trigger,'scheduled');
 assert.equal(event.diary.rows,50,'50 rows read');assert.equal(event.diary.pages,1);
 assert.equal(event.diary.written,run.diary.facts.written);assert.ok(event.diary.written>=1,'new facts were written');
 assert.equal(event.diary.unchanged,run.diary.facts.unchanged);
 assert.equal(event.coverage,'recent_window','page one is not the whole archive');
 assert.deepEqual(Object.keys(event).sort(),['at','cause','coverage','details','diary','id','key','removal','runId','state','trigger','type'].sort(),'a stable contract: the summary plus the optional AIR-393 details');
 assert.doesNotMatch(JSON.stringify({...event,details:undefined}),/lid\d|letterboxd\.com|film/i,'no titles, ids, urls or raw data in the aggregates');
 assert.equal(event.details.added.length+event.details.more.added,event.diary.written,'every new fact is named or counted in more (the cap is 25 per group)');assert.equal(event.details.added.length,25);
 assert.doesNotMatch(JSON.stringify(event.details),/letterboxd\.com|https?:/i,'no urls in the details');
 assert.ok(bucket.value(RUN).ratingsEventAt,'the run is marked delivered');
 // 2. AIR-1108: the next successful run with nothing new is not news: no Event, nothing owed, the run record keeps its meaning.
 clock.now+=DAY;
 const second=await runOnce(R,env,clock);
 assert.notEqual(second.runId,runId);assert.equal(second.reply.state,'finished');
 assert.equal(ratings(bucket).length,1,'no Event for the no-change run');
 assert.equal(bucket.value(RUN).pendingEvents,undefined,'nothing is owed');assert.equal(bucket.value(RUN).ratingsEventAt,undefined,'nothing is claimed delivered');
 assert.equal(bucket.value(RUN).diary.facts.written,0);
 // A later start replays the terminal record and still owes nothing.
 clock.now+=DAY;await R.start(env,{trigger:'scheduled'});
 assert.equal(ratings(bucket).length,1);assert.equal(bucket.value(RUN).pendingEvents,undefined,'the replay through the next start creates no obligation');
 // An unmatched film is a problem the owner should see: a run whose only finding is diary.unresolved is news.
 clock.now+=DAY;
 // The stored viewings stay in the feed beside it, so the page shows no gap.
 const known=Array.from({length:50},(_,n)=>diaryRow(`lid${n}`,8,new Date(Date.parse('2026-10-30T00:00:00Z')-Math.floor(n/2)*DAY).toISOString().slice(0,10),String(100000+n)));
 const feed=items=>diaryPage([...items,...known]);
 net.diary.set(1,feed([{lid:null,slug:'mystery',date:'2026-11-08',stars:4,viewing:'900001'}]));
 const third=await runOnce(R,env,clock);assert.equal(third.reply.state,'finished');
 {const run=bucket.value(RUN),event=ratings(bucket).find(item=>item.runId===third.runId);
  assert.equal(run.diary.facts.written,0);assert.ok(run.diary.counts.unresolved>0,JSON.stringify(run.diary));
  assert.ok(event,'the unmatched film writes an Event');eq([event.diary.unresolved,event.diary.unresolvedNew],[1,1]);}
 // ADR 0297: only the first time. The same item still in the feed is no news; another one in its place is, although the count is the same.
 const item=viewing=>({lid:null,slug:'mystery-'+viewing,date:'2026-11-08',stars:4,viewing});
 const next=async(...viewings)=>{
  clock.now+=DAY;net.diary.set(1,feed(viewings.map(item)));
  const done=await runOnce(R,env,clock);assert.equal(done.reply.state,'finished');
  return {run:bucket.value(RUN),event:ratings(bucket).find(found=>found.runId===done.runId)};
 };
 await next('900002');// 900002 replaces the first item
 let seen=await next('900002');
 eq([seen.run.diary.counts.unresolved,seen.run.diary.unmatchedNew,seen.event,seen.run.pendingEvents],[1,0,undefined,undefined]);
 eq([R.ratingsEventOf(seen.run),R.ratingsEventOf(seen.run,{slotOwned:true}).diary.unresolvedNew],[null,0]);
 seen=await next('900003');
 eq([seen.event?.diary.unresolved,seen.event?.diary.unresolvedNew],[1,1]);
 // An item that left the feed and came back is a new one; one added beside a known one is counted alone.
 seen=await next('900002','900003');
 eq([seen.event?.diary.unresolved,seen.event?.diary.unresolvedNew],[2,1]);
 // A step that dies before its page is saved has announced nothing: the retried step still counts the item as new.
 clock.now+=DAY;net.diary.set(1,feed([item('900004')]));
 {const put=env.BUCKET.put.bind(env.BUCKET);let failed=false;
  env.BUCKET.put=async(key,body,options)=>{if(key===RUN&&!failed&&JSON.parse(body).checkpoint?.diaryPagesRead===1){failed=true;throw new Error('killed');}return put(key,body,options);};
  const started=plain(await R.start(env,{trigger:'scheduled'}));
  await assert.rejects(R.step(env,{runId:started.runId}),/killed/);env.BUCKET.put=put;
  let reply;for(let i=0;i<20;i++){reply=plain(await R.step(env,{runId:started.runId}));clock.now+=1000;if(reply.nextAction!=='continue')break;}
  assert.equal(reply.state,'finished');
  assert.equal(ratings(bucket).find(found=>found.runId===started.runId)?.diary.unresolvedNew,1);}
 // A record that no longer holds the identities says nothing about them: the item counts as new.
 {const {unmatched,...rest}=bucket.value(RUN);eq(unmatched,['viewing:900004']);await env.BUCKET.put(RUN,JSON.stringify(rest));}
 seen=await next('900004');
 assert.equal(seen.event?.diary.unresolvedNew,1);
 // The status is a read: it writes no event.
 const before=bucket.writes().length;await R.status(env);assert.equal(bucket.writes().length,before,'status writes nothing');
}

// 3. Blocked and rate-limited Diary: an error event, never a success; no event for a run that never started.
for(const [status,cause] of [[403,'blocked'],[429,'rate_limited']]){
 const {bucket,env,R,clock,net}=setup();
 net.diary.set(1,status);
 const {runId,reply}=await runOnce(R,env,clock);
 assert.equal(reply.state,'error',String(status));
 const found=ratings(bucket);assert.equal(found.length,1);
 eq([found[0].state,found[0].cause,found[0].id],['error',cause,runId+'-ratings']);
 assert.equal(found[0].diary.written,0);
}
{
 const {bucket,env,R,clock}=setup();
 const bad=baseEnv(bucket,{...SEPARATE});bucket.records.delete('enrichment/removal-rating-lookups.json');
 assert.equal(plain(await R.start(bad,{trigger:'scheduled'})).reason,'storage_unsupported');
 assert.equal(ratings(bucket).length,0,'no run started, no event');
}

// 4. Crash/timeout after the D1 terminal commit and before the R2 put: the run is not failed, Diary is not read again, and a later
// look delivers the event once.
{
 const {bucket,env,R,clock,net}=setup();
 let failing=true;bucket.hooks.beforePut=async key=>{if(failing&&key.startsWith('events/items/'))throw new Error('R2 unavailable');};
 const {runId,reply}=await runOnce(R,env,clock);
 assert.equal(reply.state,'finished','a failed event put does not fail the run');
 assert.equal(ratings(bucket).length,0,'no event yet');
 assert.equal(bucket.value(RUN).state,'finished');assert.equal(bucket.value(RUN).ratingsEventAt,undefined,'not marked delivered');
 const fetches=net.diaryFetches().length;
 failing=false;
 const repaired=plain(await R.reconcileEvent(env));assert.equal(repaired.written,1);
 assert.equal(net.diaryFetches().length,fetches,'recovery reads no Diary');
 assert.equal(ratings(bucket).length,1);assert.equal(ratings(bucket)[0].runId,runId);assert.ok(bucket.value(RUN).ratingsEventAt);
 // Idempotent: repeats, concurrent reconciles and a second delivery of the same event create nothing new.
 await Promise.all([R.reconcileEvent(env),R.reconcileEvent(env)]);
 assert.equal(ratings(bucket).length,1);
}

// 5. The record is replaced before the event could be delivered: the event is carried on the new record and never given up on; the
// retry rate is bounded by a retry time, and the event is delivered after recovery without starting Ratings again.
{
 const {bucket,env,R,clock}=setup();
 let failing=true;bucket.hooks.beforePut=async key=>{if(failing&&key.startsWith('events/items/'))throw new Error('R2 unavailable');};
 const first=await runOnce(R,env,clock);
 clock.now+=DAY;
 const next=plain(await R.start(env,{trigger:'scheduled'}));assert.equal(next.created,true,'the failed delivery does not block the next run');
 let carried=bucket.value(RUN).pendingEvents;
 assert.equal(carried.length,1,'the earlier terminal outcome is carried, not lost');assert.equal(carried[0].event.runId,first.runId);
 assert.ok(carried[0].nextAt>clock.now-1,'the carried event has a retry time');
 const attempts=carried[0].attempts;
 // Too early: no attempt (the rate is bounded). After the retry time: one more attempt with a later retry time.
 await R.reconcileEvent(env,clock.now);assert.equal(bucket.value(RUN).pendingEvents[0].attempts,attempts,'not retried before its time');
 let probe=carried[0].nextAt;
 for(let i=0;i<12;i++){await R.reconcileEvent(env,probe);const item=bucket.value(RUN).pendingEvents[0];assert.ok(item,'never discarded by attempts');assert.ok(item.nextAt>probe,'the retry time moves later');assert.ok(item.nextAt-probe<=DAY,'each delay is capped at a day');probe=item.nextAt;}
 assert.equal(ratings(bucket).length,0);assert.equal(bucket.value(RUN).eventsDropped,undefined);
 // Recovery with no new Ratings run: the next look delivers the committed outcome once.
 failing=false;
 const recovered=plain(await R.reconcileEvent(env,probe));assert.equal(recovered.written,1);
 assert.equal(ratings(bucket).length,1);assert.equal(ratings(bucket)[0].runId,first.runId);assert.equal(bucket.value(RUN).pendingEvents,undefined);
}
// 5b. Overflow: more owed outcomes than the cap discard the oldest, and the discard is counted on the record, not silent.
{
 const {bucket,env,R,clock}=setup();
 const owed=Array.from({length:62},(_,i)=>({event:{id:'old-'+i+'-ratings',type:'ratings',at:new Date(T0-(70-i)*DAY).toISOString(),runId:'old-'+i,trigger:'scheduled',state:'finished',cause:null,coverage:'recent_window',diary:{pages:1,rows:50,added:0,updated:0,written:0,unchanged:0,skipped:50,conflicts:0},removal:{pending:0,checked:0,rated:0,resolved:0}},attempts:3,nextAt:0}));
 bucket.set(RUN,{schemaVersion:1,runId:'last',trigger:'scheduled',state:'finished',phase:'done',lease:{step:null,expiresAt:null},startedAt:new Date(T0-DAY).toISOString(),finishedAt:new Date(T0-DAY+1000).toISOString(),updatedAt:new Date(T0-DAY).toISOString(),checkpoint:{diaryPagesRead:1,diaryNextPage:null,diaryMode:'incremental',removalChecked:0,legacyPagesLinked:0},diary:{outcome:'ok',counts:{pages:1,rows:50},facts:{written:0,unchanged:0,skipped:50},historicalCoverage:'incomplete'},removal:{settled:{},lookup:{}},recent:[],pendingEvents:owed,ratingsEventAt:new Date(T0-DAY+2000).toISOString()});
 // All delivery fails while the next run starts, so the pending list is carried.
 bucket.hooks.beforePut=async key=>{if(key.startsWith('events/items/'))throw new Error('R2 unavailable');};
 const started=plain(await R.start(env,{trigger:'scheduled'}));assert.equal(started.created,true);
 const record=bucket.value(RUN);
 assert.equal(record.pendingEvents.length,60,'bounded');assert.equal(record.eventsDropped,2,'the two oldest are counted as dropped');
 assert.equal(record.pendingEvents[0].event.runId,'old-2','the oldest were the ones discarded');
 // Recovery without starting another run delivers everything that was kept.
 bucket.hooks.beforePut=null;
 await R.reconcileEvent(env,T0+DAY*10);
 assert.equal(ratings(bucket).length,60);assert.equal(bucket.value(RUN).pendingEvents,undefined);assert.equal(bucket.value(RUN).eventsDropped,2,'the diagnostic stays');
}

// 5c. No phantom event: a start whose stale-close compare-and-swap loses publishes nothing for the run it did not close.
{
 const {bucket,env,R,clock}=setup();
 const started=plain(await R.start(env,{trigger:'scheduled'}));assert.equal(started.created,true);
 clock.now+=2*H;let renewed=false;
 bucket.hooks.beforePut=async key=>{if(key===RUN&&!renewed){renewed=true;const current=bucket.value(RUN);bucket.set(RUN,{...current,updatedAt:new Date(clock.now).toISOString(),lastStepAt:new Date(clock.now).toISOString()});}};
 const raced=plain(await R.start(env,{trigger:'scheduled'}));
 assert.equal(raced.created,false);assert.equal(raced.reason,'busy','the original run was renewed and is still live');
 assert.equal(events(bucket).length,0,'no event for a close that did not commit');
 assert.equal(bucket.value(RUN).state,'running');assert.equal(bucket.value(RUN).runId,started.runId);assert.equal(bucket.value(RUN).pendingEvents,undefined);
 bucket.hooks.beforePut=null;
 // The run then finishes normally and is the only one that gets an event.
 let reply;for(let i=0;i<20;i++){reply=plain(await R.step(env,{runId:started.runId}));if(reply.nextAction!=='continue')break;}
 assert.equal(reply.state,'finished');assert.equal(ratings(bucket).length,1);assert.equal(ratings(bucket)[0].state,'finished');
}

// 5d. Removal counters do not overlap and come from committed counters.
async function removalRun({entry,eventPresent,member}){
 const {bucket,env,R,clock,net,ctx}=setup({pages:0});
 net.diary.set(1,diaryPage([diaryRow('diary-only',8,'2026-11-04','99001')],false));
 const eventAt=new Date(T0-2*H).toISOString(),key=eventKeyOf(eventAt,'run-1-watchlist');
 if(eventPresent)await ctx.writeEvent(env,{id:'run-1-watchlist',type:'watchlist',at:eventAt,total:0,baseline:false,added:[],removed:[{id:'film-x',title:'X',year:2000}]});
 migrated(bucket,{films:{'film-x':{url:'https://letterboxd.com/film/film-x/',attempts:0,enqueuedAt:new Date(T0-H).toISOString(),lastAttemptAt:null,lastResult:null,claim:null,...entry(eventAt,key)}}});
 if(member!==undefined)net.members.set('film-x',member);
 const result=await runOnce(R,env,clock);
 return {event:ratings(bucket).find(item=>item.runId===result.runId),bucket};
}
{
 // Already rated earlier; its event reference is settled in this run: handled 1, newly rated 0.
 const a=await removalRun({eventPresent:true,entry:(at,key)=>({state:'rated',rating:3,nextAttemptAt:null,lastResult:'saved',checkedAt:at,refs:[{eventKey:key,sourceRunId:'run-1',at,resolved:false}]})});
 eq([a.event.removal.rated,a.event.removal.resolved],[0,1],'already-rated entry: reference settled, nothing newly rated');
 // Newly rated by a lookup and its reference settled: both are 1, and they count different things.
 const b=await removalRun({eventPresent:true,member:4,entry:(at,key)=>({state:'pending',nextAttemptAt:new Date(T0-H).toISOString(),refs:[{eventKey:key,sourceRunId:'run-1',at,resolved:false}]})});
 eq([b.event.removal.checked,b.event.removal.rated,b.event.removal.resolved],[1,1,1]);
 // Rated by a lookup but the Events Log reference could not be settled (event missing): rated 1, handled 0.
 const c=await removalRun({eventPresent:false,member:4,entry:(at,key)=>({state:'pending',nextAttemptAt:new Date(T0-H).toISOString(),refs:[{eventKey:key,sourceRunId:'run-1',at,resolved:false}]})});
 eq([c.event.removal.rated,c.event.removal.resolved],[1,0],'a rating without a settled reference is not a handled removal');
}

// 6. An interrupted run that is closed as unknown gets an honest event at its close time, and a running run gets none.
{
 const {bucket,env,R,clock}=setup();
 const started=plain(await R.start(env,{trigger:'scheduled'}));
 assert.equal(ratings(bucket).length,0,'a running run has no event');
 clock.now+=2*H;
 const next=plain(await R.start(env,{trigger:'scheduled'}));assert.equal(next.created,true);
 const found=ratings(bucket);assert.equal(found.length,1);
 eq([found[0].state,found[0].runId],['unknown',started.runId]);assert.ok(['abandoned','interrupted'].includes(found[0].cause));
 assert.equal(found[0].at,bucket.value(RUN).recent[0].endedAt,'at the time the run was closed');
}

// 7. The Events UI: compact Russian text, counts as numbers, honest errors, escaping, legacy types unchanged.
{
 const ctx=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,JSON,console,document:{querySelector(){return null;},querySelectorAll(){return [];},documentElement:{classList:{toggle(){}}}},window:{history:{state:null,pushState(){},replaceState(){}},location:{href:'https://iptv.local/',pathname:'/',search:'',hash:''},matchMedia:()=>({matches:false}),addEventListener(){},scrollY:0,scrollTo(){}},localStorage:{getItem:()=>null,setItem(){}},fetch:()=>Promise.reject(new Error('no network'))});
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ctx);
 ctx.ev=(over={})=>({id:'r-ratings',type:'ratings',at:'2026-11-05T16:38:00.000Z',runId:'r',trigger:'scheduled',state:'finished',cause:null,coverage:'recent_window',diary:{pages:1,rows:50,added:1,updated:0,written:1,unchanged:49,skipped:0,conflicts:0},removal:{pending:0,checked:0,rated:0,resolved:0},...over});
 const html=over=>vm.runInContext('eventHTML(ev('+JSON.stringify(over||{})+'))',ctx);
 let text=html();
 assert.match(text,/Оценки обновлены/);assert.match(text,/Diary: записей проверено<\/dt><dd>50</);assert.match(text,/Новых фактов<\/dt><dd>1</);assert.match(text,/Без изменений<\/dt><dd>49</);assert.match(text,/Удалений обработано<\/dt><dd>0</);
 assert.doesNotMatch(text,/последняя страница Diary|Произошло/);assert.match(text,/datetime="2026-11-05T16:38:00.000Z"/);assert.match(text,/17:38|5 нояб/);
 text=html({removal:{pending:2,checked:1,rated:1,resolved:0}});assert.match(text,/Оценок удалённых фильмов найдено<\/dt><dd>1</);assert.match(text,/Удалений обработано<\/dt><dd>0</);
 text=html({diary:{pages:1,rows:50,added:0,updated:0,written:0,unchanged:50,skipped:0,conflicts:0}});assert.match(text,/Новых фактов<\/dt><dd>0</,'a no-change run says zero');
 text=html({state:'error',cause:'blocked',diary:{pages:0,rows:0,added:0,updated:0,written:0,unchanged:0,skipped:0,conflicts:0}});
 assert.match(text,/Оценки не обновились/);assert.match(text,/Letterboxd заблокировал запрос/);assert.doesNotMatch(text,/Оценки обновлены/);
 text=html({state:'unknown',cause:'abandoned'});assert.match(text,/Проверка оценок прервана/);assert.match(text,/Выполнение прервано/);
 text=html({cause:'<img src=x>',state:'error',diary:{rows:'<b>1</b>',written:'x'}});assert.doesNotMatch(text,/<img|<b>/,'values are not interpolated unescaped');assert.match(text,/записей проверено<\/dt><dd>неизвестно</);
 assert.match(vm.runInContext("eventHTML({id:'e',type:'epg',at:'2026-11-05T16:00:00.000Z',films:1,archive:2,future:3,broadcasts:4})",ctx),/фильм(а|ов)? из watchlist в программе/,'legacy types render as before');
}
console.log('AIR-361 ratings event: one event per run with the real end time, no-change and error runs, crash between D1 and R2, carried bounded delivery, unknown close and the Events UI passed');
