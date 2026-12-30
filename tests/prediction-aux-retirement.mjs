// AIR-591: the legacy R2 auxiliary-state arms are retired. The held stage, the run sources, the persisted manifests and the stop/start/skipped outbox live only in D1 and are served only when the marker
// `prediction_aux_authority` is `d1`. Offline: the real Worker over a sqlite D1 stand-in and an in-memory R2 whose every call is traced. Sentinel objects sit under every legacy auxiliary key; across the
// Worker entrypoints no traced GET, HEAD, PUT, LIST or DELETE may name them, and every other marker state fails closed with a typed answer. No production call, no Scheduled Task, no model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';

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
const get=async(w,path)=>{const r=await w.ctx.worker.fetch(new Request('https://site.example'+path),w.env);return {status:r.status,text:await r.text()};};
const startBody={scope:'watchlist_all',mode:'queued',trigger:'scheduled',capacity:{remainingPercent:100},manifestSize:3};

// 1. Every state other than a complete d1 marker fails closed. The aux gate runs before the runner, so no run is needed: the real routed writes (hold, submit, complete, start) answer the exact typed refusal, mutate no D1 row and touch no legacy R2 key. A run under a valid marker: tests/film-prediction-runtime.mjs.
const dropTriggers=(w,table)=>{for(const trigger of sql(w.file,"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='"+table+"'"))sql(w.file,'DROP TRIGGER '+trigger.name);};
const faults={
 'marker r2':{code:'prediction_aux_unavailable',apply:w=>{dropTriggers(w,'prediction_aux_authority');sql(w.file,"UPDATE prediction_aux_authority SET mode='r2', activated_at=NULL");}},
 'marker closed':{code:'prediction_aux_closed',apply:w=>{dropTriggers(w,'prediction_aux_authority');sql(w.file,"UPDATE prediction_aux_authority SET mode='closed', activated_at=NULL");}},
 'schema before the aux marker (v33)':{code:'prediction_aux_unavailable',apply:w=>{dropTriggers(w,'schema_contract');sql(w.file,'UPDATE schema_contract SET version=33');}},
 'marker row missing':{code:'prediction_aux_unavailable',apply:w=>{dropTriggers(w,'prediction_aux_authority');sql(w.file,'DELETE FROM prediction_aux_authority');}},
 'aux table missing':{code:'prediction_aux_unavailable',apply:w=>sql(w.file,'DROP TABLE prediction_event_outbox_diag')},
 'D1 binding failure on the marker read':{code:'prediction_aux_unavailable',apply:w=>{const real=w.env.DB;w.env.DB=new Proxy(real,{get:(target,key)=>key==='prepare'?text=>{if(/prediction_aux_authority/.test(text))throw new Error('binding down');return real.prepare(text);}:target[key]});}},
};
const AUX_TABLES=['prediction_run','prediction_lease','prediction_queue','prediction_batch_stage','prediction_batch_stage_head','prediction_run_source_head','prediction_run_source_revision','prediction_run_source_piece','prediction_run_manifest','prediction_run_manifest_piece','prediction_event_outbox','prediction_aux_authority'];
const dumpTables=w=>JSON.stringify(AUX_TABLES.map(table=>{try{return sql(w.file,'SELECT * FROM '+table);}catch{return null;}}));
const nonLegacyR2=w=>JSON.stringify([...w.records.entries()].filter(([key])=>!legacyKey(key)).sort());
const exercised=[];
for(const [name,fault] of Object.entries(faults)){
 const w=await flowWorld({films:8});
 const runId='00000000-0000-4000-8000-000000000001',epoch=1,held=[{filmId:'sentinel-film',prediction:w.prediction}];
 fault.apply(w);
 const t=seed(w),tablesBefore=dumpTables(w),r2Before=nonLegacyR2(w);
 const typed=(label,status,body)=>{assert.equal(status,503,name+' '+label+': '+JSON.stringify(body).slice(0,200));assert.equal(body.code,fault.code,name+' '+label);assert.ok(!/binding down|SQLITE|no such table|Error:/.test(JSON.stringify(body)),name+' '+label+': no internal error text leaks');};
 for(const [label,route,body] of [
  ['hold','batch/hold',{runId,epoch,items:held}],
  ['submit','batch/submit',{runId,epoch,items:held}],
  ['complete','complete',{runId,reason:'external_termination'}],
  ['start','batch/start',{...startBody,taskId:'task15'}]
 ]){const r=await w.api(route,body);typed(label,r.status,r.data);}
 for(const path of ['/api/enrichment/status','/api/events'])assert.ok(!(await get(w,path)).text.includes('sentinel'),name+' '+path+': no sentinel content');
 assert.equal(dumpTables(w),tablesBefore,name+': no run, lease, queue, source, stage, manifest, outbox or marker row changed');
 assert.equal(nonLegacyR2(w),r2Before,name+': no retained R2 object changed either');
 t.assertUntouched(name);
 exercised.push(name);
}
assert.deepEqual(exercised,Object.keys(faults),'every fault was exercised');
// 3. The runtime sources name no legacy auxiliary R2 arm: the retired helpers, gates and key prefixes are gone, and the only aux keys left in the key router are the three D1-served ones.
{
 const files=['src/enrichment.js','src/worker.js','src/prediction-aux-d1.js','src/prediction-d1.js','src/mcp.js'].map(file=>[file,fs.readFileSync(file,'utf8')]);
 const retired=['auxR2Family','guardR2Write','auxFlipRefusal','auxClosed','STOP_EVENT_PREFIX','START_EVENT_PREFIX','EVENT_OUTBOX_KEY','AUX_R2_FAMILIES','auxD1('];
 for(const [file,text] of files)for(const symbol of retired)assert.ok(!text.includes(symbol),file+' still names the retired '+symbol);
 for(const [file,text] of files)assert.ok(!/enrichment\/(stop-events|start-events)\//.test(text.replace(/\/\/.*$/gm,'')),file+' names a legacy outbox prefix');
}
console.log('prediction aux retirement: ok');
