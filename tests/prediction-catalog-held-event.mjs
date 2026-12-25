// AIR-575 (ADR 0190): a real batch v2 `batch_start` the Worker refuses with HTTP 503 `prediction_catalog_held` leaves exactly one neutral `batch_v2_skipped` Event
// (`reason: catalog_held`, `cause`), on every refusal path (global gate, preflight, queue refresh, revalidation under the lease, persist step). It is not a run: no run, lease, queue or film changes, no stop Event.
// Covered: both causes, one Event per request id, a replay is one journal item, two request ids are two Events, dry run / 409 / a genuine `already_running` / a successful start
// write no catalog_held Event, a journal outage never changes the 503 and the outbox recovers the Event, the answer body is unchanged. Local stand-ins only.
import vm from 'node:vm';import assert from 'node:assert/strict';
import {flowWorld,sql,outboxRow,outboxRows} from './prediction-d1-flow-lib.mjs';
const w=await flowWorld({films:8});assert.equal((await w.api('queue/reconcile',{})).status,200);
const records=w.records,env=w.env,ctx=w.ctx;ctx.env=env;
let blocked=()=>false;
{const bucket=env.BUCKET,put=bucket.put;
 bucket.put=async(key,value,options)=>{if(blocked(key,options))throw new Error('storage outage');return put.call(bucket,key,value,options);};
 bucket.delete=async key=>{records.delete(key);};
 bucket.list=async({prefix=''})=>({objects:[...records.keys()].filter(key=>key.startsWith(prefix)).map(key=>({key})),truncated:false});}
const call=code=>vm.runInContext(code,ctx);
const api=async(path,body,{requestId=null}={})=>{const response=await ctx.worker.fetch(new Request('https://site.example/api/enrichment/'+path,{method:'POST',headers:{'Content-Type':'application/json',...(requestId?{'X-Request-Id':requestId}:{})},body:JSON.stringify(body)}),env);return {status:response.status,data:await response.json()};};
const journal=()=>[...records].filter(([key])=>key.startsWith('events/items/')).map(([,value])=>value);
const skipped=()=>journal().filter(event=>event.presentation==='batch_v2_skipped');
const held=()=>skipped().filter(event=>event.reason==='catalog_held');
const start=(requestId,extra={})=>api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:2,...extra},{requestId});
const tables=()=>JSON.stringify(sql(w.file,'SELECT * FROM prediction_run'))+JSON.stringify(sql(w.file,'SELECT * FROM prediction_lease'))+JSON.stringify(sql(w.file,'SELECT * FROM prediction_queue'));
const Authority=ctx.DiscoveryAuthority;
const withGate=async(gate,work)=>{ctx.DiscoveryAuthority={...Authority,readAuthority:async()=>gate};try{return await work();}finally{ctx.DiscoveryAuthority=Authority;}};
const GATES=[[{held:true,ready:true,transfer:'idle'},'discovery_fence'],[{held:false,ready:true,transfer:'loading'},'discovery_incomplete']];

// 1. The global gate: one neutral warning Event per refused request, the 503 body is the existing one, nothing of the runner changes, no stop Event, no run.
const state0=tables();
for(const [gate,cause] of GATES){
 const id='req-held-'+cause,answer=await withGate(gate,()=>start(id));
 assert.equal(answer.status,503);assert.equal(answer.data.code,'prediction_catalog_held');assert.equal(answer.data.cause,cause);assert.equal(answer.data.reason,'catalog_held');assert.ok(!answer.data.runId&&!answer.data.films,'no run is claimed');
 const events=held().filter(e=>e.requestId===id);assert.equal(events.length,1,'one Event for '+cause);const e=events[0];
 assert.equal(e.id,'enrichment-skipped-held-'+cause+'-none','the identity is the cause since the last completed batch');assert.equal(e.type,'enrichment');assert.equal(e.stage,'skipped');assert.equal(e.protocol,'batch_v2');assert.equal(e.presentation,'batch_v2_skipped');
 assert.equal(e.reason,'catalog_held');assert.equal(e.cause,cause);assert.equal(e.trigger,'scheduled');assert.ok(Number.isFinite(Date.parse(e.at)));
 for(const field of ['runId','holderRunId','holderAgeMs','added','updated','failed','processed','details','queueSchemaVersion','films','filmId'])assert.ok(!(field in e),'no '+field+' on a refused attempt');
 assert.equal(outboxRow(w,'skipped:held-'+cause+'-none').state,'delivered','the durable D1 row is delivered');
}
assert.equal(tables(),state0,'a catalog_held start changes no run, lease or queue');
assert.equal(journal().filter(e=>e.type==='enrichment'&&e.presentation!=='batch_v2_skipped').length,0,'no run, stop or terminal Event');
assert.equal(outboxRows(w).filter(row=>row.state==='pending').length,0,'delivered Events leave nothing pending');
{// GET /api/events is D1-only (AIR-797); the skipped Events stay in the R2 journal and the read writes nothing
 const before=records.size,read=await ctx.worker.fetch(new Request('https://site.example/api/events'),env);
 assert.equal(read.status,503);for(const cause of ['discovery_fence','discovery_incomplete'])assert.ok(journal().some(x=>x.id==='enrichment-skipped-held-'+cause+'-none'&&x.reason==='catalog_held'&&x.cause===cause));
 assert.equal(records.size,before,'the read writes nothing');}

// 2. Identity is the request: a replay is one journal item with the same time, another request id (even within the same hour) is another Event.
{const at=held().find(e=>e.requestId==='req-held-discovery_fence').at,keys=()=>[...records.keys()].filter(k=>k.startsWith('events/items/')&&k.endsWith('-enrichment-skipped-held-discovery_fence-none.json'));
 const before=keys();assert.equal(before.length,1);await new Promise(r=>setTimeout(r,25));
 const replay=await withGate(GATES[0][0],()=>start('req-held-discovery_fence'));assert.equal(replay.status,503);
 assert.deepEqual(keys(),before,'a replayed request id writes no second journal item');assert.equal(held().find(e=>e.requestId==='req-held-discovery_fence').at,at,'same time');
 const count=held().length;
 const other=await withGate(GATES[0][0],()=>start('req-held-other',{trigger:'manual'}));assert.equal(other.status,503);
 assert.equal(held().length,count,'AIR-1108: the same cause again is not news');
 await withGate(GATES[0][0],()=>api('batch/start',{scope:'watchlist_all',mode:'queued',manifestSize:2}));assert.equal(held().length,count,'nor without X-Request-Id');
 assert.equal(outboxRows(w).filter(row=>row.state==='pending').length,0,'a repeat owes nothing');}
// The sections below test the delivery of one record per refusal; the episode identity is switched off for them.
const episodeIdentity=ctx.skippedEpisodeIdentity;ctx.skippedEpisodeIdentity=async()=>null;

// 3. Not a catalog_held refusal: a dry run, a rejected body, a successful start and the global gate cleared write none; the gate does not change a lease refusal.
{const count=held().length;
 const dry=await withGate(GATES[0][0],()=>start('req-held-dry',{dryRun:true}));assert.equal(dry.status,200,'a dry run answers before the catalog gate and is not refused');assert.equal(dry.data.dryRun,true);
 const bad=await withGate(GATES[0][0],()=>api('batch/start',{scope:'watchlist_all',mode:'queued',manifestSize:-1},{requestId:'req-held-bad'}));assert.ok(bad.status>=400&&bad.status!==503);
 assert.equal(held().length,count,'a dry run and a rejected body write no Event');
 const ok=await start('req-held-ok');assert.equal(ok.status,200);assert.equal(ok.data.status,'running');const runId=ok.data.runId;
 assert.equal(held().length,count,'a successful start writes no catalog_held Event');
 // a genuine already_running beside a held gate keeps its own reason: the lease check comes first
 const overlap=await withGate(GATES[0][0],()=>start('req-held-overlap'));assert.equal(overlap.data.status,'already_running');
 assert.equal(held().length,count);assert.equal(skipped().find(e=>e.requestId==='req-held-overlap').reason,'already_running','the lease refusal is not reclassified');
 assert.equal((await api('complete',{runId,reason:'quota'})).status,200);
 assert.equal(journal().filter(e=>e.id==='enrichment-'+runId).length,1,'the successful run keeps its single terminal Event');}

// 4. Other refusal paths. The preflight answers the same body; the revalidation under the lease (a hold that begins after the lease) releases the lease and answers it too.
{const original=ctx.batchPreflight,count=held().length;
 ctx.batchPreflight=async()=>({response:call('catalogHeldResponse')('discovery_fence')});
 try{const early=await start('req-held-preflight');assert.equal(early.status,503);assert.equal(early.data.cause,'discovery_fence');}finally{ctx.batchPreflight=original;}
 assert.equal(held().length,count+1);assert.equal(held().find(e=>e.requestId==='req-held-preflight').cause,'discovery_fence');
 const lease=ctx.runnerLease;let leased=false;
 ctx.runnerLease=async(e,id,operation)=>{const r=await lease(e,id,operation);if(operation==='acquire'&&r.status==='owned')leased=true;if(operation==='release')leased=false;return r;};
 ctx.batchPreflight=async(...args)=>{if(leased)throw Object.assign(new Error('held'),{code:'discovery_incomplete',stage:'queue_refresh'});return original(...args);};
 const runs=()=>JSON.stringify(sql(w.file,'SELECT * FROM prediction_run')),runsBefore=runs();let late;try{late=await start('req-held-lease');}finally{ctx.batchPreflight=original;ctx.runnerLease=lease;}
 assert.equal(late.status,503,JSON.stringify(late.data).slice(0,160));assert.equal(late.data.code,'prediction_catalog_held');
 assert.equal(held().filter(e=>e.requestId==='req-held-lease').length,1,'the refusal under the lease is recorded once');assert.equal(held().find(e=>e.requestId==='req-held-lease').cause,'discovery_incomplete');
 assert.equal(runs(),runsBefore,'no run was created');
 const next=await start('req-held-after');assert.equal(next.data.status,'running','the released lease lets the next start run');assert.equal((await api('complete',{runId:next.data.runId,reason:'quota'})).status,200);}

// 4b. The two remaining producers of the same body (review of PR #859): the queue refresh before the lease, and a refusal with stage `queue_refresh` inside the persist step after the lease.
{const stops=()=>journal().filter(e=>e.type==='enrichment'&&e.presentation!=='batch_v2_skipped').length,runs=()=>JSON.stringify(sql(w.file,'SELECT * FROM prediction_run')),leaseRow=()=>JSON.stringify(sql(w.file,'SELECT * FROM prediction_lease'));
 const logged=[];const warn=console.warn;
 // (a) batchRefreshQueue refuses: the first preflight is marked stale so the real route takes its refresh branch, and the refresh answers the Discovery code. No lease was taken.
 {const preflight=ctx.batchPreflight,refresh=ctx.batchRefreshQueue;let first=true,refreshCalls=0;
  ctx.batchPreflight=async(...args)=>{const r=await preflight(...args);if(first&&!r.response){first=false;return {...r,stale:'revision'};}return r;};
  ctx.batchRefreshQueue=async()=>{refreshCalls++;throw Object.assign(new Error('held'),{code:'discovery_fence'});};
  const count=held().length,runsBefore=runs(),leaseBefore=leaseRow(),stopsBefore=stops();let refused;
  try{refused=await start('req-held-refresh');}finally{ctx.batchPreflight=preflight;ctx.batchRefreshQueue=refresh;}
  assert.equal(refreshCalls,1,'the refresh branch was really taken');assert.equal(refused.status,503,JSON.stringify(refused.data).slice(0,160));assert.equal(refused.data.code,'prediction_catalog_held');assert.equal(refused.data.cause,'discovery_fence');assert.ok(!refused.data.runId);
  const events=held().filter(e=>e.requestId==='req-held-refresh');assert.equal(held().length,count+1,'exactly one Event');assert.equal(events.length,1);assert.equal(events[0].cause,'discovery_fence');assert.equal(events[0].reason,'catalog_held');
  assert.equal(runs(),runsBefore,'no run');assert.equal(leaseRow(),leaseBefore,'no lease was taken');assert.equal(stops(),stopsBefore,'no stop or terminal Event');}
 // (b) batchPersistRun: the lease is held and the run is being saved when the refusal (stage queue_refresh) arrives. The lease is released, no run is saved, the answer and cause are kept.
 {const save=ctx.savePredictionRun;let saves=0;
  ctx.savePredictionRun=async()=>{saves++;throw Object.assign(new Error('held'),{code:'discovery_incomplete',stage:'queue_refresh'});};
  const count=held().length,runsBefore=runs(),stopsBefore=stops();let refused;console.warn=(...a)=>{logged.push(a.join(' '));};
  try{refused=await start('req-held-persist');}finally{ctx.savePredictionRun=save;console.warn=warn;}
  assert.equal(saves,1,'the persist step was really reached');assert.equal(refused.status,503,JSON.stringify(refused.data).slice(0,160));assert.equal(refused.data.code,'prediction_catalog_held');assert.equal(refused.data.cause,'discovery_incomplete');assert.ok(!refused.data.runId,'no run id is claimed');
  const events=held().filter(e=>e.requestId==='req-held-persist');assert.equal(held().length,count+1,'exactly one Event');assert.equal(events.length,1);assert.equal(events[0].cause,'discovery_incomplete');
  assert.equal(runs(),runsBefore,'no run was saved');assert.equal(stops(),stopsBefore,'no fabricated stop or terminal Event');
  const next=await start('req-held-after-persist');assert.equal(next.data.status,'running','the lease was released: no orphan lease');assert.equal((await api('complete',{runId:next.data.runId,reason:'quota'})).status,200);}
}

// 4c. A keyed start (ADR 0188 / AIR-573) takes the lease as its own claim before the preflight. A held catalog refuses it with the same 503, the claim is released, and the attempt leaves
// the same one Event (the key is never stored in it); a repeat of the same request id is still one item, and the very same key then starts normally once the catalog is free.
{const KEY='air575-keyed-start-0001',runs=()=>JSON.stringify(sql(w.file,'SELECT * FROM prediction_run')),runsBefore=runs(),count=held().length;
 const refused=await withGate(GATES[1][0],()=>start('req-held-keyed',{invocationKey:KEY}));
 assert.equal(refused.status,503,JSON.stringify(refused.data).slice(0,160));assert.equal(refused.data.code,'prediction_catalog_held');assert.equal(refused.data.cause,'discovery_incomplete');
 const events=held().filter(e=>e.requestId==='req-held-keyed');assert.equal(held().length,count+1,'exactly one Event');assert.equal(events.length,1);assert.equal(events[0].cause,'discovery_incomplete');
 assert.ok(!JSON.stringify(events[0]).includes(KEY)&&!('invocationKey' in events[0])&&!('keyHash' in events[0]),'the key never reaches the Event');
 assert.equal(runs(),runsBefore,'no run');
 const replay=await withGate(GATES[1][0],()=>start('req-held-keyed',{invocationKey:KEY}));assert.equal(replay.status,503);assert.equal(held().filter(e=>e.requestId==='req-held-keyed').length,1,'a replayed request id is one item');
 const ok=await start('req-held-keyed-ok',{invocationKey:KEY});assert.equal(ok.status,200);assert.equal(ok.data.status,'running','the claim was released: the same key starts once the catalog is free');
 assert.equal(held().filter(e=>e.requestId==='req-held-keyed-ok').length,0,'a successful keyed start writes no catalog_held Event');
 assert.equal((await api('complete',{runId:ok.data.runId,reason:'quota'})).status,200);}

// 5. The journal is down: the 503 is unchanged, the record is parked and noted, a later start delivers it once; an unwritable D1 row loses only this one Event.
{blocked=key=>key.startsWith('events/items/');
 const out=await withGate(GATES[1][0],()=>start('req-held-outage'));assert.equal(out.status,503);assert.equal(out.data.code,'prediction_catalog_held','a journal outage never changes the answer');
 blocked=()=>false;assert.equal(held().some(e=>e.requestId==='req-held-outage'),false,'not in the journal yet');
 const record=outboxRow(w,'skipped:req-held-outage');assert.ok(record&&record.event.reason==='catalog_held'&&record.state==='pending','parked, undelivered, pending in D1');
 const next=await start('req-held-recover');assert.equal(next.data.status,'running');
 const recovered=held().filter(e=>e.requestId==='req-held-outage');assert.equal(recovered.length,1,'recovered through the outbox');assert.equal(recovered[0].at,record.event.at);assert.equal(recovered[0].cause,'discovery_incomplete');
 assert.equal(outboxRow(w,'skipped:req-held-outage').state,'delivered','it left the pending set');
 assert.equal((await api('complete',{runId:next.data.runId,reason:'quota'})).status,200);
 w.hooks.write=statements=>{if(statements.some(item=>/INSERT .*prediction_event_outbox\b/is.test(item.text)))throw new Error('d1 unavailable');};const dual=await withGate(GATES[0][0],()=>start('req-held-dual'));w.hooks.write=null;
 assert.equal(dual.status,503);assert.equal(held().some(e=>e.requestId==='req-held-dual'),false,'the stated limitation: a row that cannot be written loses this one Event, never the answer');assert.equal(outboxRow(w,'skipped:req-held-dual'),null);}

console.log('Catalog-held start (AIR-575): one neutral Event per refused request on the gate, preflight and lease paths, replay is one item, another request id is another, dry run / 409 / already_running / success write none, journal outage recovered by the outbox, no run, lease or queue change');

// AIR-1108 through the production path: one Event per cause until a batch completes, then the same cause is announced again.
ctx.skippedEpisodeIdentity=episodeIdentity;
{const gate=GATES[0][0],cause=GATES[0][1];
 const completed=await start('req-ep-done');assert.equal(completed.data.status,'running',JSON.stringify(completed.data).slice(0,160));
 assert.equal((await api('complete',{runId:completed.data.runId,reason:'quota'})).status,200);
 const before=held().length;
 await withGate(gate,()=>start('req-ep-1'));await withGate(gate,()=>start('req-ep-2'));
 assert.equal(held().length,before+1,'one Event for '+cause);assert.equal(held().at(-1).cause,cause);
 // The episode anchor cannot be read: the refusal is answered as before and writes no second Event under a per-request id.
 let failed=0;w.hooks.query=text=>{if(/FROM prediction_run WHERE latest=1/.test(text)){failed++;throw new Error('unreadable');}};
 try{const out=await withGate(gate,()=>start('req-ep-unread'));assert.equal(out.status,503);assert.equal(out.data.code,'prediction_catalog_held');}finally{w.hooks.query=null;}
 assert.ok(failed>0,'the anchor read was exercised');assert.equal(held().length,before+1);assert.equal(outboxRow(w,'skipped:req-ep-unread'),null);}

// AIR-1108 through prediction_complete: a run that completes with nothing created, recalculated or failed writes no terminal Event and no outbox row, also on replay, and owes nothing.
// The empty selection is set on the stored run record; the completion handler itself is the production one.
{const started=await start('req-zero');assert.equal(started.data.status,'running',JSON.stringify(started.data).slice(0,160));
 const id=started.data.runId,record=await ctx.checkedRun(w.env,id);record.selectedIds=[];record.mode='manual';await ctx.savePredictionRun(w.env,record);
 const before=journal().length;
 for(const attempt of ['first','replay']){
  const done=await api('complete',{runId:id});assert.equal(done.status,200,attempt+' '+JSON.stringify(done.data).slice(0,200));
  assert.deepEqual([done.data.status,done.data.counts.created,done.data.counts.recalculated,done.data.counts.failed],['complete',0,0,0],attempt);
  assert.equal(journal().length,before,attempt+': no Event');assert.equal(outboxRow(w,id),null,attempt+': nothing owed');
 }
 assert.equal(outboxRow(w,id),null);
 {const report=await ctx.deliverPendingEvents(w.env);assert.deepEqual([report.failed,report.quarantined],[0,0]);
  assert.equal((await ctx.checkedRun(w.env,id)).status,'complete');assert.equal(outboxRow(w,id),null,'auxDeliverPending admits no row from latest-run');assert.equal(journal().some(e=>e.id==='enrichment-'+id),false);}
 const next=await start('req-after-zero');assert.equal(next.data.status,'running','the lease was released');assert.equal(journal().some(e=>e.id==='enrichment-'+id),false,'a later start recovers nothing');assert.equal(outboxRow(w,id),null);
 assert.equal((await api('complete',{runId:next.data.runId,reason:'quota'})).status,200);}
