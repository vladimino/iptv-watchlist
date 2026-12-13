// AIR-881 (review of PR 1387, P1.2): a metered, paged-path chunk that fails during preflight AFTER a replay that wrote slots. Real `resolveDiscoveryChunk` over a D1 stand-in behind the Workflow's real `meteredEnv`;
// the failure is injected on the whole-catalog statement with documented D1 wording. Asserts exact, nonzero counters per phase and per preflight operation (prepares, executed requests and batch calls kept apart),
// the fixed-vocabulary log line, a separate checkpoint-style failure that carries no phase, and that no raw error or SQL text reaches the log. Stand-in migrated through 0011; counts only, no wall clock.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-chunk-budget-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
let databases=0;
// AIR-374: the schema chain is applied once; every later database is a copy of that file (it holds no data), which skips 11 migration reads and a sqlite round trip per fixture.
let template=null;
const migrated=()=>{
 const file=path.join(root,'chunk-'+(databases++)+'.sqlite');
 if(template){fs.copyFileSync(template,file);return file;}
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 template=path.join(root,'template.sqlite');fs.copyFileSync(file,template);
 return file;
};
const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const hotStart=Date.now()+3600000;
const RUN='run-budget';
// 20,001 observations put the ledger above READ_CAP, which is what routes a chunk to the paged path.
const WIDE=Number(process.env.CHUNK_BUDGET_ROWS)||20001;
const HOT=[
 // Priority: hot first, then has a year, then the latest airing, then the key. `h-e` has no year.
 {key:'h-a',year:2001,lastAiring:hotStart+5000},
 {key:'h-b',year:2001,lastAiring:hotStart+9000},
 {key:'h-c',year:1990,lastAiring:hotStart+9000},
 {key:'h-d',year:2001,lastAiring:hotStart+9000},
 {key:'h-e',year:null,lastAiring:hotStart+20000},
];
const hotItem=(spec)=>({key:spec.key,title:'Film '+spec.key,normalizedTitle:'film '+spec.key,year:spec.year,durations:[100],shows:[{channelId:'c',channel:'C',start:spec.lastAiring,end:spec.lastAiring+1000}],seenInLatestSnapshot:true,lastAiring:spec.lastAiring});

// One migrated, opened, loaded database. `extraHot` adds more actionable candidates; `decisions` is the stored map.
async function fixture({wide=WIDE,latencyMs=0,onQuery=null,extraHot=0,mix=0,decisions={},decided=[],catalog={},items=[]}={}){
 const file=migrated();
 const db=d1Standin(file,{latencyMs:0});
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 const setup={DB:db,BUCKET:new MemoryBucket(),discoveryLease:null};
 const lease=await Authority.acquireLease(setup,{programmeRunId:null});
 setup.discoveryLease=lease.lease;
 const hot=[...HOT.map(hotItem),...items,...decided.map((key,index)=>hotItem({key,year:2005,lastAiring:hotStart+30000+index}))];
 // `mixNN` titles carry no punctuation, so the stub can answer a search for exactly that title.
 for(let index=0;index<mix;index++){const key='mix'+String(index).padStart(2,'0');hot.push({...hotItem({key,year:2000,lastAiring:hotStart+100000-index}),title:'Film '+key,normalizedTitle:'film '+key});}
 for(let index=0;index<extraHot;index++)hot.push(hotItem({key:'x-'+String(index).padStart(3,'0'),year:1980+index%10,lastAiring:hotStart+1000+index}));
 await Authority.ingestLedger(setup,{programmeRunId:RUN,handoff:true,lease:lease.lease,items:(async function*(){for(const item of hot)yield item;})()});
 // AIR-374: the filler observations are generated inside sqlite by a recursive CTE (the same rows as the 400-row INSERT texts built here before, 3 MB of SQL per fixture, 25 fixtures);
 // the key, the zero-padded counter and every other column are the same values.
 const filler=wide-hot.length;
 if(filler>0)sql(file,`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${filler-1}) INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) SELECT 'active','w'||printf('%05d',i),'active','${RUN}','t','T',1990,'',0,1,NULL,NULL,'{"seenInLatestSnapshot":false,"lastSeenAt":1,"title":"T","normalizedTitle":"t","year":1990,"durations":[90]}' FROM n`);
 if(Object.keys(decisions).length)await Authority.routeWrite(setup,'epg/discovery-resolution.json',decisions);
 if(Object.keys(catalog).length)await Authority.upsertAdmissions(setup,catalog,{lease:lease.lease});
 await Authority.releaseLease(setup,lease.lease);
 // The chunk's own handle: the queries it makes pay `latencyMs`; `onQuery` can end the lease mid-chunk.
 const chunkDb=d1Standin(file,{latencyMs,onQuery});
 const env={DB:chunkDb,BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 return {file,env,db:chunkDb};
}

// The discovery source as a vm context, with a controllable clock and a TMDB stub that records its queries.
function chunkContext({clock,onFetch,respond=null,fetchStatus=null,throwTimeout=false,sync=null,authority=Authority}){
 const queueRefreshes=[],logged=[];
 const realNow=Date.now.bind(Date);
 const FakeDate=class extends Date{static now(){return realNow()+clock.offset;}};
 const searched=[],timeouts=[];
 const signals={timeout(ms){timeouts.push(ms);return AbortSignal.timeout(ms);}};
 const context=vm.createContext({console:{log(){},warn(){},error(message){logged.push(String(message));}},Date:FakeDate,Promise,URL,URLSearchParams,AbortSignal:signals,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url),query=parsed.searchParams.get('query');searched.push(query);if(onFetch)onFetch(query,searched.length);if(throwTimeout){const error=new Error('The operation was aborted');error.name='TimeoutError';return Promise.reject(error);}if(fetchStatus)return Promise.resolve(new Response(JSON.stringify({}),{status:fetchStatus,headers:{'Content-Type':'application/json','Retry-After':'60'}}));return Promise.resolve(new Response(JSON.stringify(respond?respond(parsed):{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
  DiscoveryAuthority:authority,pinEpg:async value=>value,
  refreshPredictionQueue:async(target,report,trigger)=>{queueRefreshes.push(trigger);},
  loadJSON:async(target,key)=>{if(key==='sync.json')return sync;if(key==='programme.json')return {runId:RUN,films:[]};if(key==='epg/published-generation.json')return {phase:'published',programmeRunId:RUN};const routed=await Authority.routeRead(target,key);return routed.handled?routed.value:null;},
  saveJSON:async(target,key,value)=>{const routed=await Authority.routeWrite(target,key,value);if(!routed.handled)throw new Error('not stored');}});
 for(const file of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/continuation.js','src/discovery-workflow.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace(/export \{[^}]+\};/g,'').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
 // `nextCatchUpAt` lives in src/enrichment.js (line 820), which this harness does not load; the same one-line definition, needed by the checkpoint path of `advanceDiscovery`.
 vm.runInContext('globalThis.nextCatchUpAt=()=>new Date(Math.floor(Date.now()/3600000+1)*3600000).toISOString();',context);
 return {context,searched,timeouts,queueRefreshes,logged};
}
const statusPayload=file=>sql(file,'SELECT payload_json FROM discovery_status')[0]?.payload_json??null;
const decisionCount=file=>Number(sql(file,'SELECT COUNT(*) AS n FROM discovery_decision')[0].n);
const leaseRow=file=>sql(file,'SELECT lease_id, expires_at FROM discovery_lease WHERE id=1')[0];

const CATALOG=/FROM discovery_admission WHERE state='current' ORDER BY film_id/;
const RAW='too many API requests by single worker invocation (secret-marker-1234)';
const catalog={};
for(let n=1;n<=5;n++)catalog['tmdb_'+n]={id:'tmdb_'+n,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,title:'Catalog '+n,original:'Catalog '+n,year:2000,runtime:90,genres:[],actors:[],directors:[],aliases:[],shows:[]};
// Six observations with a real 100-minute showing and a verified decision on a film that exists: the replay has slots it can write (the HOT observations of the harness last one second and are never eligible).
const replayItems=[],decisions={};
for(let n=1;n<=5;n++){
 const start=hotStart+n*3600000,item={key:'r-'+n,title:'Replay '+n,normalizedTitle:'replay '+n,year:2001,durations:[100],shows:[{channelId:'rc'+n,channel:'RC',start,end:start+100*60000}],seenInLatestSnapshot:true,lastAiring:start};
 replayItems.push(item);
 decisions[item.key]={status:'verified',filmId:'tmdb_'+n,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,identitySource:'tmdb_detail',anchor:[100],evidenceKey:Authority.evidenceKey(item)};
}

let failCatalog=true,replayStatements=0;
const {file,env}=await fixture({catalog,decisions,items:replayItems,onQuery:text=>{if(/published_epg_show/.test(text))replayStatements++;if(failCatalog&&CATALOG.test(text))throw new Error(RAW);}});
sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-12-08T16:18:54Z','x','2026-12-08T16:18:54Z')`);
sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
const {context,logged}=chunkContext({clock:{offset:0},respond(){return {results:[]};}});
const lease=await Authority.acquireLease(env,{programmeRunId:RUN});env.discoveryLease=lease.lease;
const meter={statements:0,batches:0,requests:0,uncounted:0};
const metered=context.meteredEnv(env,meter);

let thrown=null;
try{await context.resolveDiscoveryChunk(metered,{films:[]},24,lease.lease);}catch(error){thrown=error;}
assert.ok(thrown,'the injected whole-catalog failure ends the chunk');
assert.equal(thrown.failedAt,'preflight');
assert.equal(thrown.failedOp,'catalog','the failing preflight operation is named');
assert.equal(meter.uncounted,0,'every statement of the stand-in was instrumented');
const assignedRows=Number(sql(file,`SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='${RUN}' AND basis='discovery'`)[0].n);
assert.ok(assignedRows>0,'the replay wrote slots before the failure: '+assignedRows);

context.logWorkflowFailure('chunk',thrown,meter,undefined);
const entry=JSON.parse(logged.at(-1));
assert.equal(entry.event,'discovery_workflow_step_failed');
assert.equal(entry.phase,'preflight');assert.equal(entry.op,'catalog');assert.equal(entry.opSize,null,'the whole-catalog read has no bounded input size');
// The harness `loadJSON` stub reads the catalog unprojected, so the raw error reaches the log unwrapped (class); production wraps it as `discovery_unavailable` with this error as the cause (causeClass).
assert.ok([entry.class,entry.causeClass].includes('api_request_limit'),'documented limit wording is classified without its text: '+JSON.stringify(entry));
// Totals are the meter's own, and the three quantities stay apart: a batch is one D1 query however many statements it holds.
assert.equal(entry.statements,meter.statements);assert.equal(entry.batches,meter.batches);assert.equal(entry.requests,meter.requests);
assert.equal(entry.d1Queries,meter.requests+meter.batches);
assert.ok(meter.batches>0&&meter.statements>meter.requests+meter.batches,'a replay batch holds many statements but is counted once: '+JSON.stringify(meter));
const usage=entry.phaseUsage,ops=entry.opUsage;
assert.ok(usage.replay_assignment.prepares>0&&usage.replay_assignment.batches>0&&usage.replay_assignment.requests>0,'replay spent before preflight: '+JSON.stringify(usage));
// `preflight` is entered three times (select, catalog, hydrate): its usage is the sum of its operations, exactly.
for(const key of ['prepares','requests','batches'])assert.equal(usage.preflight[key],(ops.select?.[key]||0)+(ops.catalog?.[key]||0)+(ops.hydrate?.[key]||0),'preflight '+key+' is the sum of its operations');
assert.ok(ops.select.requests>0,'the selection ran before the catalog read');
// The catalog operation is the authority read(s) plus the whole-catalog statement: standalone reads only, no batch, every prepared statement executed once.
assert.ok(ops.catalog.requests>=1&&ops.catalog.batches===0&&ops.catalog.prepares===ops.catalog.requests,JSON.stringify(ops.catalog));
// Phase usage never exceeds the step totals.
for(const key of ['prepares','requests','batches']){const total=Object.values(usage).reduce((sum,row)=>sum+(row[key]||0),0);assert.ok(total<=(key==='prepares'?meter.statements:key==='requests'?meter.requests:meter.batches),key+' phase sum within the meter');}
// A checkpoint-style failure after the chunk error carries no phase, operation or usage of its own.
context.logWorkflowFailure('chunk',Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable',cause:new Error('network connection lost')}),meter,undefined);
const checkpoint=JSON.parse(logged.at(-1));
assert.equal(checkpoint.phase,'');assert.equal(checkpoint.op,'');assert.equal(checkpoint.causeClass,'network_connection_lost');
assert.deepEqual(checkpoint.phaseUsage,{});assert.deepEqual(checkpoint.opUsage,{});
// No raw text: neither the thrown message, its marker nor any SQL reaches the log.
const text=logged.join('\n');
for(const forbidden of ['secret-marker','single worker invocation','SELECT','discovery_admission','too many'])assert.ok(!text.includes(forbidden),'the log carries no raw text: '+forbidden);
failCatalog=false;
console.log(JSON.stringify({phaseUsage:usage,opUsage:ops,meter}));

// ---- The real double failure: advanceDiscovery -> runWorkflowChunk over the same metered paged path ----
// The chunk dies in preflight (whole-catalog statement) after a replay that wrote slots; its checkpoint write then fails too. `advanceDiscovery` logs the ORIGINAL error with a snapshot of the meter taken at the
// original catch; `runWorkflowChunk` logs the checkpoint failure separately with the live meter, which by then includes the settlement work. Neither line may stand in for the other.
{
 let armCheckpoint=false;
 const world=await fixture({catalog,decisions,items:replayItems,onQuery:text=>{
  if(CATALOG.test(text)){armCheckpoint=true;throw new Error(RAW);}
  if(armCheckpoint&&/discovery_continuation/.test(text))throw new Error('network connection lost');
 }});
 sql(world.file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-12-08T16:18:54Z','x','2026-12-08T16:18:54Z')`);
 sql(world.file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
 const realPut=world.env.BUCKET.put.bind(world.env.BUCKET);
 world.env.BUCKET.put=async(key,...rest)=>{if(armCheckpoint&&key==='epg/resolver-continuation.json')throw new Error('network connection lost');return realPut(key,...rest);};
 const two=chunkContext({clock:{offset:0},respond(){return {results:[]};}});
 const meter2={statements:0,batches:0,requests:0,uncounted:0};
 const metered2=two.context.meteredEnv(world.env,meter2);
 const outcome=await two.context.runWorkflowChunk(metered2,meter2);
 assert.equal(outcome.threw,true,'the checkpoint failure ends the step: '+JSON.stringify(outcome));
 const lines=two.logged.map(line=>{try{return JSON.parse(line);}catch{return null;}}).filter(entry=>entry?.event==='discovery_workflow_step_failed'&&entry.step==='chunk');
 assert.equal(lines.length,2,'the original and the checkpoint failure are two lines: '+JSON.stringify(lines));
 const [original,settlement]=lines;
 assert.equal(original.phase,'preflight');assert.equal(original.op,'catalog');assert.equal(original.opSize,null,'the whole-catalog read stays distinguishable: unscoped, no bounded size');
 for(const key of ['statements','batches','requests','d1Queries'])assert.ok(Number.isInteger(original[key])&&original[key]>0,'the original failure keeps the invocation totals at that moment: '+key+' '+JSON.stringify(original));
 assert.equal(original.d1Queries,original.requests+original.batches);
 assert.ok(original.phaseUsage.replay_assignment.batches>0&&original.opUsage.catalog.requests>=1,JSON.stringify(original));
 assert.equal(settlement.phase,'');assert.equal(settlement.op,'');assert.deepEqual(settlement.phaseUsage,{});
 assert.equal(settlement.causeClass==='network_connection_lost'||settlement.class==='network_connection_lost',true,JSON.stringify(settlement));
 // The settlement line carries the live meter: everything the original had plus the checkpoint, assessment and release work.
 // (`runWorkflowChunk` logs at its catch and reads the continuation afterwards, so the final meter can only be equal or larger.)
 assert.ok(settlement.statements<=meter2.statements&&settlement.requests<=meter2.requests&&settlement.batches<=meter2.batches);
 assert.equal(settlement.d1Queries,settlement.requests+settlement.batches);
 assert.ok(settlement.statements>original.statements&&settlement.requests>original.requests,'the settlement work is measured separately and is not folded into the original: '+JSON.stringify({original:[original.statements,original.requests],settlement:[settlement.statements,settlement.requests]}));
 for(const forbidden of ['secret-marker','single worker invocation','SELECT','too many'])assert.ok(!two.logged.join('\n').includes(forbidden),'no raw text: '+forbidden);
}

// ---- An incomplete count must not look complete: statements that cannot be instrumented make requests unknown at every level ----
{
 const world=await fixture({catalog,decisions,items:replayItems,onQuery:text=>{if(CATALOG.test(text))throw new Error(RAW);}});
 sql(world.file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-12-08T16:18:54Z','x','2026-12-08T16:18:54Z')`);
 sql(world.file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
 // Statements are frozen on the way out: their execution methods cannot be redefined, like a native object that refuses it. `bind` is not reachable either, so those statements stay unmetered.
 const inner=world.env.DB;
 world.env.DB={prepare:sql=>Object.freeze(inner.prepare(sql)),batch:statements=>inner.batch(statements),exec:(...args)=>inner.exec(...args)};
 const three=chunkContext({clock:{offset:0},respond(){return {results:[]};}});
 const lease3=await Authority.acquireLease(world.env,{programmeRunId:RUN});world.env.discoveryLease=lease3.lease;
 const meter3={statements:0,batches:0,requests:0,uncounted:0};
 const metered3=three.context.meteredEnv(world.env,meter3);
 let error3=null;
 try{await three.context.resolveDiscoveryChunk(metered3,{films:[]},24,lease3.lease);}catch(error){error3=error;}
 assert.ok(error3&&meter3.uncounted>0,'frozen statements could not be instrumented: '+meter3.uncounted);
 three.context.logWorkflowFailure('chunk',error3,meter3,undefined);
 const partial=JSON.parse(three.logged.at(-1));
 assert.equal(partial.requests,null);assert.equal(partial.d1Queries,null,'the invocation request count is unknown, not a partial number');
 for(const [name,row] of Object.entries({...partial.phaseUsage,...partial.opUsage}))assert.equal(row.requests,null,'the per-phase/operation request count is unknown too: '+name);
 assert.ok(Number.isInteger(partial.statements)&&partial.statements>0,'prepares and batches stay exact');
}
console.log('discovery metered preflight failure ok');
