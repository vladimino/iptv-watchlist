// AIR-591: the legacy R2 auxiliary-state arms are retired. The held stage, the run sources, the persisted manifests and the stop/start/skipped outbox live only in D1 and are served only when the marker
// `prediction_aux_authority` is `d1`. Offline: the real Worker over a sqlite D1 stand-in and an in-memory R2 whose every call is traced. Sentinel objects sit under every legacy auxiliary key; across the
// Worker entrypoints no traced GET, HEAD, PUT, LIST or DELETE may name them, and every other marker state fails closed with a typed answer. No production call, no Scheduled Task, no model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {flowWorld,sql,labelStarts,outboxRows} from './prediction-d1-flow-lib.mjs';
import {withTaskId} from './prediction-task-id-lib.mjs';
labelStarts();

const SENTINELS=['enrichment/batch-stage.json','enrichment/event-outbox.json','enrichment/sources/sentinel-run.json','enrichment/batch-manifest/sentinel-run.json','enrichment/stop-events/sentinel-run.json','enrichment/stop-events/skipped-sentinel-req.json','enrichment/start-events/sentinel-run.json','enrichment/start-events/skipped-sentinel-req.json'];
const LEGACY_PREFIXES=['enrichment/sources/','enrichment/batch-manifest/','enrichment/stop-events/','enrichment/start-events/'];
const legacyKey=key=>SENTINELS.includes(key)||LEGACY_PREFIXES.some(prefix=>key.startsWith(prefix))||key==='enrichment/batch-stage.json'||key==='enrichment/event-outbox.json';
const TYPED=new Set(['prediction_aux_unavailable','prediction_aux_closed','prediction_aux_cas','prediction_aux_conflict','prediction_aux_corrupt','prediction_aux_budget']);

function seed(w){
 const traced=[];
 for(const key of SENTINELS)w.records.set(key,{sentinel:key,items:[{filmId:'sentinel-film'}],pending:{sentinel:{attempts:0}},event:{id:'sentinel'},films:[{filmId:'sentinel-film'}]});
 const before=JSON.stringify(SENTINELS.map(key=>w.records.get(key)));
 const bucket=w.env.BUCKET,get=bucket.get,head=bucket.head,put=bucket.put,list=bucket.list,del=bucket.delete;
 bucket.get=async(key,...a)=>{traced.push(['GET',String(key)]);return get.call(bucket,key,...a);};
 bucket.head=async(key,...a)=>{traced.push(['HEAD',String(key)]);return head.call(bucket,key,...a);};
 bucket.put=async(key,...a)=>{traced.push(['PUT',String(key)]);return put.call(bucket,key,...a);};
 bucket.list=async(options={},...a)=>{traced.push(['LIST',String(options?.prefix||'')]);return list.call(bucket,options,...a);};
 bucket.delete=async(key,...a)=>{traced.push(['DELETE',String(Array.isArray(key)?key.join(','):key)]);return del.call(bucket,key,...a);};
 const touched=()=>traced.filter(([op,key])=>op==='LIST'?(key===''||SENTINELS.some(sentinel=>sentinel.startsWith(key))||LEGACY_PREFIXES.some(prefix=>prefix.startsWith(key)||key.startsWith(prefix))):key.split(',').some(legacyKey));
 const assertUntouched=label=>{assert.deepEqual(touched(),[],label+': no traced R2 call names a legacy auxiliary key');assert.equal(JSON.stringify(SENTINELS.map(key=>w.records.get(key))),before,label+': the sentinel objects are byte-identical');};
 return {traced,assertUntouched};
}
const mcp=async(w,name,args)=>{vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);w.ctx.__a={name,args:withTaskId(name,args)};w.ctx.__env=w.env;return (await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).result;};
const get=async(w,path)=>{const r=await w.ctx.worker.fetch(new Request('https://site.example'+path),w.env);return {status:r.status,text:await r.text()};};
const startBody={scope:'watchlist_all',mode:'queued',trigger:'scheduled',capacity:{remainingPercent:100},manifestSize:3};

// 1. Marker d1: the whole lifecycle (start, hold, submit, a skipped start, completion, manifest readback, pure GETs) never names a legacy key, and the data is in D1.
{
 const w=await flowWorld({films:8});const t=seed(w);
 const {start}=await w.reconcileAndStart({manifestSize:3});assert.equal(start.status,200,JSON.stringify(start.data).slice(0,200));
 const runId=start.data.runId;
 const held=start.data.films.slice(1,2).map(f=>({filmId:f.filmId,...(f.plan==='prediction_only'?{}:{fingerprint:w.fingerprint}),prediction:w.prediction}));
 assert.equal((await w.api('batch/hold',{runId,epoch:start.data.lease.epoch,items:held})).status,200);
 const paired=await w.pair(runId);assert.equal(paired.submit.status,200,JSON.stringify(paired.submit.data).slice(0,200));
 const rival=await w.api('batch/start',{...startBody,taskId:'task15'});assert.equal(rival.data.status,'already_running');
 const part=await mcp(w,'prediction_batch_manifest',{runId,part:'envelope'});assert.equal(part.isError,undefined,JSON.stringify(part).slice(0,200));
 assert.equal((await w.api('complete',{runId,reason:'external_termination'})).status,200);
 const before=JSON.stringify([...w.records.entries()].filter(([key])=>!legacyKey(key)));
 for(const path of ['/api/enrichment/status','/api/events','/api/enrichment/batch/manifest?runId='+runId]){const r=await get(w,path);assert.ok(r.status<500,path+' '+r.status);assert.ok(!r.text.includes('sentinel'),path+': no sentinel content is ever served');}
 assert.equal(JSON.stringify([...w.records.entries()].filter(([key])=>!legacyKey(key))),before,'GET writes no R2 object');
 t.assertUntouched('d1 lifecycle');
 assert.equal(Number(sql(w.file,'SELECT count(*) AS n FROM prediction_run_manifest')[0].n),1,'the manifest is a D1 row');
 assert.ok(outboxRows(w).some(row=>row.key==='stop:'+runId||row.key.startsWith('skipped:')),'the stop and skipped registrations are D1 rows');
}

// 2. Every state other than a complete d1 marker fails closed with a typed answer and no legacy R2 access. The hold, submit, complete and manifest entrypoints are checked as well as the start.
const states={
 'marker r2':()=>flowWorld({films:8,aux:'r2'}),
 'marker closed':()=>flowWorld({films:8,aux:'closed'}),
 'schema before the aux marker (v33)':()=>flowWorld({films:8,aux:'r2',schema:33}),
 'marker row missing':async()=>{const w=await flowWorld({films:8});sql(w.file,'DROP TRIGGER prediction_aux_authority_keep');sql(w.file,'DELETE FROM prediction_aux_authority');return w;},
 'aux table missing':async()=>{const w=await flowWorld({films:8});sql(w.file,'DROP TABLE prediction_batch_stage');return w;},
 'domain authority not d1':async()=>{const w=await flowWorld({films:8});sql(w.file,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");return w;}
};
const exercised=[];
for(const [name,make] of Object.entries(states)){
 let w;try{w=await make();}catch(error){console.error('fixture not buildable: '+name+': '+error.message.slice(0,120));continue;}
 exercised.push(name);
 const t=seed(w);
 const built=await w.api('queue/reconcile',{});
 const start=await w.api('batch/start',startBody);
 assert.ok(start.status>=400,name+': start refused: '+start.status+' '+JSON.stringify(start.data).slice(0,160));
 if(start.status===503&&start.data.code)assert.ok(TYPED.has(start.data.code)||/prediction_|batch_runner_requires_d1|domain/.test(start.data.code),name+': typed code '+start.data.code);
 const runId='00000000-0000-4000-8000-000000000001';
 const results=[
  await w.api('batch/hold',{runId,epoch:1,items:[{filmId:'tmdb_1',fingerprint:w.fingerprint,prediction:w.prediction}]}),
  await w.api('batch/submit',{runId,epoch:1,items:[{filmId:'tmdb_1',fingerprint:w.fingerprint,prediction:w.prediction}]}),
  await w.api('complete',{runId,reason:'external_termination'})
 ];
 for(const r of results)assert.ok(r.status>=400,name+': refused '+r.status+' '+JSON.stringify(r.data).slice(0,160));
 const part=await mcp(w,'prediction_batch_manifest',{runId,part:'envelope'});assert.equal(part.isError,true,name+': the manifest tool refuses');
 for(const path of ['/api/enrichment/status','/api/events'])assert.ok(!(await get(w,path)).text.includes('sentinel'),name+' '+path+': no sentinel content');
 void built;
 t.assertUntouched(name);
 for(const table of ['prediction_run_manifest','prediction_run_source_head','prediction_event_outbox'])try{assert.equal(Number(sql(w.file,'SELECT count(*) AS n FROM '+table)[0].n),0,name+': '+table+' stays empty');}catch(error){if(!/no such table/.test(String(error.message)))throw error;}
}

assert.deepEqual(exercised,Object.keys(states),'every marker state was exercised');

// 3. A stale generation: the marker moves between the request's read and its guarded write. The write refuses (the batch guard compares the generation) and names no legacy key.
{
 const w=await flowWorld({films:8});const t=seed(w);
 await w.api('queue/reconcile',{});
 let moved=false;
 w.hooks.write=statements=>{if(moved||!statements.some(item=>/INSERT INTO prediction_run_source_revision/.test(item.text)))return;moved=true;sql(w.file,"UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1");};
 const start=await w.api('batch/start',startBody);w.hooks.write=null;
 assert.ok(moved,'the marker generation moved before the guarded batch');
 assert.ok(start.status>=400,'a stale generation refuses the start: '+start.status+' '+JSON.stringify(start.data).slice(0,160));
 assert.equal(Number(sql(w.file,'SELECT count(*) AS n FROM prediction_run_source_head')[0].n),0,'the stale batch committed nothing');
 t.assertUntouched('stale generation');
}

// 4. The runtime sources name no legacy auxiliary R2 arm: the retired helpers, gates and key prefixes are gone, and the only aux keys left in the key router are the three D1-served ones.
{
 const files=['src/enrichment.js','src/worker.js','src/prediction-aux-d1.js','src/prediction-d1.js','src/mcp.js'].map(file=>[file,fs.readFileSync(file,'utf8')]);
 const retired=['auxR2Family','guardR2Write','auxFlipRefusal','auxClosed','STOP_EVENT_PREFIX','START_EVENT_PREFIX','EVENT_OUTBOX_KEY','AUX_R2_FAMILIES','auxD1('];
 for(const [file,text] of files)for(const symbol of retired)assert.ok(!text.includes(symbol),file+' still names the retired '+symbol);
 for(const [file,text] of files)assert.ok(!/enrichment\/(stop-events|start-events)\//.test(text.replace(/\/\/.*$/gm,'')),file+' names a legacy outbox prefix');
}
console.log('prediction aux retirement: ok');
