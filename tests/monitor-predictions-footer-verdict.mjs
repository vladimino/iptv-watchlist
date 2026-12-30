// AIR-1223 (owner decision of 2026-12-27): the footer, the control panel and the Monitor share ONE judgement of predictions, the footer's «Прогнозы» row.
// Eligible work without progress and a used-up quota are not problems; what the footer itself reports (a hard stop, no success for 48 hours) still alerts;
// the incident of the Monitor's former no-progress rule leaves without a message. Runs and leases are written by the Worker's own helpers over an
// in-memory bucket with an injected clock. Nothing here calls Cloudflare, a Task, a model or production.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {attachMonitor} from './monitor-d1.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,g} from './ratings-harness.mjs';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const MIN=60000,H=60*MIN,iso=ms=>new Date(ms).toISOString();
const QUEUE='enrichment/prediction-queue.json',LEASE='enrichment/runner-lease.json',STATE='monitor/state.json';
// The incident of 23-24 Nov 2026: the last productive batch ended 21:28:21.539 Madrid (20:28:21.539 UTC) with 5 created and 2 recalculated.
const P=Date.parse('2026-11-23T20:28:21.539Z');
const hot=Array.from({length:3171},(_,i)=>'h'+i),cold=Array.from({length:3798},(_,i)=>'c'+i);
const queueDoc=extra=>({schemaVersion:3,hotPending:hot,coldPending:cold,pending:[...hot,...cold],priorityCount:hot.length,coldRemaining:cold.length,retries:{},refreshedAt:iso(P),metrics:{hotAddedTotal:9000,hotProcessedTotal:812},
 lastBatch:{runId:'ffae2f94',trigger:'scheduled',startedAt:iso(P-9*MIN),finishedAt:iso(P),stage:'complete',batchSize:7,hotProcessed:7,coldProcessed:0,checked:7,added:5,updated:2,failed:0,remaining:hot.length+cold.length,hotRemaining:hot.length,coldRemaining:cold.length,reason:'manifest_spent'},...extra});

function world({telegram=false}={}){
 const {clock,FakeDate,crypto}=makeClock(P-20*MIN),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+scoped('src/domain/monitor-message.js','MonitorMessage')+'\n'+fs.readFileSync('src/monitor.js','utf8'),ctx);
 const posts=[];
 const texts=[];
 ctx.fetch=async(url,options={})=>{if(String(url).startsWith('https://hooks.example/')){posts.push(JSON.parse(options.body));return new Response('',{status:200});}
  if(String(url).startsWith('https://api.telegram.org/')){const text=JSON.parse(options.body).text;if(/· Прогнозы/.test(text))texts.push(text);return new Response(JSON.stringify({ok:true}),{status:200});}throw new Error('unexpected network '+url);};
 const env=baseEnv(bucket,{MONITOR:'on',MONITOR_WEBHOOK_URL:'https://hooks.example/alert',...(telegram?{MONITOR_TRANSPORT:'telegram',MONITOR_TELEGRAM_BOT_TOKEN:'123456:'+'A'.repeat(35),MONITOR_TELEGRAM_CHAT_ID:'12345'}:{})});
 const store=attachMonitor({ctx,env,bucket});
 const M=g(ctx,'Monitor');
 const at=ms=>{clock.now=ms;};
 // Outside D1 authority the Worker has no run history (AIR-892): the judgement is tested over a stand-in history carrying what it reads.
 const diagnose=async(target,run)=>{const results=Object.values(run.results);await target.BUCKET.put('test-run-history/'+String(9999999999999-Date.parse(run.createdAt)).padStart(13,'0')+'-'+run.runId+'.json',JSON.stringify({
  runId:run.runId,trigger:run.trigger,startedAt:run.createdAt,endedAt:run.completedAt||null,state:run.status==='complete'?'completed':run.status==='partial'?'blocked':run.status,stopReason:run.stopReason||null,
  leaseAcquiredAt:run.leaseAcquiredAt,firstSubmitAt:run.firstSubmitAt||null,added:results.filter(value=>value==='created').length,updated:results.filter(value=>value==='recalculated').length,failed:Object.keys(run.failures).length}));};
 // A run as the Worker starts it: the lease first (the real acquire), then the run record and latest-run.json.
 const save=async(target,run)=>{const body=JSON.stringify(run);await target.BUCKET.put('enrichment/runs/'+run.runId+'.json',body);await target.BUCKET.put('enrichment/latest-run.json',body);await diagnose(target,run);};
 const start=async(runId,ms)=>{at(ms);const lease=await ctx.runnerLease(env,runId,'acquire');assert.equal(lease.status,'owned',runId+' takes the free lease');
  const run={runId,status:'running',trigger:'scheduled',mode:'queued',protocol:'batch_v2',createdAt:iso(ms),leaseAcquiredAt:iso(ms),selectedIds:['h1','h2','h3','h4','h5','h6','h7'],batchSize:7,results:{},failures:{},baseline:{},selectionKind:{}};
  await save(env,run);return run;};
 const commit=async(run,ms,{created=0,recalculated=0,failed=0}={})=>{at(ms);const ids=run.selectedIds;let i=0;
  for(let k=0;k<created;k++)run.results[ids[i++]]='created';for(let k=0;k<recalculated;k++)run.results[ids[i++]]='recalculated';for(let k=0;k<failed;k++)run.failures[ids[i++]]={kind:'parse_error'};
  run.firstSubmitAt||=iso(ms);await save(env,run);return run;};
 const footer=async ms=>{at(ms);const response=await ctx.worker.fetch(new Request('https://site.example/api/enrichment/footer/status'),env);assert.equal(response.status,200);
  const body=await response.json();return {source:body.integrations.sources.find(item=>item.id==='predictions'),run:body.lastRun};};
 const tick=async ms=>{at(ms);const result=await M.run(env,{now:ms});assert.equal(result.saved,true);const doc=bucket.value(STATE);return {doc,stream:doc.streams.find(item=>item.stream==='predictions')};};
 ctx.predictionRunHistory=async(_env,limit)=>Promise.all((await bucket.list({prefix:'test-run-history/',limit})).objects.map(async item=>(await bucket.get(item.key)).json()));
 // The production route (serving `film_id`): the queue counts are never computed for the footer, so the verdict comes from the run history alone (AIR-892).
 ctx.PredictionComputedDiagnostics={readerFor:()=>({operation:async paths=>paths.filmId(),footerSlices:async()=>null})};ctx.footerQueueLoad=async()=>({computed:true,slices:null,refused:'queue_census_not_computed'});
 return {save,store,clock,bucket,ctx,env,M,posts,texts,at,start,commit,footer,tick};
}

const mine=w=>w.posts.filter(item=>String(item.key).startsWith('predictions_')).map(item=>[item.kind,item.key]);
// A completed productive run at `P`, as the Worker completes it, and the queue it left with eligible work.
async function productive(options){
 const w=world(options);
 const run=await w.start('good',P-9*MIN);await w.commit(run,P-6*MIN,{created:5,recalculated:2});
 Object.assign(run,{status:'complete',completedAt:iso(P),stopReason:'manifest_spent',counts:{created:5,recalculated:2,failed:0,pending:0}});w.at(P);await w.save(w.env,run);
 assert.equal((await w.ctx.runnerLease(w.env,'good','release')).status,'owned');
 w.bucket.set(QUEUE,queueDoc({lastBatch:null}));
 return w;
}
async function stopped(w,runId,ms,reason){
 const run=await w.start(runId,ms);Object.assign(run,{status:'partial',completedAt:iso(ms+MIN),stopReason:reason});w.at(ms+MIN);await w.save(w.env,run);
 await w.ctx.runnerLease(w.env,runId,'release');
}
// The footer's row, the stored stream and the panel's source at one moment.
const look=async(w,ms)=>{const {stream}=await w.tick(ms),view=await w.footer(ms);return {monitor:stream.state,footer:view.source.state,code:view.source.code};};

// 1. A used-up quota with eligible work: no incident, no message, nothing raised, for as long as the last success is under 48 hours old.
{
 const w=await productive();await stopped(w,'quota',P+15*MIN,'quota');
 for(const at of [P+H,P+5*H,P+30*H])assert.deepEqual(await look(w,at),{monitor:'healthy',footer:'healthy',code:'ok'},iso(at));
 assert.deepEqual(mine(w),[]);
}
// 2. A series of abandoned runs: the footer (queue not read, as in production) is the judge; past 48 hours without success it says so, and that alerts.
// A quota stop does not hide that either.
{
 const w=await productive();await stopped(w,'quota',P+15*MIN,'quota');
 assert.deepEqual(await look(w,P+49*H),{monitor:'degraded',footer:'stale',code:'stale'});
 assert.deepEqual(mine(w),[['alert','predictions_stopped']]);
 // A run that only holds the lease neither confirms nor clears it.
 await w.start('live',P+50*H-5*MIN);await w.tick(P+50*H);
 assert.deepEqual(mine(w),[['alert','predictions_stopped']],'no recovery from a live run');
}
// 3. A hard stop the footer reports alerts at the first tick and recovers once, on the next productive run.
for(const reason of ['api_error','storage_error','model_unavailable','format_error_storm']){
 const w=await productive();await stopped(w,'hard',P+15*MIN,reason);
 assert.deepEqual(await look(w,P+H),{monitor:'degraded',footer:'degraded',code:'prediction_blocked'},reason);
 const next=await w.start('next',P+H+10*MIN);await w.commit(next,P+H+14*MIN,{created:1});
 await w.tick(P+2*H);
 assert.deepEqual(mine(w),[['alert','predictions_stopped'],['recovery','predictions_stopped']],reason);
}
// 3b. A later quota stop does not cover an unresolved real hard stop: the incident stays and no recovery is sent.
{
 const w=await productive();await stopped(w,'hard',P+15*MIN,'api_error');await w.tick(P+H);
 await stopped(w,'quota',P+H+15*MIN,'quota');
 assert.deepEqual(await look(w,P+2*H),{monitor:'degraded',footer:'degraded',code:'prediction_blocked'});
 assert.deepEqual(mine(w),[['alert','predictions_stopped']]);
}
// 3c. The `film_id` route, no incident open: a live run does not hide a success older than 48 hours.
{
 const w=await productive();
 await w.start('live',P+49*H-5*MIN);
 assert.deepEqual(await look(w,P+49*H),{monitor:'degraded',footer:'stale',code:'stale'});
 assert.deepEqual(mine(w),[['alert','predictions_stopped']]);
}
// 4. The stored clock is the footer's last success and survives the run history that evicts it.
{
 const w=await productive();w.bucket.set(QUEUE,{...queueDoc({lastBatch:null}),hotPending:[],coldPending:[],pending:[]});await w.tick(P+H);
 for(let k=0;k<12;k++)await w.start('o'+k,P+(70+15*k)*MIN);
 const {doc}=await w.tick(P+6*H);assert.equal(doc.predictions.progressAt,iso(P));
 assert.deepEqual(mine(w),[]);
}
// 5. The open incident of the former rule leaves on the first tick with no message at all, and its queued message is dropped.
{
 const w=await productive({telegram:true});w.bucket.set(QUEUE,{...queueDoc({lastBatch:null}),hotPending:[],coldPending:[],pending:[]});await w.tick(P+H);
 w.store.sql("INSERT INTO monitor_incident (issue_key,phase,severity,critical,stream,first_seen_at,seen,last_sent_at,send_count,send_day,sends_today) VALUES ('predictions_no_progress','open','degraded',0,'predictions','"+iso(P)+"',3,'"+iso(P)+"',1,'"+iso(P).slice(0,10)+"',1)");
 const {doc}=await w.tick(P+2*H);
 assert.equal(doc.alerts.issues.predictions_no_progress,undefined);assert.deepEqual(doc.outbox,[]);assert.equal(w.texts.length,0,'no «resolved» message');
}
// ---- 6. Production 2026-12-26: the film_id runner writes D1 run records and no R2 diagnostic. An older run succeeded, the newest is running with nothing:
// the Monitor, the Footer and the control panel read the success from the run records. This is the production route: the footer reads no queue ----
{
 const w=await flowWorld({films:12,aux:'d1'}),net=makeNetwork();
 const now=Date.now(),{clock,FakeDate}=makeClock(now);w.ctx.Date=FakeDate;
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+scoped('src/domain/monitor-message.js','MonitorMessage')+'\n'+fs.readFileSync('src/monitor.js','utf8'),w.ctx);
 const posts=[];w.ctx.fetch=async(url,options={})=>{if(String(url).startsWith('https://hooks.example/')){posts.push(JSON.parse(options.body));return new Response('',{status:200});}return net.fetch?.(url,options)??new Response('',{status:404});};
 Object.assign(w.env,{MONITOR:'on',MONITOR_WEBHOOK_URL:'https://hooks.example/alert'});
 const store=attachMonitor({ctx:w.ctx,env:w.env,bucket:w.env.BUCKET});
 // The run record as the film_id runner writes it (ADR 0245): receipts carry `kind`; there is no diagnostic and no `firstSubmitAt`.
 const put=(run,latest=0)=>sql(w.file,(latest?"UPDATE prediction_run SET latest=0;":'')+"INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES ('"+run.runId+"',"+latest+",'"+(run.completedAt||run.createdAt)+"','"+JSON.stringify(run)+"') ON CONFLICT(run_id) DO UPDATE SET updated_at=excluded.updated_at, document_json=excluded.document_json");
 const run=(runId,at,extra)=>({runId,keyScheme:'film_id',status:'running',trigger:'scheduled',createdAt:iso(at),results:{},failures:{},...extra});
 const success=run('success',now-30*MIN,{status:'complete',stopReason:'manifest_spent',completedAt:iso(now-20*MIN),results:{'film:1':{kind:'created'}}});
 put(run('old',now-5*H,{status:'partial',stopReason:'lease_lost_recovered',completedAt:iso(now-4*H)}));
 put(success);put(run('newest',now-2*MIN),1);
 // The former incident and the stale clock of production.
 store.sql("UPDATE monitor_control SET prediction_progress_at='"+iso(now-2*H)+"', prediction_progress_basis='evidence'");
 store.sql("INSERT INTO monitor_incident (issue_key,phase,severity,critical,stream,first_seen_at,seen,last_sent_at,send_count,send_day,sends_today,metrics,metrics_at) VALUES ('predictions_no_progress','open','degraded',0,'predictions','"+iso(now-H)+"',1,'"+iso(now-H)+"',1,'"+iso(now).slice(0,10)+"',1,'"+JSON.stringify({eligible:12,lastProgressAt:iso(now-2*H)})+"','"+iso(now-H)+"')");
 const writes=w.stats.writeBatches;
 const response=await w.ctx.worker.fetch(new Request('https://site.example/api/enrichment/footer/status'),w.env);
 const source=(await response.json()).integrations.sources.find(item=>item.id==='predictions');
 assert.equal(source.lastSuccessAt,success.completedAt,JSON.stringify(source));assert.notEqual(source.state,'degraded',JSON.stringify(source));
 assert.equal(w.stats.writeBatches,writes,'the read writes nothing');
 // AIR-1221: the control panel's «Прогнозы» reads the same row as the footer.
 const panel=await w.ctx.footerPredictionSource(w.env,now,()=>g(w.ctx,'Monitor').footerClocks(w.env));
 assert.deepEqual(JSON.parse(JSON.stringify(panel)),source);
 assert.equal((await g(w.ctx,'Monitor').run(w.env,{now})).saved,true);
 assert.equal(store.control().prediction_progress_at,success.completedAt,'the Monitor clock moves to the older success');
 assert.deepEqual(posts.filter(item=>String(item.key).startsWith('predictions_')),[],'the former incident leaves silently');
 // The read is a bounded reverse walk in creation order: a later update of an old run does not move it, and no sort or index build is needed.
 put({...success,updatedAt:iso(now)});
 assert.deepEqual(JSON.parse(JSON.stringify(await w.ctx.predictionRunHistory(w.env,2))).map(row=>row.runId),['newest','success']);
 const plan=sqliteSync([w.file],{input:'EXPLAIN QUERY PLAN SELECT document_json AS document FROM prediction_run ORDER BY rowid DESC LIMIT 20;',encoding:'utf8'}).stdout;
 assert.match(plan,/prediction_run/,plan);assert.doesNotMatch(plan,/TEMP B-TREE/,plan);
}
console.log('monitor-predictions-footer-verdict: ok');
