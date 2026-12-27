// AIR-772 stage 3 (ADR 0238 6.1, PR review P1-5): the COMBINED firing of the existing `1-59/2 * * * *` cron through the BUNDLED Worker (`scheduled`, the actual shared implementation): the unchanged Discovery path and the
// Producer fast path (and, from ADR 0259, the Catalog Enrichment fast path) as independent promises on one metered D1 and one metered R2 stand-in. It measures (does not assume) the physical D1 statements, the R2 operations, the wall time and the heap growth of the whole
// firing for the Producer idle path, the largest real Producer action (a due recover with its create) and a losing-CAS pair, and proves failure isolation in BOTH directions. Reuses the existing offline fixtures; no arbitrary wall-time gate and
// no platform limit is assumed: the measured counts are compared with the instance subrequest limit the Producer already budgets against (`CHAIN_SUBREQUEST_LIMIT`) and reported.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf,migrationNames} from './schema-template.mjs';
import {makeBucket} from './ratings-harness.mjs';
import * as Fence from '../src/canonical-producer-fence.js';
import * as Chain from '../src/canonical-producer-chain.js';
import {personSearchIndexOperator} from '../src/person-search-index-operator.js';
import {workerBundle} from './worker-bundle.mjs';

const AT='2026-12-06T10:00:00.000Z';
const P='run-p',G=10;
const WB=workerBundle();
const source=fs.readFileSync(WB.index,'utf8').replace('const DiscoveryAuthority=(()=>{','const DiscoveryAuthority=globalThis.__discoveryAuthority??(()=>{');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-combined-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const names=migrationNames();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const LEDGER='0067_producer_progress_identity_ledger.sql';
function template(label,files){const file=path.join(root,label+'.sqlite');migratedCopyOf(file,files);sqlite(file,OPEN);return file;}
const NEW=template('new',names);
const OLD=template('old',names.filter(name=>name<LEDGER));
let copies=0;
function world(base){
 const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);
 sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+G+" WHERE id=1");
 return {file,env:{DB:d1Standin(file),PRODUCER_WORKFLOW:{create:async({id})=>{created.push(id);}}}};
}
const created=[];
const chainRow=file=>rows(file,"SELECT * FROM canonical_producer_chain WHERE programme_run_id='"+P+"'")[0];
const at=(i=0)=>new Date(Date.parse(AT)+i*60000).toISOString();
const NONCE='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
async function launchAndClaim(w){
 const launched=await Chain.launchChain(w.env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const claimed=await Chain.claimChain(w.env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:G,revision:launched.chain.revision,at:AT,nowMs:Date.parse(AT),ledger:Fence.ledgerStateOf(launched.chain)});
 assert.equal(claimed.state,'owned');
 return claimed.chain;
}
const fenceOf=chain=>({kind:'chain',programmeRunId:P,epoch:chain.owner_epoch,nonce:chain.claim_nonce??NONCE,inputGeneration:Number(chain.input_generation),revision:chain.revision,ledger:Fence.ledgerStateOf(chain)});

const CRON='1-59/2 * * * *';
function worldOf(){
 const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(NEW,file);
 sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+G+" WHERE id=1");
 const meter={statements:0,batches:0,r2:0};
 const bucket=makeBucket();
 const counted=new Proxy(bucket,{get(target,prop){const v=Reflect.get(target,prop,target);return typeof v==='function'&&['get','put','list','delete','head'].includes(prop)?(...a)=>{meter.r2++;return v.apply(target,a);}:v;}});
 const created={producer:[],discovery:[]};
 const env={DB:d1Standin(file,{onQuery:async()=>{meter.statements++;},onBatch:async list=>{meter.batches++;meter.statements+=Array.isArray(list)?list.length:0;}}),BUCKET:counted,
  PRODUCER_WORKFLOW:{create:async({id})=>{created.producer.push(id);}},
  DISCOVERY_WORKFLOW:{create:async({id})=>{created.discovery.push(id);return {id};},get:async()=>({status:async()=>({status:'running'})})},
  LETTERBOXD_USERNAME:'tester',TMDB_API_READ_ACCESS_TOKEN:'fixture-token',EPG_XML_URL:'https://epg.test/x.xml'};
 return {file,env,meter,created,bucket};
}
const makeContext=(clock=Date)=>{const logs=[];const context=vm.createContext({__discoveryAuthority:globalThis.__discoveryAuthorityStandIn,Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date:clock,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(l){logs.push(String(l));},error(){},warn(){}},ASSETS:{},fetch:async()=>new Response('not found',{status:404})});
 vm.runInContext(source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);return {context,logs};};
async function fire(w,{when=Date.now(),clock}={}){
 const {context,logs}=makeContext(clock);
 const promises=[];
 const before=process.memoryUsage().heapUsed,t0=performance.now();
 await context.worker.scheduled({cron:CRON,scheduledTime:when},w.env,{waitUntil:p=>promises.push(p)});
 const settled=await Promise.allSettled(promises);
 return {settled,logs,ms:performance.now()-t0,heapKb:Math.round((process.memoryUsage().heapUsed-before)/1024)};
}
const stopDue=async w=>{
 const env={...w.env};
 const launched=await Chain.launchChain(env,{programmeRunId:P,generation:G,at:AT,nowMs:Date.parse(AT)});
 const claimed=await Chain.claimChain(env,{programmeRunId:P,epoch:1,instanceId:launched.instanceId,nonce:NONCE,generation:G,revision:launched.chain.revision,at:AT,nowMs:Date.parse(AT),ledger:'new'});
 await Chain.stopChain(env,{fence:fenceOf(claimed.chain),revision:claimed.chain.revision,at:AT,stoppedBy:'producer_timeout',recoveryClass:'transient'});
};
const report=[];
const note=(label,w,run)=>{const entry={label,d1Statements:w.meter.statements,d1Batches:w.meter.batches,r2Operations:w.meter.r2,wallMs:Math.round(run.ms),heapGrowthKb:run.heapKb};report.push(entry);return entry;};

// (a) Producer idle (no chain) next to the Discovery path: no Producer write
{
 const w=worldOf();
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled']);
 note('producer idle + discovery',w,run);
 assert.equal(w.created.producer.length,0);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM canonical_producer_chain")[0].n,0,'the idle Producer path writes nothing');
}
// (b) the largest real Producer action: a due recover and its create, with the Discovery path in the same firing
{
 const w=worldOf();await stopDue(w);
 const base=w.meter.statements;w.meter.statements=0;w.meter.batches=0;
 const run=await fire(w,{when:Date.now()});
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled']);
 assert.equal(w.created.producer.length,1,'the recover created the deterministic successor');
 note('producer recover+create + discovery',w,run);void base;
}
// (c) a losing-CAS pair: two overlapping firings on the same due row; one fenced writer, the loser spends its attempt and creates nothing
{
 const w=worldOf();await stopDue(w);
 w.meter.statements=0;w.meter.batches=0;
 const [a,b]=await Promise.all([fire(w),fire(w)]);
 assert.equal(rows(w.file,"SELECT owner_epoch AS e FROM canonical_producer_chain")[0].e,2,'one epoch, never two');
 assert.equal(new Set(w.created.producer).size,1);
 note('overlapping pair (winner + loser)',w,{ms:Math.max(a.ms,b.ms),heapKb:Math.max(a.heapKb,b.heapKb)});
}
// (d) an ELIGIBLE Discovery recovery in the same firing: the Discovery workflow record of the published generation is `stopped` with its recovery already due (the incident shape of discovery-fast-recovery.mjs, case 3), so the
// unchanged fast Discovery path hands it to its existing reconcile (D1 pointer read, R2 records, Workflow binding) while the Producer path recovers its own due chain. The Discovery authority is the same stand-in that
// fixture uses (the ledger/authority tables are not part of this schema template). Both outcomes are asserted; the Discovery outcome is compared with the Discovery-only firing of the same case (Producer path absent) and
// the Producer share is the difference in physical calls.
const discoveryTicks=logs=>logs.map(l=>{try{return typeof l==='string'?JSON.parse(l):l;}catch{return null;}}).filter(o=>o?.event==='discovery_recovery_tick').map(o=>({kind:o.kind,state:o.state,reason:o.reason}));
const gate={ready:true,held:false,tables:true,mode:'d1',cutover:'open',version:11,generation:1,programmeRunId:P,publishedProgrammeRunId:P,transfer:'idle'};
globalThis.__discoveryAuthorityStandIn={ownsKey:()=>false,readAuthority:async()=>gate,readWorkflow:async()=>({handled:false}),writeWorkflow:async()=>({handled:false,saved:false}),routeRead:async()=>({handled:false}),routeWrite:async()=>({handled:false}),readContinuation:async()=>({handled:false}),writeContinuation:async()=>({handled:false}),readLease:async()=>({handled:false}),acquireLease:async()=>({lease:{id:'11111111-2222-4333-8444-555555555555',expiresAt:Date.now()+90000}}),renewLease:async()=>({ok:true}),releaseLease:async()=>({handled:false})};
let soloTicks=null;
const seedDiscovery=async w=>{
 const put=(key,value)=>w.bucket.put(key,JSON.stringify(value));
 const iso=new Date().toISOString();
 await put('programme.json',{runId:P,updatedAt:iso,films:[{id:'w1',tmdbId:'42',title:'Hot Film',original:'Hot Film',year:2020,runtime:100,shows:[]}]});
 await put('sync.json',{runId:'sync-1',stage:'complete',updatedAt:iso,events:[{id:'evt-1',type:'epg',at:iso}]});
 await put('epg/discovery-resolution.json',{});
 await put('epg/published-generation.json',{phase:'published',programmeRunId:P});
 await put('epg/resolver-continuation.json',{stage:'paused',reason:'epg_committed',at:iso,hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:P});
 await put('epg/discovery-workflow.json',{schemaVersion:1,programmeRunId:P,series:0,instanceId:'discovery_runp_0',phase:'stopped',reason:'step_failure',updatedAt:iso,waitingUntil:null,chunksThisInstance:3,lastProgress:null,recovery:{attempts:1,reason:'step_failure',at:iso,dueAt:new Date(Date.now()-60000).toISOString(),quarantined:false}});
};
{
 const solo=worldOf();await seedDiscovery(solo);
 solo.env.PRODUCER_WORKFLOW=undefined;
 solo.meter.statements=0;solo.meter.batches=0;solo.meter.r2=0;
 const soloRun=await fire(solo);
 soloTicks=discoveryTicks(soloRun.logs);
 assert.ok(soloTicks.length>=1,'the Discovery-only firing ran the fast Discovery path on the due case: '+JSON.stringify(soloRun.logs.slice(0,5)));
 assert.notEqual(soloTicks[0].reason,'fast_tick_error','the Discovery path decided the case (no tick error)');
 const w=worldOf();await seedDiscovery(w);await stopDue(w);
 w.meter.statements=0;w.meter.batches=0;w.meter.r2=0;
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled']);
 assert.deepEqual(discoveryTicks(run.logs),soloTicks,'the Discovery outcome of the combined firing equals its standalone outcome');
 assert.equal(w.created.producer.length,1,'the Producer recovered its own due chain in the same firing');
 const entry=note('eligible discovery recovery + producer recover+create',w,run);
 entry.discoveryOnly={d1Statements:solo.meter.statements,d1Batches:solo.meter.batches,r2Operations:solo.meter.r2,workflowCreates:solo.created.discovery.length,tickOutcomes:soloTicks};
 entry.producerShare={d1Statements:w.meter.statements-solo.meter.statements,d1Batches:w.meter.batches-solo.meter.batches,r2Operations:w.meter.r2-solo.meter.r2,discoveryCreatesCombined:w.created.discovery.length};
 assert.equal(w.created.discovery.length,solo.created.discovery.length,'the Producer path does not change what the Discovery path creates');
}
// (e) the largest REAL Producer series: the recover commits, the create answer is lost (a transport error after the platform may have created), the revalidation reads the marker, the published pair and the chain, and the
// retry creates the SAME id; with the eligible Discovery recovery in the same firing. Physical calls are counted at the D1 and the Workflow binding (create attempts are platform subrequests).
{
 const w=worldOf();await seedDiscovery(w);await stopDue(w);
 let attempts=0;
 w.env.PRODUCER_WORKFLOW={create:async({id})=>{attempts++;if(attempts===1)throw new Error('Network connection lost.');w.created.producer.push(id);}};
 w.meter.statements=0;w.meter.batches=0;w.meter.r2=0;
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled']);
 assert.equal(attempts,2,'one lost create answer and one revalidated retry of the same id');
 assert.equal(new Set(w.created.producer).size,1);
 assert.deepEqual(discoveryTicks(run.logs),soloTicks,'the Discovery outcome is unchanged next to the uncertain-create series');
 assert.equal(w.created.discovery.length,1,'the Discovery recovery created its instance in the same firing');
 const entry=note('uncertain create + revalidated retry + eligible discovery recovery',w,run);
 entry.platformCreateAttempts=attempts;
}
// (f) ADR 0259 decision 4: ALL THREE participants eligible in the same firing (Discovery recovery due, a due Producer chain, and an Enrichment `running` record whose owner is terminal, past its grace, with no live lease). The Enrichment dispatch is
// measured separately by the same meter (the difference against the same firing with the Enrichment control inactive), and its claim and create are asserted.
{
 const seedEnrichment=w=>{
  const old=new Date(Date.now()-10*60000).toISOString();
  sqlite(w.file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${old}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"running","instance":"ce-00000001","seq":1,"wakeAt":null,"successor":null,"at":"${old}"}')`);
  w.enrichmentCreated=[];
  w.env.CATALOG_ENRICHMENT_WORKFLOW={create:async({id})=>{w.enrichmentCreated.push(id);},get:async()=>({status:async()=>({status:'errored'})})};
 };
 const base=worldOf();await seedDiscovery(base);await stopDue(base);
 base.meter.statements=0;base.meter.batches=0;base.meter.r2=0;
 const baseRun=await fire(base);
 const w=worldOf();await seedDiscovery(w);await stopDue(w);seedEnrichment(w);
 w.meter.statements=0;w.meter.batches=0;w.meter.r2=0;
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled']);
 assert.deepEqual(w.enrichmentCreated,['ce-00000002'],'the Enrichment recovery claimed the next seq and created the deterministic instance in the same firing');
 assert.equal(w.created.producer.length,1,'the Producer recovered its own due chain in the same firing');
 assert.equal(w.created.discovery.length,base.created.discovery.length,'the Discovery recovery is unchanged by the Enrichment participant');
 assert.ok(w.created.discovery.length>=1,'the Discovery participant ACTUALLY recovered (not only equal to a base that also recovered nothing)');
 assert.deepEqual(discoveryTicks(run.logs),discoveryTicks(baseRun.logs),'the Discovery tick outcome is unchanged');
 assert.ok(discoveryTicks(run.logs).length>=1,'the Discovery tick outcome was logged');
 const entry=note('all three eligible: discovery recovery + producer recover+create + enrichment claim+create',w,run);
 entry.enrichmentShare={d1Statements:w.meter.statements-base.meter.statements,d1Batches:w.meter.batches-base.meter.batches,r2Operations:w.meter.r2-base.meter.r2,platformCalls:'one status read and one create'};
 assert.ok(entry.enrichmentShare.d1Statements<=6,'the Enrichment dispatch adds a handful of statements to the combined firing: '+JSON.stringify(entry.enrichmentShare));
}
// (g) AIR-980, ADR 0299: ALL participants eligible AND an active Person search portion in the same firing. 250 Persons are one whole portion (5 pages of 50): first the walk with its settle, then the dearest shape, a
// settle that finds moved ranges, walks them and settles again. Physical D1 statements and R2 operations are counted; CPU time is NOT measured here (a local SQLite stand-in says nothing about it).
{
 // Outside the 15:30-17:30 UTC pause whatever the hour of the test run.
 const hour=new Date().getUTCHours(),shift=hour>=14&&hour<18?5*3600000:0;
 class Clock extends Date{constructor(...args){super(...(args.length?args:[Date.now()+shift]));}static now(){return Date.now()+shift;}}
 const w=worldOf();
 const ids=Array.from({length:250},(_,i)=>'person:tmdb_actor/'+(1000+i));
 sqlite(w.file,ids.map((id,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${AT}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${id}','tmdb','${AT}','${AT}');INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${id}','${id}','name','Name ${i}','tmdb','credit','${AT}');`).join('')
  +"UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
 const operator=personSearchIndexOperator();
 const call=async args=>{const out=await operator(w.env,args);assert.equal(out.status,200,JSON.stringify(out.body));return out.body;};
 const pins=async()=>({confirmGo:true,requestId:'request-000001',...(await call({})).expect});
 let after='';
 do{const out=await call({mode:'apply',...await pins(),after,limit:50,pages:5});after=out.next;}while(after);
 const measure=async(label,passId)=>{
  const started=await call({mode:'start',...await pins(),...(passId?{passId}:{})});
  await seedDiscovery(w);
  w.meter.statements=0;w.meter.batches=0;w.meter.r2=0;
  const run=await fire(w,{clock:Clock});
  assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled']);
  const entry=note(label,w,run);
  const autorun=(await call({})).autorun;
  assert.deepEqual([autorun.stopped,autorun.portions,autorun.progress.examined,autorun.progress.gate.ok],['complete',1,250,true],JSON.stringify(autorun));
  assert.ok(entry.d1Statements+entry.r2Operations<1000,label+': well under the 10,000 D1 queries of one invocation');
  return started.autorun.passId;
 };
 await stopDue(w);
 const old=new Date(Date.now()-10*60000).toISOString();
 sqlite(w.file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${old}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"running","instance":"ce-00000001","seq":1,"wakeAt":null,"successor":null,"at":"${old}"}')`);
 let enriched=0;
 w.env.CATALOG_ENRICHMENT_WORKFLOW={create:async()=>{enriched++;},get:async()=>({status:async()=>({status:'errored'})})};
 const passId=await measure('discovery + producer recover+create + enrichment + person portion (5 pages, settle)');
 assert.equal(enriched,1,'the Enrichment recovery ran beside the portion');
 assert.equal(w.created.producer.length,1,'the Producer recovered beside the portion');
 // four ranges moved: the next portion settles, walks them and settles again
 sqlite(w.file,[0,60,120,180].map(i=>`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${ids[i]}',100,'${AT}') ON CONFLICT (kind,id) DO UPDATE SET revision=revision+1;`).join(''));
 await measure('idle producer + discovery + person portion (settle, 4 moved ranges, settle)',passId);
}
// failure isolation in BOTH directions through the real firing
{
 // the Discovery path fails (its R2 and Workflow reads throw): the Producer path still recovers
 const w=worldOf();await stopDue(w);
 w.env.BUCKET={get:async()=>{throw new Error('r2 down');},put:async()=>{throw new Error('r2 down');},list:async()=>{throw new Error('r2 down');}};
 w.env.DISCOVERY_WORKFLOW={create:async()=>{throw new Error('discovery workflow down');},get:async()=>{throw new Error('down');}};
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled'],'neither promise rejects the firing');
 assert.equal(w.created.producer.length,1,'a failing Discovery path never prevents the Producer recovery');
 assert.ok(discoveryTicks(run.logs).every(t=>t.state==='failed'||t.state==='refused'||t.reason==='fast_tick_error'||t.reason==='workflow_unavailable')||discoveryTicks(run.logs).length===0,'the Discovery failure is its own typed outcome');
}
{
 // the Producer path fails (its create throws synchronously): the Discovery path is not affected and ACTUALLY recovers its due case in the same firing
 const w=worldOf();await seedDiscovery(w);await stopDue(w);
 w.env.PRODUCER_WORKFLOW={create:()=>{throw new Error('producer workflow down');}};
 const run=await fire(w);
 assert.deepEqual(run.settled.map(s=>s.status),['fulfilled','fulfilled','fulfilled','fulfilled','fulfilled','fulfilled']);
 assert.deepEqual(discoveryTicks(run.logs),soloTicks,'the Discovery outcome equals its standalone outcome although the Producer path failed');
 assert.equal(w.created.discovery.length,1,'the Discovery recovery created its instance: the Producer failure stayed inside its own promise');
 assert.ok(rows(w.file,"SELECT COUNT(*) AS n FROM canonical_producer_chain")[0].n===1,'the chain row exists: the Producer failure stayed inside its own promise');
}
// the measured margin against the subrequest limit the Producer already budgets against (reported, not a platform claim)
for(const entry of report){
 const spend=Math.max(entry.d1Statements,entry.d1Batches)+entry.r2Operations;
 entry.subrequestMargin=Fence.CHAIN_SUBREQUEST_LIMIT-spend;
 assert.ok(spend<=Fence.CHAIN_SUBREQUEST_LIMIT*Fence.CHAIN_HEADROOM,entry.label+': '+spend+' physical operations stay inside the headroom the Producer budgets against');
}
console.log(JSON.stringify({combinedTick:report,limit:Fence.CHAIN_SUBREQUEST_LIMIT,headroom:Fence.CHAIN_HEADROOM}));
console.log('canonical-producer-combined-tick: the real shared firing (Discovery unchanged + Producer idle, the largest recover and a losing-CAS pair) is measured and isolated in both directions');
