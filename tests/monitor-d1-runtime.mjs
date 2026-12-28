// AIR-1017 (ADR 0272 node N3): acceptance matrix rows of the Monitor on D1, on the real migration chain (0094) and the real runtime and policy.
// The runtime before this change is kept verbatim as `tests/fixtures/monitor-pre-air-1017.js` (the reference of the differential replay, which reads its own R2 document).
// Offline: scratch SQLite, an in-memory bucket, a fake webhook/Telegram and dead-man URL, an injected clock. Nothing calls Cloudflare or the network.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {attachMonitor,KEY} from './monitor-d1.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain,g} from './ratings-harness.mjs';

const H=3600000,MIN=60000,at=ms=>new Date(ms).toISOString(),T0=Date.parse('2026-11-06T22:00:00Z');
const OLD='tests/fixtures/monitor-pre-air-1017.js';
const BEAT='https://beat.example/ping';
function world({runtime='src/monitor.js',bucket=makeBucket(),store=null,telegram=false}={}){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+scoped('src/domain/monitor-message.js','MonitorMessage')+'\n'+(runtime===OLD?fs.readFileSync(runtime,'utf8').replace('const predictionFacts=(env,now,previous)=>guarded(',"const predictionFacts=async()=>({state:'healthy'});const retiredPredictionFacts=(env,now,previous)=>guarded("):fs.readFileSync(runtime,'utf8')),ctx);
 // AIR-892: the footer never reads the queue document; this file tests the Monitor's judgement of queue facts, so they are handed to the footer's one loader here.
 ctx.footerQueueLoad=async env=>({computed:false,raw:await (await env.BUCKET.get('enrichment/prediction-queue.json'))?.json()??null});
 const w={clock,bucket,ctx,sent:[],pings:0,answer:()=>200,onSend:null,fail:null,logs:[]};
 ctx.console={log:line=>w.logs.push(String(line)),warn(){},error(){}};
 ctx.fetch=async(url,options={})=>{
  if(String(url)===BEAT){w.pings++;return new Response('ok');}
  const body=JSON.parse(options.body);w.sent.push(body);
  if(w.onSend){const hook=w.onSend;w.onSend=null;await hook();}
  const status=w.answer(body);
  if(telegram)return new Response(JSON.stringify(status===200?{ok:true,result:{}}:{ok:false,parameters:{retry_after:3600}}),{status});
  return new Response('',{status});
 };
 w.model={mode:'cloudflare',health:'healthy',failure:null};w.onModel=null;
 ctx.RatingsOrchestration={async readModel(){if(w.onModel){const hook=w.onModel;w.onModel=null;await hook();}if(!w.model)throw new Error('unreadable');return w.model;}};
 w.env=baseEnv(bucket,{MONITOR:'on',MONITOR_HEARTBEAT_URL:BEAT,...(telegram?{MONITOR_TRANSPORT:'telegram',MONITOR_TELEGRAM_BOT_TOKEN:'123456789:'+'A'.repeat(35),MONITOR_TELEGRAM_CHAT_ID:'-100123'}:{MONITOR_WEBHOOK_URL:'https://hooks.example/alert'})});
 if(runtime!==OLD){
  w.store=store||attachMonitor({env:w.env,bucket});
  if(store){w.env.DB={prepare:sql=>store.db.prepare(sql),batch:items=>store.db.batch(items)};}
  // Fault injection at the binding: `w.fail(sql)` answering true makes that statement (or the batch that holds it) fail as D1 would.
  const inner=w.env.DB,refuse=sql=>{if(w.fail?.(sql))throw new Error('D1_ERROR: injected');};
  w.env.DB={prepare:sql=>{const real=inner.prepare(sql),guard=statement=>Object.fromEntries(['first','all','run'].map(name=>[name,async()=>{refuse(sql);return statement[name]();}]));return {...guard(real),text:real.text,bind:(...params)=>{const bound=real.bind(...params);return {text:bound.text,...guard(bound)};}};},
   batch:async items=>{for(const item of items)refuse(item.text);return inner.batch(items);}};
 }
 w.M=g(ctx,'Monitor');
 w.tick=async ms=>{clock.now=ms;return plain(await w.M.run(w.env,{now:ms}));};
 w.status=async ms=>plain(await w.M.status(w.env,ms));
 return w;
}
// AIR-1223: predictions are the footer's row; a recent productive run is a working row.
function recentRun(bucket,now){bucket.set('enrichment/latest-run.json',{runId:'run-ok',status:'complete',createdAt:at(now-40*MIN),completedAt:at(now-30*MIN),counts:{created:1,recalculated:0}});}
function healthy(bucket,{publishedAt=at(T0-3*H),runId='run-a'}={}){
 bucket.set('sync.json',{runId,stage:'complete',updatedAt:publishedAt,failures:[]});
 bucket.set('epg/published-generation.json',{programmeRunId:runId,phase:'published'});
 bucket.set('epg/resolver-continuation.json',{stage:'complete',reason:null,at:publishedAt,hopId:'hop-a',remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:runId});
 bucket.set('epg/discovery-status.json',{stage:'complete',programmeRunId:runId,hopId:'hop-a',finishedAt:publishedAt,remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0,error:null});
 bucket.set('enrichment/prediction-queue.json',{pending:[],refreshedAt:publishedAt,lastBatch:null});
 recentRun(bucket,T0);
}
const quarantine={mode:'cloudflare',health:'quarantined',quarantine:{reason:'budget_exhausted'}},fine={mode:'cloudflare',health:'healthy',failure:null},stalled={mode:'cloudflare',health:'stalled',failure:null};
const rows=w=>JSON.stringify([w.store.control(),w.store.incidents()]);
const ids=list=>list.map(item=>item.id);
// An open critical issue whose alert the channel refused: one pending message.
async function withPending(options={}){const w=world(options);healthy(w.bucket);w.model=quarantine;w.answer=()=>500;await w.tick(T0);w.answer=()=>200;w.sent.length=0;return w;}

// ---- A1: lease, read, commit, settle and release fail, each in turn: no ping; no send unless the commit had succeeded.
for(const [name,match,sends] of [
 ['lease',/SET lease_token=[?']/,0],['read',/^SELECT \* FROM monitor_control/,0],['incident read',/^SELECT \* FROM monitor_incident/,0],
 ['commit',/SET status_overall=/,0],['settle',/delivery_failure_at=/,1],['release',/SET lease_token=NULL/,1],
]){
 const w=await withPending();const pings=w.pings;
 w.fail=sql=>match.test(sql);
 const result=await w.tick(T0+H);
 assert.equal(w.pings,pings,name+': no dead-man ping');assert.equal(w.sent.length,sends,name+': sends');
 if(sends===0||name==='settle')assert.notEqual(result.saved,true,name);
 w.fail=null;
}
{
 // A domain read that fails while the Monitor state works keeps today's behaviour: the stream is unreadable and the ping is sent.
 const w=await withPending();const pings=w.pings;w.model=null;await w.tick(T0+H);assert.equal(w.pings,pings+1);
}

// ---- A3: a missing row, an unknown version or an invalid row: no write, send or ping; the rows are unchanged.
for(const [name,damage] of [
 ['missing control row','DELETE FROM monitor_control'],
 ['unknown version','UPDATE monitor_control SET contract_version=2'],
 ['invalid control row',"UPDATE monitor_control SET status_overall='healthy', status_streams='[1]'"],
 ['invalid incident row',"PRAGMA ignore_check_constraints=ON; UPDATE monitor_incident SET metrics='[]', metrics_at='2026-11-06T22:00:00.000Z'"],
]){
 const w=await withPending();const pings=w.pings;w.store.sql(damage);
 const before=rows(w),writes=w.bucket.writes().length;
 assert.deepEqual(await w.tick(T0+H),{ran:false,reason:'invalid_state'},name);
 assert.equal(rows(w),before,name+': unchanged');assert.deepEqual([w.pings,w.sent.length,w.bucket.writes().length],[pings,0,writes],name);
 assert.ok(w.logs.some(line=>line.includes('monitor_state_invalid')),name+': one fixed code');
 assert.deepEqual([(await w.status(T0+H)).stored,(await w.status(T0+H)).unavailable,(await w.M.test(w.env,T0+H)).reason],[false,true,'unavailable'],name);
}

// ---- A4: two concurrent ticks send once; a holder that lost or outlived its lease changes nothing.
{
 const w=await withPending();const pings=w.pings;w.clock.now=T0+H;
 const both=plain(await Promise.all([w.M.run(w.env,{now:T0+H}),w.M.run(w.env,{now:T0+H})]));
 assert.equal(w.sent.length,1);assert.equal(both.filter(item=>item.reason==='lease_held').length,1);assert.equal(w.pings,pings+1,'only the holder pings');
}
for(const [name,expire] of [
 ['lost before the commit',w=>w.store.sql("UPDATE monitor_control SET lease_token='other'")],
 ['expired before the commit',w=>{w.clock.now+=11*MIN;}],
]){
 const w=await withPending();const pings=w.pings;const before=JSON.stringify(w.store.incidents());
 w.onModel=async()=>expire(w);
 const result=await w.tick(T0+H);
 assert.deepEqual([result.saved,w.sent.length,w.pings],[false,0,pings],name);assert.equal(JSON.stringify(w.store.incidents()),before,name+': nothing written');
}
{
 const w=await withPending();const pings=w.pings;let before;
 w.onSend=async()=>{w.store.sql("UPDATE monitor_control SET lease_token='other'");before=rows(w);};
 const result=await w.tick(T0+H);
 assert.deepEqual([result.saved,w.pings],[false,pings]);assert.equal(rows(w),before,'the late settlement and release change nothing');
}

// ---- A5: `test` between claim and settle, including a 429 answer; two concurrent tests.
for(const limited of [false,true]){
 const w=await withPending({telegram:true});let tested;
 w.onSend=async()=>{w.answer=()=>limited?429:200;tested=plain(await w.M.test(w.env,T0+H));w.answer=()=>200;};
 const result=await w.tick(T0+H);
 assert.equal(tested.sent,!limited);assert.deepEqual([result.sent,result.saved],[1,true]);
 assert.equal(w.store.control().hold_until,limited?at(T0+2*H):null,'the hold a concurrent test set survives the settlement');
 await w.tick(T0+H+MIN*30);assert.equal(w.sent.length,2,'the incident message is not repeated');
}
{
 const w=await withPending();w.clock.now=T0+H;
 const both=plain(await Promise.all([w.M.test(w.env,T0+H),w.M.test(w.env,T0+H)]));
 assert.equal(both.filter(item=>item.sent).length,1);assert.equal(w.sent.length,1);
}

// ---- A6: a crash after the send and before the settlement: the same id is sent again, the accounting moves once.
{
 const w=await withPending();w.fail=sql=>/delivery_failure_at=/.test(sql);
 assert.equal((await w.tick(T0+H)).saved,false);w.fail=null;
 await w.tick(T0+2*H);await w.tick(T0+3*H);
 assert.equal(w.sent.length,2);assert.equal(w.sent[0].id,w.sent[1].id);
 assert.deepEqual(w.store.incidents().map(row=>[row.send_count,row.sends_today,row.msg_id]),[[1,1,null]]);
}

// ---- AIR-1193: a run that failed on its state is repeated at minutes 11, 23 and 35 (the hourly tick is at minute 8) of the same hour; nothing is repeated or sent twice, and a broken state never pings.
const retry=async(w,ms)=>{w.clock.now=ms;return plain(await w.M.retry(w.env,{now:ms}));};
const statements=w=>{const seen=[];w.fail=sql=>{seen.push(sql);return false;};return seen;};
for(const [name,match,sends,again] of [
 ['lease',/SET lease_token=[?']/,0,1],['read',/^SELECT \* FROM monitor_control/,0,1],['incident read',/^SELECT \* FROM monitor_incident/,0,1],
 ['commit',/SET status_overall=/,0,1],['settle',/delivery_failure_at=/,1,0],['release',/SET lease_token=NULL/,1,0],
]){
 const w=await withPending();const pings=w.pings;
 w.fail=sql=>match.test(sql);await w.tick(T0+H+8*MIN);
 await retry(w,T0+H+11*MIN);assert.equal(w.pings,pings,name+': no ping while the state is still failing');
 w.fail=null;const before=w.sent.length;
 await retry(w,T0+H+23*MIN);
 assert.equal(w.pings,pings+1,name+': the retry pings');assert.equal(w.sent.length-before,again,name+': only a message never sent is sent');assert.equal(w.sent.length,sends+again,name);
 assert.equal(w.store.control().lease_token,null,name);
 const seen=statements(w);assert.equal((await retry(w,T0+H+35*MIN)).reason,'done',name);assert.equal(seen.length,1,name+': one read after success');assert.equal(w.pings,pings+1,name);
}
{
 // The failed run keeps its lease: an early retry waits for it (the production case: D1 refused the commit and the release).
 const w=await withPending();const pings=w.pings;w.fail=sql=>/SET status_overall=|SET lease_token=NULL/.test(sql);await w.tick(T0+H+8*MIN);w.fail=null;
 assert.equal((await retry(w,T0+H+11*MIN)).reason,'lease_held');assert.deepEqual([w.pings,w.sent.length],[pings,0]);
 await retry(w,T0+H+23*MIN);assert.deepEqual([w.pings,w.sent.length],[pings+1,1]);
}
{
 // A healthy hour: nothing is read outside the three minutes, one row at each of them; MONITOR off reads nothing.
 const w=world();healthy(w.bucket);await w.tick(T0+8*MIN);const seen=statements(w);
 for(let minute=1;minute<60;minute+=2)await retry(w,T0+minute*MIN);
 assert.equal(seen.length,3);assert.ok(seen.every(sql=>sql==='SELECT * FROM monitor_control WHERE id=1'));assert.equal(w.pings,1);
 w.env.MONITOR='off';await retry(w,T0+H+11*MIN);assert.equal(seen.length,3);
}
// A repeat that fails after taking the lease keeps it, and the next slot is past that lease: a full repeat (11, then 23) and a confirming one (23, then 35).
for(const [name,hourly,failing,fail,ok,sends] of [
 ['repeated run','^SELECT \\* FROM monitor_incident',11,'SET status_overall=',23,1],
 ['confirming repeat','delivery_failure_at=',23,'SET lease_token=NULL',35,1],
]){
 const w=await withPending();const pings=w.pings;w.fail=sql=>new RegExp(hourly).test(sql);await w.tick(T0+H+8*MIN);
 w.fail=sql=>new RegExp(fail).test(sql);await retry(w,T0+H+failing*MIN);
 assert.ok(w.store.control().lease_token,name+': the failed repeat holds its lease');assert.equal(w.pings,pings,name);
 w.fail=null;await retry(w,T0+H+ok*MIN);assert.deepEqual([w.pings,w.sent.length,w.store.control().lease_token],[pings+1,sends,null],name);
}
{
 // A state that stays unavailable for the whole hour never pings.
 const w=await withPending();const pings=w.pings;w.fail=()=>true;await w.tick(T0+H+8*MIN);
 for(const minute of [11,23,35])await retry(w,T0+H+minute*MIN);
 assert.deepEqual([w.pings,w.sent.length],[pings,0]);
}

// ---- A7: the same facts and clock on the old and the new runtime: the same messages, ids, times, cooldowns and caps.
{
 const old=world({runtime:OLD,telegram:true}),next=world({telegram:true});
 // AIR-1223 removed the prediction rule the frozen runtime called; world() gives its predictions no verdict (monitor-predictions-footer-verdict.mjs judges them).
 const step=(hour,w)=>{
  healthy(w.bucket,{publishedAt:at(T0-3*H+(hour>=30?Math.floor(hour/24)*24*H:0)),runId:'run-'+(hour>=30?Math.floor(hour/24):0)});
  recentRun(w.bucket,T0+hour*H);
  w.model=hour<9?quarantine:hour<12?fine:hour<20?stalled:hour<22?null:hour<24?quarantine:hour<60?fine:stalled;
  if(hour>=14&&hour<19)w.bucket.set('enrichment/prediction-queue.json',{pending:['a','b'],hotPending:['a','b'],coldPending:[],retries:{},metrics:{hotProcessedTotal:7},lastBatch:null});
  if(hour>=40&&hour<50)w.bucket.set('epg/resolver-continuation.json',{stage:'paused',reason:'chunk_budget',remainingChunks:10,at:at(T0),nextCatchUpAt:at(T0),programmeRunId:'run-'+Math.floor(hour/24)});
  w.answer=()=>(hour>=6&&hour<9)||(hour>=15&&hour<17)||(hour>=23&&hour<26)?500:hour===43?429:200;
 };
 for(let hour=0;hour<90;hour++){
  const results=[];for(const w of [old,next]){step(hour,w);results.push(await w.tick(T0+hour*H));}
  assert.deepEqual(next.sent.map(body=>body.text),old.sent.map(body=>body.text),'hour '+hour+': messages');
  assert.deepEqual(results[1],results[0],'hour '+hour+': result');
  const [a,b]=[await old.status(T0+hour*H),await next.status(T0+hour*H)];
  const view=s=>({overall:s.overall,open:s.openIssues.map(item=>[item.key,item.critical,item.firstSeenAt,item.sendCount]).sort(),outbox:[s.outbox,s.outboxOldestAt,s.cancelledUndelivered],hold:s.holdUntil,failure:s.lastDeliveryFailure});
  assert.deepEqual(view(b),view(a),'hour '+hour+': status');
  const account=entries=>Object.fromEntries(Object.entries(entries).map(([key,e])=>[key,[e.lastSentAt,e.sendCount,e.sendDay,e.sendsToday,e.seen]]));
  assert.deepEqual(account(next.store.document().alerts.issues),account(old.bucket.value(KEY).alerts.issues),'hour '+hour+': cooldowns and caps');
  assert.deepEqual(ids(next.store.document().outbox),ids(old.bucket.value(KEY).outbox),'hour '+hour+': queue ids and order');
 }
 assert.ok(old.sent.length>20,'the replay exercised delivery: '+old.sent.length);
 for(const emoji of ['🚨','🔁','✅'])assert.ok(old.sent.some(body=>body.text.startsWith(emoji)),emoji);
}

// ---- A8: recovery delivered, cleared before delivery, recurrence before the recovery is delivered, retired key.
{
 const w=world();healthy(w.bucket);w.model=quarantine;await w.tick(T0);w.model=fine;await w.tick(T0+H);
 assert.deepEqual(w.sent.map(item=>item.kind),['alert','recovery']);assert.deepEqual(w.store.incidents(),[],'the row is deleted once its recovery is delivered');
}
{
 const w=await withPending();w.model=fine;await w.tick(T0+H);
 assert.deepEqual([w.sent.length,w.store.incidents().length,w.store.control().cancelled_undelivered],[0,0,1]);
}
{
 const w=world();healthy(w.bucket);w.model=quarantine;await w.tick(T0);w.model=fine;w.answer=()=>500;await w.tick(T0+H);
 assert.deepEqual(w.store.incidents().map(row=>[row.phase,row.msg_kind]),[['recovering','recovery']]);
 w.model=quarantine;w.answer=()=>200;w.sent.length=0;await w.tick(T0+2*H);
 assert.deepEqual(w.store.incidents().map(row=>[row.phase,row.first_seen_at,row.send_count]),[['open',at(T0+2*H),1]],'a fresh open incident');
 assert.deepEqual(w.sent.map(item=>item.kind),['alert'],'the pending recovery is dropped');
}
{
 const w=await withPending();w.ctx.LetterboxdSync={readModel:async()=>({mode:'cloudflare',health:'healthy',sources:{}})};w.env.LETTERBOXD=true;await w.tick(T0+H);
 assert.equal(w.store.incidents().some(row=>row.issue_key==='ratings_quarantined'),false,'a key retired by a change of authority is deleted');
 assert.equal(w.sent.some(item=>item.key==='ratings_quarantined'),false);assert.equal(w.store.control().ratings_superseded,1);
}

// ---- A9 to A11 covered the one-time R2 import; it is removed (node N5). A row without `imported_at` fails closed: nothing written, sent or pinged.
{
 const w=await withPending();w.store.sql('UPDATE monitor_control SET imported_at=NULL');
 const before=rows(w),pings=w.pings;
 assert.deepEqual(await w.tick(T0+H),{ran:false,reason:'not_imported'});assert.equal(rows(w),before);assert.deepEqual([w.pings,w.sent.length],[pings,0]);
 assert.ok(w.logs.some(line=>line.includes('monitor_not_imported')));
 const status=await w.status(T0+H);assert.deepEqual([status.stored,status.openIssues],[false,[]]);
 assert.equal((await w.M.test(w.env,T0+H)).reason,'not_imported');
}

// ---- A2: after a rollback to an older D1 runtime nothing is re-imported; an R2 object left by an older Worker is neither read nor written.
// ---- A17: the runtime does not name the retired object.
{
 const w=await withPending();const writes=w.bucket.writes().length,read=[];
 w.bucket.hooks.beforeGet=async key=>{read.push(key);};
 await w.tick(T0+H);await w.status(T0+H);await w.M.test(w.env,T0+H);
 assert.equal(read.includes(KEY),false);assert.equal(w.bucket.writes().length,writes);
 for(const file of fs.readdirSync('src',{recursive:true}).filter(name=>String(name).endsWith('.js')))assert.doesNotMatch(fs.readFileSync('src/'+file,'utf8'),/monitor\/state/,String(file));
}

// ---- A12: status normal, without `imported_at` and with D1 down; no write; D1 down is never healthy. `test` refuses in both.
{
 const w=world();healthy(w.bucket);w.store.sql('UPDATE monitor_control SET imported_at=NULL, import_source=NULL');
 const before=rows(w);let status=await w.status(T0);
 assert.deepEqual([status.stored,status.unavailable,status.overall,status.heartbeatAt],[false,undefined,null,null]);
 assert.equal((await w.M.test(w.env,T0)).reason,'not_imported');assert.equal(rows(w),before);
 w.store.reset();await w.tick(T0);const stored=rows(w),writes=w.bucket.writes().length;
 status=await w.status(T0+MIN);
 assert.deepEqual(Object.keys(status).sort(),['alerting','cancelledUndelivered','deadman','heartbeatAgeMs','heartbeatAt','holdUntil','lastDeliveryFailure','mode','openIssues','outbox','outboxOldestAt','overall','readAt','sideEffects','stored','streams','transport']);
 assert.deepEqual([status.stored,status.overall,status.heartbeatAt,status.heartbeatAgeMs],[true,'healthy',at(T0),MIN]);
 assert.ok(status.streams.every(stream=>Object.keys(stream).sort().join()==='issues,state,stream'),'no per-stream facts');
 assert.deepEqual([rows(w),w.bucket.writes().length],[stored,writes],'the status writes nothing');
 assert.deepEqual(plain(await w.M.footerClocks(w.env)),{canonicalProducer:null,predictions:{progressAt:at(T0-30*MIN),progressBasis:'evidence'}});
 w.fail=()=>true;
 status=await w.status(T0+MIN);
 assert.deepEqual([status.stored,status.unavailable,status.overall,status.streams,status.openIssues],[false,true,null,[],[]]);
 assert.equal((await w.M.test(w.env,T0+MIN)).reason,'unavailable');
 await assert.rejects(()=>w.M.footerClocks(w.env),'the footer reads both clocks as unreadable');
 const pings=w.pings;assert.deepEqual(await w.tick(T0+H),{ran:false,reason:'unavailable'});assert.equal(w.pings,pings);
}

// ---- A13: the EPG publication time comes from the completed run record, else the publication record in D1, else it is unknown (never "now").
{
 const w=world();healthy(w.bucket,{publishedAt:at(T0-40*H)});
 const epg=async()=>plain((await w.M.collect(w.env,T0,null)).epg);
 assert.equal((await epg()).publishedAt,at(T0-40*H),'run record');
 w.bucket.set('sync.json',{runId:'run-b',stage:'metadata',updatedAt:at(T0),failures:[]});
 assert.deepEqual(await epg(),{error:true},'neither: unreadable');
 await w.tick(T0);assert.ok(w.store.incidents().some(row=>row.issue_key==='epg_unreadable'));
 w.store.sql("INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-a','published','"+at(T0-30*H)+"','x','"+at(T0-30*H)+"')");
 assert.equal((await epg()).publishedAt,at(T0-30*H),'publication record');
}

// ---- A15: statements per tick and per footer read, and their plans: primary key or an index; the only scan is the bounded incident table.
{
 const w=await withPending();const seen=[];
 w.bucket.set('sync.json',{runId:'run-b',stage:'metadata',updatedAt:at(T0),failures:[]});
 w.fail=sql=>{seen.push(sql);return false;};
 await w.tick(T0+H);const tick=seen.length;
 assert.ok(tick<=16,'statements of a tick with one incident and one send: '+tick);
 const texts=[...new Set(seen)];
 seen.length=0;await w.M.footerClocks(w.env);assert.equal(seen.length,1,'one statement per footer read');
 const plans=texts.map(text=>w.store.db.sql('EXPLAIN QUERY PLAN '+text).map(row=>row.detail).join(' | '));
 assert.ok(plans.length>=8&&plans.some(line=>/SEARCH published_epg_generation USING (INDEX|PRIMARY KEY)/.test(line)),plans.join('\n'));
 for(const line of plans.join(' | ').split(' | '))assert.ok(!/SCAN (?!monitor_incident\b|CONSTANT)\w/.test(line),line);
}
console.log('monitor D1 runtime: acceptance matrix passed (A9-A11 import retired; A17 added)');
