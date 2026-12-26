// AIR-1085 (ADR 0293): system_info, system_status and automation_status of /mcp/site over the production bundle and the migrated D1 schema (the get-write-audit harness): the acceptance scenario
// "why did an automation fail", a source that cannot be read (unknown, never healthy), no provider text or secret in an answer, closed arguments, and no write, fetch or dispatch.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {loadBundle,buildScenario,Probe,effectsOf,AUD,OWNER} from './get-write-audit-lib.mjs';

const probe=Probe(await loadBundle());
const env={MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER,TMDB_READ_ACCESS_TOKEN:'secret-token-value'};
const at=new Date(Date.now()-120000).toISOString();
const set=(scenario,key,value)=>scenario.snapshot.set(key,{text:typeof value==='string'?value:JSON.stringify(value),customMetadata:{}});
async function call(scenario,name,args={}){
 const result=await probe.run(scenario,null,{env,mcp:{path:'/mcp/site',name,arguments:args}});
 assert.equal(result.status,200,name);assert.deepEqual(effectsOf(result),[],name+' has no effect');
 assert.ok(result.body.length<64000,name+' is bounded');
 assert.ok(!result.body.includes('secret'),name+' returns no secret and no provider text');
 const rpc=JSON.parse(result.body).result;
 return {rpc,body:rpc.structuredContent};
}
const one=body=>body.components[0];

// ---- why did the EPG automation fail ----
const failed=await buildScenario('d1');
set(failed,'sync.json',{runId:'22222222-2222-4222-8222-222222222222',stage:'error',error:'EPG HTTP 503 from https://provider.example/secret-list',updatedAt:at});
const status=(await call(failed,'system_status')).body;
assert.equal(status.overall,'failed');
assert.equal(status.components.find(row=>row.component==='epg').state,'failed');
assert.equal(status.components.find(row=>row.component==='epg').observation,undefined,'system_status carries no detail');
assert.deepEqual(status.components.find(row=>row.component==='external_tasks'),{component:'external_tasks',state:'unknown',code:'task_registry_not_observed',lastSuccessAt:null,lastFailureAt:null});
const why=(await call(failed,'automation_status',{component:'epg'})).body;
assert.equal(why.components.length,1);
assert.deepEqual([one(why).state,one(why).code,one(why).lastFailureAt],['failed','epg_http',at]);
assert.deepEqual([one(why).detail.stage,one(why).detail.errorCode],['error','epg_http']);
assert.equal(why.sideEffects,'none');

// ---- a source that cannot be read is unknown, never healthy and never 0 ----
const broken=await buildScenario('d1');
set(broken,'sync.json','{not json');
const unread=one((await call(broken,'automation_status',{component:'epg'})).body);
assert.equal(unread.state,'unknown');assert.deepEqual(unread.unreadable,['sync']);assert.deepEqual(unread.detail,{unreadable:true});
assert.notEqual((await call(broken,'system_status')).body.overall,'healthy');

// A world with no database answers for every component, with unknown where nothing was observed.
const empty=await buildScenario('empty');
const all=(await call(empty,'automation_status')).body;
assert.deepEqual(all.components.map(row=>row.component),['epg','discovery','letterboxd_ratings','letterboxd_watchlist','producer','catalog_enrichment','person_enrichment','posters','predictions','recovery','external_tasks']);
for(const name of ['epg','catalog_enrichment','predictions','posters','recovery','external_tasks'])assert.equal(all.components.find(row=>row.component===name).state,'unknown',name);
assert.ok(!all.components.some(row=>row.state==='healthy'),'nothing unobserved is healthy');
assert.equal(all.monitor.openIssueCount,null);

// ---- why did Predictions fail: the last run's status, stop reason and times ----
const stopped=await buildScenario('r2-pending');
set(stopped,'enrichment/latest-run.json',{runId:'run-stopped',status:'partial',createdAt:at,completedAt:at,stopReason:'model_unavailable',batchSize:1,selectedIds:[],results:{},failures:{}});
const predictions=one((await call(stopped,'automation_status',{component:'predictions'})).body);
assert.deepEqual([predictions.detail.lastRun.status,predictions.detail.lastRun.reason,predictions.detail.lastRun.startedAt,predictions.detail.lastRun.finishedAt],['blocked','model_unavailable',at,at]);

// ---- no stored Monitor state is unknown, never zero ----
const unmonitored=(await call(failed,'system_status')).body.monitor;
assert.deepEqual([unmonitored.stored,unmonitored.state,unmonitored.openIssueCount,unmonitored.openIssues,unmonitored.outbox],[false,'unknown',null,null,null]);

// ---- the owner's pause (ADR 0303): «stop all» is never healthy, and Catalog Enrichment is marked although it has no footer verdict here ----
const stoppedWorld=await buildScenario('d1');
{const db=d1Standin(stoppedWorld.dbFile);db.sql(`INSERT INTO background_pause (process,paused,revision,changed_at,changed_by) VALUES ('all',1,1,'${at}','owner')`);db.sql('SELECT 1');}
const stopAll=(await call(stoppedWorld,'system_status')).body;
assert.equal(stopAll.stoppedAll,true);assert.notEqual(stopAll.overall,'healthy');
for(const name of ['catalog_enrichment','epg','producer'])assert.equal(stopAll.components.find(row=>row.component===name).paused,true,name);
assert.equal(stopAll.components.find(row=>row.component==='recovery').paused,undefined);
// The verdict words on fixed rows: nothing worse to report is `paused`, a broken paused row keeps its verdict, an unread pause is never calm.
{const context=vm.createContext({mcpPublish:()=>{},mcpPayload:()=>null,MCP_READ:{}});vm.runInContext(fs.readFileSync('src/mcp-tools/status.js','utf8'),context);
 const run=code=>JSON.parse(vm.runInContext('JSON.stringify('+code+')',context));
 assert.equal(run("overall([{state:'off'},{state:'healthy'}],{mode:'off'},true)"),'paused');
 assert.equal(run("overall([{state:'off'},{state:'healthy'}],{mode:'off'},false)"),'healthy');
 for(const state of ['failed','degraded','unknown'])assert.equal(run(`overall([{state:'${state}'}],{mode:'off'},true)`),state);
 const stopped="{answer:{integrations:{stoppedAll:true}},unreadable:[]}",unread="{answer:{},unreadable:['background_pause']}";
 assert.deepEqual(run(`pausedEnrichment({state:'healthy',code:'ok'},${stopped})`),{state:'off',code:'background_paused',paused:true});
 assert.deepEqual(run(`pausedEnrichment({state:'degraded',code:'x'},${stopped})`),{state:'degraded',code:'x',paused:true});
 assert.deepEqual(run(`pausedEnrichment({state:'healthy',code:'ok'},${unread})`),{state:'unknown',code:'background_pause_unreadable'});
}

// ---- system_info and closed arguments ----
const info=(await call(failed,'system_info')).body;
assert.ok(info.flags.some(flag=>flag.name==='LIFECYCLE_LOCALIZATION'&&flag.effective==='off'));
assert.equal(info.server.workerVersion,null,'an unobserved version is null');
for(const [name,args] of [['system_info',{x:1}],['system_status',{component:'epg'}],['automation_status',{component:'nope'}]])assert.equal((await call(failed,name,args)).rpc.isError,true,name);

probe.restore();
console.log('mcp/site status: failure cause reported, unreadable sources unknown, no writes, no provider text');
