import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-835 / P14 (ADR 0245 decision 10, branch "no user proven"): the ADR 0193 deferred start is retired. Offline: the real Worker over a sqlite D1 stand-in and an in-memory R2. The Workflow binding is a stand-in that
// fails the test if anything creates an instance. Real-shaped historical receipts are seeded under both `enrichment/batch-start/` prefixes and the bucket is instrumented: the Worker must never GET, PUT, HEAD, LIST or
// DELETE them, and they must stay byte-identical. A deferred preparation of the previous version that is still live while this version deploys is covered by a fail-closed legacy boundary that can only expire.
// No production call, no Scheduled Task, no model. The standing ADR 0195 protocol (Task label, start_pending, readback, owner refusal) stays.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {flowWorld, sql, labelStarts} from './prediction-d1-flow-lib.mjs';
import {withTaskId} from './prediction-task-id-lib.mjs';
labelStarts();

const PREFIX='enrichment/batch-start/';
const hex=(c,n=32)=>c.repeat(n);
const world=async()=>{
 const w=await flowWorld({films:6});const r=await w.api('queue/reconcile',{});assert.equal(r.status,200,JSON.stringify(r.data).slice(0,200));
 w.created=[];w.env.PREDICTION_START_WORKFLOW={async create(){w.created.push(1);throw new Error('the retired deferred start must never create an instance');},async get(){throw new Error('not expected');}};
 vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
 w.tool=async(name,args)=>{w.ctx.__a={name,args:withTaskId(name,args)};w.ctx.__env=w.env;return vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx);};
 return w;
};
// Real-shaped historical records, as the retired writers stored them: a terminal outcome (`ready`, `refused`, `failed`) and an attempt marker, per run id.
const seedReceipts=w=>{
 const at='2026-11-30T09:00:00.000Z',runs={ready:'dk-'+hex('a'),refused:'dk-'+hex('b'),failed:'dk-'+hex('c'),orphan:'dk-'+hex('d')};
 w.records.set(PREFIX+runs.ready+'.json',{at,runId:runs.ready,phase:'ready',epoch:3});
 w.records.set(PREFIX+runs.refused+'.json',{at,runId:runs.refused,phase:'refused',code:'noop',reason:'queue_empty'});
 w.records.set(PREFIX+runs.failed+'.json',{at,runId:runs.failed,phase:'failed',code:'deferred_start_unavailable'});
 for(const id of Object.values(runs))w.records.set(PREFIX+'attempt/'+id+'.json',{at,runId:id,argsHash:hex('e',64),epoch:3});
 w.seeded=new Map([...w.records].filter(([key])=>key.startsWith(PREFIX)).map(([key,value])=>[key,JSON.stringify(value)]));
 w.runs=runs;
};
// Every call that touches the receipt prefix is recorded, whatever the method.
const watchBucket=w=>{
 w.touched=[];const bucket=w.env.BUCKET;
 for(const method of ['get','put','head','delete','list']){
  const original=bucket[method];
  bucket[method]=function(key,...rest){
   const named=typeof key==='string'?key:typeof key?.prefix==='string'?key.prefix:'';
   if(named.startsWith(PREFIX))w.touched.push(method+' '+named);
   return original.call(bucket,key,...rest);
  };
 }
};
const receiptsIntact=w=>{
 assert.deepEqual(w.touched,[],'the Worker never touches the retired receipts');
 const now=new Map([...w.records].filter(([key])=>key.startsWith(PREFIX)).map(([key,value])=>[key,JSON.stringify(value)]));
 assert.deepEqual([...now],[...w.seeded],'the historical records are byte-identical');
};
const leaseRows=w=>sql(w.file,"SELECT count(*) AS n FROM prediction_lease WHERE name='runner' AND expires_at>"+Date.now())[0].n;
const runRows=w=>sql(w.file,'SELECT count(*) AS n FROM prediction_run')[0].n;
const leaseDoc=w=>JSON.parse(sql(w.file,"SELECT document_json AS d FROM prediction_lease WHERE name='runner'")[0].d);
const putLease=(w,doc)=>sql(w.file,"INSERT OR REPLACE INTO prediction_lease (name, token, expires_at, document_json) VALUES ('runner','legacy-token',"+Number(doc.expiresAt)+",'"+JSON.stringify(doc).replace(/'/g,"''")+"')");
const body=(extra={})=>({scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:3,...extra});
const legacyLease=(runId,extra={})=>({owner:runId,runId,heartbeatAt:new Date().toISOString(),expiresAt:Date.now()+120000,epoch:4,phase:'claim',keyHash:hex('1',64),argsHash:hex('2',64),taskId:'task00',deferred:true,prep:true,...extra});
const asText=result=>JSON.stringify(result);

// 1. The key tool is gone from the registry and cannot be called.
{
 const w=await world();
 const unknown=await w.tool('prediction_batch_key',{});
 assert.equal(unknown.error?.length>0||unknown.result?.isError===true,true,'prediction_batch_key is an unknown tool');
 const src=fs.readFileSync('src/mcp.js','utf8');
 assert.ok(!/name:'prediction_batch_key'/.test(src)&&!/deferred:\{type:'boolean'\}/.test(src),'neither the tool nor the schema property exists');
}

// 2. A stale deferred caller (start, replay, or a replay of a start that was already answered) is refused typed, writes nothing and never reads the retained receipts.
{
 const w=await world();seedReceipts(w);watchBucket(w);
 const rows=runRows(w);
 for(const key of ['dk1.'+hex('a'),'dk1.'+hex('b'),'dk1.'+hex('a')]){
  const http=await w.api('batch/start',body({deferred:true,invocationKey:key}));
  assert.equal(http.status,400,JSON.stringify(http.data).slice(0,300));assert.equal(http.data.code,'deferred_start_retired');
  const mcp=await w.tool('prediction_batch_start',{trigger:'scheduled',manifestSize:3,deferred:true,invocationKey:key});
  assert.equal(mcp.result?.isError===true||mcp.error!==undefined,true,'the MCP refuses the retired argument');
 }
 assert.equal(leaseRows(w),0,'no lease');assert.equal(runRows(w),rows,'no run');assert.equal(w.created.length,0,'no Workflow instance');
 receiptsIntact(w);
}

// 3. Readback of every historical run id (outcome ready, refused, failed, and an attempt with no outcome) is an ordinary unknown run: precise code, no outcome vocabulary, no receipt access.
{
 const w=await world();seedReceipts(w);watchBucket(w);
 for(const [kind,runId] of Object.entries(w.runs)){
  const read=await w.tool('prediction_batch_manifest',{runId,part:'envelope'});
  const text=asText(read);
  assert.equal(read.result?.isError,true,kind);assert.match(text,/unknown_run/,kind+': '+text.slice(0,200));
  assert.ok(!/start_failed|start_refused|start_lost|manifest_pending|start_finished/.test(text),kind+': no deferred outcome vocabulary remains');
 }
 receiptsIntact(w);
}

// 4. The standing ADR 0195 protocol is unchanged, with the retained receipts present: a labelled start returns the stored manifest, the same label repeats the same run, readback works and a foreign label is refused.
{
 const w=await world();seedReceipts(w);watchBucket(w);
 const first=await w.api('batch/start',body());
 assert.equal(first.status,200,JSON.stringify(first.data).slice(0,300));assert.equal(first.data.status,'running');
 const again=await w.api('batch/start',body());
 assert.equal(again.status,200);assert.equal(again.data.runId,first.data.runId,'the same Task label repeats the same run');
 const read=await w.tool('prediction_batch_manifest',{runId:first.data.runId,part:'envelope'});
 assert.equal(read.result?.isError,undefined,asText(read).slice(0,300));
 const foreign=await w.tool('prediction_batch_manifest',{runId:first.data.runId,part:'envelope',taskId:'task15'});
 assert.equal(foreign.result?.isError===true||foreign.error!==undefined,true,'another Task label does not read the run');
 assert.equal(w.created.length,0);receiptsIntact(w);
}

// 5. A preparation of the PREVIOUS version that is still live at deploy: its lease can only expire. It is not adopted, not extended, not served half-prepared, and nothing in it starts a Workflow or reads a receipt.
{
 const w=await world();seedReceipts(w);watchBucket(w);
 const legacy=legacyLease(w.runs.ready);putLease(w,legacy);
 const other=await w.api('batch/start',body({taskId:'task15'}));
 assert.equal(other.data.status,'already_running',JSON.stringify(other.data).slice(0,300));
 assert.equal(runRows(w),0,'another Task creates no run and adopts none (the answer only names the holder)');
 const after=leaseDoc(w);assert.equal(after.runId,w.runs.ready,'the legacy lease is untouched');assert.equal(after.expiresAt,legacy.expiresAt,'and not extended');
 // the legacy claim never converts: a replayed instance of the old Workflow is the tombstone and changes nothing
 const out=await w.ctx.runPredictionStartWorkflow(w.env,{runId:w.runs.ready,epoch:4,keyHash:hex('1',64),argsHash:hex('2',64),body:body()},{do:async()=>{throw new Error('no step is run');}});
 assert.equal(out.retired,true);assert.deepEqual(leaseDoc(w),after,'the replayed legacy instance leaves the lease as it was');
 assert.equal(w.created.length,0);receiptsIntact(w);
 // it expires like any lease: once past, the next labelled start proceeds
 putLease(w,{...legacy,expiresAt:Date.now()-1000});
 const next=await w.api('batch/start',body());
 assert.equal(next.status,200,JSON.stringify(next.data).slice(0,300));assert.equal(next.data.status,'running');
 receiptsIntact(w);
}

// 6. A live legacy preparation mark on a RUN row is read-only until its (short, existing) expiry: matching owner and epoch heartbeat, hold, submit and complete are refused at the lease boundary without extending
// it, clearing the mark or writing anything; a readback stays pending; the lease is acquired normally once it has expired. Expiry is a real expiry (the stored time passes), never the mark removed by hand.
{
 const w=await world();seedReceipts(w);watchBucket(w);
 const start=await w.api('batch/start',body());assert.equal(start.status,200,JSON.stringify(start.data).slice(0,300));
 const runId=start.data.runId,live=leaseDoc(w),epoch=live.epoch,item={filmId:start.data.films[0].filmId,fingerprint:w.fingerprint,prediction:w.prediction};
 const legacy={...live,deferred:true,prep:true,expiresAt:Date.now()+90000};
 putLease(w,legacy);
 const tables=()=>sql(w.file,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('prediction_lease') ORDER BY name").map(r=>r.name);
 const snapshot=()=>JSON.stringify([tables().map(t=>[t,sql(w.file,'SELECT count(*) AS n FROM "'+t+'"')[0].n]),[...w.records.keys()].filter(k=>!k.startsWith('enrichment/run-diagnostics/')).sort().map(k=>[k,JSON.stringify(w.records.get(k)).length])]);
 const before=snapshot(),lease0=JSON.stringify(leaseDoc(w));
 const pending=await w.tool('prediction_batch_manifest',{runId,part:'envelope'});
 assert.match(asText(pending),/manifest_pending/,asText(pending).slice(0,300));assert.equal(pending.result?.isError,undefined,'a wait, not an error');
 const calls=[['heartbeat',{runId,epoch,taskId:'task00'}],['batch/hold',{runId,epoch,taskId:'task00',items:[item]}],['batch/submit',{runId,epoch,taskId:'task00',items:[item]}],['complete',{runId,epoch,taskId:'task00',reason:'manifest_spent'}]];
 for(const [route,payload] of calls){
  const out=await w.api(route,payload);
  assert.equal(out.status,409,route+' '+JSON.stringify(out.data).slice(0,300));
  assert.match(JSON.stringify(out.data),/preparation_pending|manifest_pending/,route);
  assert.equal(JSON.stringify(leaseDoc(w)),lease0,route+' leaves the lease byte-identical (expiry not extended, mark kept)');
 }
 assert.ok(snapshot()===before,'no business write or event from any refused call (the diagnostics step record is the only thing a call may add)');
 // a same-key repeat of the labelled start is not served the half-prepared manifest either
 const repeat=await w.api('batch/start',body({taskId:'task00'}));
 assert.notEqual(repeat.data.status,'running',JSON.stringify(repeat.data).slice(0,300));assert.ok(!repeat.data.films,'no half-prepared manifest');
 assert.equal(JSON.stringify(leaseDoc(w)),lease0);
 // real expiry: the stored time passes, then ordinary acquisition proceeds
 putLease(w,{...legacy,expiresAt:Date.now()-1000});
 const next=await w.api('batch/start',body({taskId:'task15'}));
 assert.equal(next.status,200,JSON.stringify(next.data).slice(0,300));assert.equal(next.data.status,'running');
 receiptsIntact(w);
}

// 7. The Workflow entry is an inert tombstone: no read, no write, no lease.
{
 const w=await world();seedReceipts(w);watchBucket(w);
 const before=runRows(w),records=[...w.records.keys()].join('|');
 const out=await w.ctx.runPredictionStartWorkflow(w.env,{runId:w.runs.ready,epoch:3},{do:async()=>{throw new Error('no step is run');}});
 assert.equal(out.retired,true);assert.equal(runRows(w),before);assert.equal([...w.records.keys()].join('|'),records);
 receiptsIntact(w);
}
console.log('Deferred start retired: typed refusal, unknown readback, retained receipts untouched, legacy preparation fail-closed, ADR 0195 protocol intact.');
