// AIR-835 / P14 (ADR 0245 decision 10, branch "no user proven"): the ADR 0193 deferred start is retired. Offline: the real Worker over a sqlite D1 stand-in and an in-memory R2. The Workflow binding is a
// stand-in that fails the test if anything creates an instance. No production call, no Scheduled Task, no model. The standing ADR 0195 protocol (Task label, start_pending, readback, owner refusal) stays.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {flowWorld, sql, labelStarts} from './prediction-d1-flow-lib.mjs';
import {withTaskId} from './prediction-task-id-lib.mjs';
labelStarts();

const world=async()=>{
 const w=await flowWorld({films:6});const r=await w.api('queue/reconcile',{});assert.equal(r.status,200,JSON.stringify(r.data).slice(0,200));
 w.created=[];w.env.PREDICTION_START_WORKFLOW={async create(){w.created.push(1);throw new Error('the retired deferred start must never create an instance');},async get(){throw new Error('not expected');}};
 vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
 w.tool=async(name,args)=>{w.ctx.__a={name,args:withTaskId(name,args)};w.ctx.__env=w.env;return vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx);};
 return w;
};
const startRecords=w=>[...w.records.keys()].filter(key=>key.startsWith('enrichment/batch-start/'));
const leaseRows=w=>sql(w.file,"SELECT count(*) AS n FROM prediction_lease WHERE name='runner' AND expires_at>"+Date.now())[0].n;
const runRows=w=>sql(w.file,'SELECT count(*) AS n FROM prediction_run')[0].n;
const body=(extra={})=>({scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:3,...extra});

// 1. The key tool is gone from the registry and cannot be called.
{
 const w=await world();
 const unknown=await w.tool('prediction_batch_key',{});
 assert.equal(unknown.error?.length>0||unknown.result?.isError===true,true,'prediction_batch_key is an unknown tool');
 const src=fs.readFileSync('src/mcp.js','utf8');
 assert.ok(!/name:'prediction_batch_key'/.test(src)&&!/deferred:\{type:'boolean'\}/.test(src),'neither the tool nor the schema property exists');
}

// 2. A stray deferred caller is refused typed and writes nothing: no lease, no run, no record under batch-start/, no Workflow instance.
{
 const w=await world();
 const rows=runRows(w);
 const http=await w.api('batch/start',body({deferred:true,invocationKey:'dk1.'+'a'.repeat(32)}));
 assert.equal(http.status,400,JSON.stringify(http.data).slice(0,300));assert.equal(http.data.code,'deferred_start_retired');
 const mcp=await w.tool('prediction_batch_start',{trigger:'scheduled',manifestSize:3,deferred:true,invocationKey:'dk1.'+'b'.repeat(32)});
 assert.equal(mcp.result?.isError===true||mcp.error!==undefined,true,'the MCP refuses the retired argument');
 assert.equal(leaseRows(w),0,'no lease');assert.equal(runRows(w),rows,'no run');assert.deepEqual(startRecords(w),[],'no receipt record');assert.equal(w.created.length,0,'no Workflow instance');
}

// 3. The standing ADR 0195 protocol is unchanged: a labelled start returns the stored manifest, the same label repeats the same run, readback works and a foreign label is refused.
{
 const w=await world();
 const first=await w.api('batch/start',body());
 assert.equal(first.status,200,JSON.stringify(first.data).slice(0,300));assert.equal(first.data.status,'running');
 const again=await w.api('batch/start',body());
 assert.equal(again.status,200);assert.equal(again.data.runId,first.data.runId,'the same Task label repeats the same run');
 const read=await w.tool('prediction_batch_manifest',{runId:first.data.runId,part:'envelope'});
 assert.equal(read.result?.isError,undefined,JSON.stringify(read).slice(0,300));
 const foreign=await w.tool('prediction_batch_manifest',{runId:first.data.runId,part:'envelope',taskId:'task15'});
 assert.equal(foreign.result?.isError===true||foreign.error!==undefined,true,'another Task label does not read the run');
 assert.deepEqual(startRecords(w),[],'the standing protocol writes no batch-start record');assert.equal(w.created.length,0);
}

// 4. A readback of a key-shaped run id is an ordinary unknown run: no outcome record is read or invented.
{
 const w=await world();
 const read=await w.api('batch/manifest',{runId:'dk-'+'c'.repeat(32),part:'envelope',taskId:'task00'}).catch(()=>null);
 const viaTool=await w.tool('prediction_batch_manifest',{runId:'dk-'+'c'.repeat(32),part:'envelope'});void read;
 assert.equal(viaTool.result?.isError,true);
 assert.ok(!/start_failed|start_refused|start_lost/.test(JSON.stringify(viaTool)),'no deferred outcome vocabulary remains');
}

// 5. The Workflow entry is an inert tombstone: no read, no write, no lease.
{
 const w=await world();
 const before=sql(w.file,'SELECT count(*) AS n FROM prediction_run')[0].n,records=[...w.records.keys()].join('|');
 const out=await w.ctx.runPredictionStartWorkflow(w.env,{runId:'dk-'+'d'.repeat(32),epoch:1},{do:async()=>{throw new Error('no step is run');}});
 assert.equal(out.retired,true);assert.equal(sql(w.file,'SELECT count(*) AS n FROM prediction_run')[0].n,before);assert.equal([...w.records.keys()].join('|'),records);
}
console.log('Deferred start retired: typed refusal, no writes, ADR 0195 protocol intact.');
