// AIR-1017 (ADR 0272 node N3): acceptance matrix rows A1-A15 of the Monitor on D1, on the real migration chain (0094) and the real runtime and policy.
// The runtime before this change is kept verbatim as `tests/fixtures/monitor-pre-air-1017.js` (the rolled-back Worker and the reference of the differential replay).
// Offline: scratch SQLite, an in-memory bucket, a fake webhook/Telegram and dead-man URL, an injected clock. Nothing calls Cloudflare or the network.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import * as Posters from '../src/catalog-poster-weekly.js';
import {attachMonitor,KEY} from './monitor-d1.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain,g} from './ratings-harness.mjs';

const H=3600000,MIN=60000,at=ms=>new Date(ms).toISOString(),T0=Date.parse('2026-11-06T22:00:00Z');
const OLD='tests/fixtures/monitor-pre-air-1017.js';
const BEAT='https://beat.example/ping';
function world({runtime='src/monitor.js',bucket=makeBucket(),store=null,telegram=false}={}){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+scoped('src/domain/monitor-message.js','MonitorMessage')+'\n'+fs.readFileSync(runtime,'utf8'),ctx);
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
function healthy(bucket,{publishedAt=at(T0-3*H),runId='run-a'}={}){
 bucket.set('sync.json',{runId,stage:'complete',updatedAt:publishedAt,failures:[]});
 bucket.set('epg/published-generation.json',{programmeRunId:runId,phase:'published'});
 bucket.set('epg/resolver-continuation.json',{stage:'complete',reason:null,at:publishedAt,hopId:'hop-a',remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:runId});
 bucket.set('epg/discovery-status.json',{stage:'complete',programmeRunId:runId,hopId:'hop-a',finishedAt:publishedAt,remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0,error:null});
 bucket.set('enrichment/prediction-queue.json',{pending:[],refreshedAt:publishedAt,lastBatch:null});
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
 // The legacy object cannot be read: a state read failed, so no ping and no send.
 const w=await withPending();const pings=w.pings;w.bucket.hooks.beforeGet=async key=>{if(key===KEY)throw new Error('r2 down');};
 assert.deepEqual(await w.tick(T0+H),{ran:false,reason:'unavailable'});assert.deepEqual([w.pings,w.sent.length],[pings,0]);
 // A domain read that fails while the Monitor state works keeps today's behaviour: the stream is unreadable and the ping is sent.
 w.bucket.hooks.beforeGet=null;w.model=null;await w.tick(T0+2*H);assert.equal(w.pings,pings+1);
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

// ---- A7: the same facts and clock on the old and the new runtime: the same messages, ids, times, cooldowns and caps.
{
 const old=world({runtime:OLD,telegram:true}),next=world({telegram:true});
 const step=(hour,w)=>{
  healthy(w.bucket,{publishedAt:at(T0-3*H+(hour>=30?Math.floor(hour/24)*24*H:0)),runId:'run-'+(hour>=30?Math.floor(hour/24):0)});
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

// ---- A9: import of open, pending, held, `needs_owner` and empty documents; a crash after each step.
const issue=(extra={})=>({severity:'degraded',critical:true,firstSeenAt:at(T0-3*H),seen:3,lastSentAt:at(T0-2*H),sendCount:1,sendDay:'2026-11-06',sendsToday:1,stream:'ratings',...extra});
const pendingId='ratings_quarantined|reminder|'+at(T0-H);
const document=(extra={})=>({schemaVersion:1,heartbeatAt:at(T0-H),overall:'degraded',streams:[],alerts:{issues:{ratings_quarantined:issue()}},
 outbox:[{kind:'reminder',key:'ratings_quarantined',severity:'degraded',critical:true,stream:'ratings',message:'q',firstSeenAt:at(T0-3*H),id:pendingId,queuedAt:at(T0-H)}],
 cancelledUndelivered:2,holdUntil:null,lastDeliveryFailure:null,predictions:{progressAt:at(T0-5*H),progressBasis:'evidence',unknownSince:null},lastTestAt:at(T0-6*H),catalogPostersSeenAt:at(T0-48*H),...extra});
const variants={
 open:document({outbox:[]}),pending:document(),held:document({holdUntil:at(T0+H/2)}),
 needs_owner:document({alerts:{issues:{ratings_quarantined:(({critical,...rest})=>({...rest,severity:'needs_owner'}))(issue())}},outbox:[{kind:'reminder',key:'ratings_quarantined',severity:'needs_owner',stream:'ratings',message:'q',firstSeenAt:at(T0-3*H),id:pendingId,queuedAt:at(T0-H)}]}),
 empty:{schemaVersion:1,alerts:{issues:{}},outbox:[]},absent:null,
};
const CRASH={
 none:()=>{},
 'after the import batch':w=>{w.bucket.hooks.beforePut=async key=>{if(key===KEY)throw new Error('r2 put failed');};},
 'after the mark':w=>{w.fail=sql=>/imported_at=coalesce/.test(sql);},
};
for(const [name,doc] of Object.entries(variants))for(const [crash,arm] of Object.entries(CRASH)){
 const label=name+', crash '+crash,w=world();healthy(w.bucket);w.model=name==='empty'||name==='absent'?fine:quarantine;
 if(doc)w.bucket.set(KEY,doc);
 arm(w);
 const first=await w.tick(T0);
 if(crash!=='none'){
  assert.equal(first.ran,false,label);assert.deepEqual([w.sent.length,w.pings,w.store.control().imported_at],[0,0,null],label+': no send before imported_at');
  w.bucket.hooks.beforePut=null;w.fail=null;await w.tick(T0+MIN);
 }
 const control=w.store.control(),mark=w.bucket.records.get(KEY);
 assert.ok(control.imported_at,label);assert.equal(mark.import_source,control.import_source,label);assert.deepEqual([mark.alerts.issues,mark.outbox],[{},[]],label);
 assert.equal(mark.catalogPostersSeenAt,doc?.catalogPostersSeenAt??null,label);
 if(name==='empty'||name==='absent'){assert.deepEqual([w.store.incidents().length,w.sent.length],[0,0],label);continue;}
 assert.equal(control.cancelled_undelivered,2,label);assert.equal(control.last_test_at,at(T0-6*H),label);
 assert.deepEqual(w.store.incidents().map(row=>[row.issue_key,row.first_seen_at,row.critical]),[['ratings_quarantined',at(T0-3*H),1]],label+': nothing lost');
 assert.deepEqual(w.sent.map(item=>item.id),name==='pending'||name==='needs_owner'?[pendingId]:[],label+': only the pending message, under its id; nothing re-alerted');
 // The mark is never imported: it cannot wipe the incidents.
 await w.tick(T0+2*MIN);assert.equal(w.store.incidents().length,1,label);
}
{
 // The older writer moved between the read and the mark: the conditional write is refused and the import repeats on the new document.
 const w=world();healthy(w.bucket);w.model=quarantine;w.bucket.set(KEY,document({outbox:[]}));
 w.bucket.hooks.beforePut=async key=>{if(key===KEY){w.bucket.hooks.beforePut=null;w.bucket.set(KEY,document());}};
 await w.tick(T0);assert.deepEqual(w.sent.map(item=>item.id),[pendingId]);
}
{
 // A mark that does not match the stored source fails closed, and so does a mark without a stored source.
 for(const damage of ["UPDATE monitor_control SET import_source='other'","UPDATE monitor_control SET imported_at=NULL, import_source=NULL"]){
  const w=await withPending();w.store.sql(damage);const before=JSON.stringify(w.store.incidents()),pings=w.pings;
  assert.deepEqual(await w.tick(T0+H),{ran:false,reason:'import_refused'});assert.equal(JSON.stringify(w.store.incidents()),before);assert.deepEqual([w.pings,w.sent.length],[pings,0]);
 }
}

// ---- A10: a corrupt or unknown-version document stops the tick: the object and the incidents are unchanged, no ping.
for(const [name,doc] of [['unknown version',{schemaVersion:2}],['not JSON',null],['two messages for one key',document({outbox:[...document().outbox,{...document().outbox[0],id:'second'}]})],['broken alerts',{schemaVersion:1,alerts:[],outbox:[]}]]){
 const w=world();healthy(w.bucket);w.model=quarantine;w.bucket.set(KEY,doc||{});
 if(!doc){const get=w.bucket.get;w.bucket.get=async key=>key===KEY?{etag:'x',json:async()=>{throw new SyntaxError('bad');}}:get(key);}
 const before=JSON.stringify(w.bucket.records.get(KEY));
 assert.deepEqual(await w.tick(T0),{ran:false,reason:'import_refused'},name);
 assert.equal(JSON.stringify(w.bucket.records.get(KEY)),before,name);assert.deepEqual([w.store.incidents().length,w.store.control().imported_at,w.pings,w.sent.length],[0,null,0,0],name);
}

// ---- A11 and A2: an old tick in flight, a rolled-back Worker, and the roll forward.
{
 const bucket=makeBucket(),old=world({runtime:OLD,bucket}),next=world({bucket});healthy(bucket);
 old.model=quarantine;next.model=quarantine;bucket.set(KEY,document({outbox:[]}));
 bucket.hooks.beforePut=async(key,value)=>{if(key===KEY&&!value.import_source){bucket.hooks.beforePut=null;await next.tick(T0);}};
 const stale=await old.tick(T0);
 assert.deepEqual([stale.saved,old.sent.length],[false,0],'the old write is refused and it sends nothing');
}
{
 const bucket=makeBucket(),next=world({bucket});healthy(bucket);
 // The D1 runtime leaves a pending message of an open Ratings issue.
 next.model=quarantine;next.answer=()=>500;await next.tick(T0);const staleId=next.sent[0].id;next.answer=()=>200;next.sent.length=0;
 // Rollback: the older Worker starts empty, sends nothing stale, opens, delivers and clears incidents of its own.
 const old=world({runtime:OLD,bucket});old.model=fine;await old.tick(T0+H);assert.deepEqual(old.sent,[],'no stale resend and no recovery');
 old.model=stalled;await old.tick(T0+2*H);await old.tick(T0+3*H);assert.deepEqual(old.sent.map(item=>item.key),['ratings_stalled']);
 // Roll forward: until the first tick the status shows the old D1 rows; that tick replaces them with the older Worker's document.
 assert.deepEqual((await next.status(T0+3*H)).openIssues.map(item=>item.key),['ratings_quarantined']);
 next.model=stalled;await next.tick(T0+4*H);
 assert.deepEqual(next.sent,[],'nothing from the stale rows and no duplicate of the older Worker’s alert');
 assert.deepEqual(next.store.incidents().map(row=>[row.issue_key,row.send_count,row.last_sent_at]),[['ratings_stalled',1,at(T0+3*H)]],'its delivery accounting is kept');
 assert.equal(next.store.incidents().some(row=>row.msg_id===staleId),false);
}

// ---- A12: status normal, before the import and with D1 down; no write; D1 down is never healthy. `test` refuses before the import and with D1 down.
{
 const w=world();healthy(w.bucket);
 const before=rows(w);let status=await w.status(T0);
 assert.deepEqual([status.stored,status.unavailable,status.overall,status.heartbeatAt],[false,undefined,null,null]);
 assert.equal((await w.M.test(w.env,T0)).reason,'not_imported');assert.equal(rows(w),before);
 await w.tick(T0);const stored=rows(w),writes=w.bucket.writes().length;
 status=await w.status(T0+MIN);
 assert.deepEqual(Object.keys(status).sort(),['alerting','cancelledUndelivered','deadman','heartbeatAgeMs','heartbeatAt','holdUntil','lastDeliveryFailure','mode','openIssues','outbox','outboxOldestAt','overall','readAt','sideEffects','stored','streams','transport']);
 assert.deepEqual([status.stored,status.overall,status.heartbeatAt,status.heartbeatAgeMs],[true,'healthy',at(T0),MIN]);
 assert.ok(status.streams.every(stream=>Object.keys(stream).sort().join()==='issues,state,stream'),'no per-stream facts');
 assert.deepEqual([rows(w),w.bucket.writes().length],[stored,writes],'the status writes nothing');
 assert.deepEqual(plain(await w.M.footerClocks(w.env)),{canonicalProducer:null,predictions:null});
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

// ---- A14: an absent poster checkpoint reads lost while the Monitor is on and unknown while it is off.
{
 const absent={status:'absent',checkpoint:null};
 assert.equal(Posters.project({read:absent,monitorOn:true,nowMs:T0}).state,'lost');
 assert.equal(Posters.project({read:absent,monitorOn:false,nowMs:T0}).state,'unknown');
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
console.log('monitor D1 runtime: acceptance matrix A1-A15 passed');
