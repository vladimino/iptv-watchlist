// AIR-697 (fifth slice, branch 2): a Watchlist Film whose broadcast Discovery has VERIFIED but not yet ASSIGNED. Offline: sqlite stand-ins, the real Discovery authority and the real completed programme read, the real read-time
// Watchlist composition and the real recovery plan with an explicit clock. Nothing is seeded that the Watchlist-only path would not have: the decision exists (Discovery verified the broadcast earlier), the catalog Film
// `tmdb_<id>` is written by Discovery before the decision, and no slot row exists. It reproduces the known barriers; it is NOT a production latency measurement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import * as PublishedEpg from '../src/published-epg.js';
import {composeWatchlist} from '../src/domain/watchlist-composition.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {addRefColumns,useStandInBinding} from './typed-refs-fixture.mjs';
useStandInBinding();

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-clock-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
const file=path.join(root,'a.sqlite');
{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr||'migration failed');}
const sql=text=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const RUN='run-air697',MIN=60000,START=Date.parse('2026-11-29T20:00:00Z');
const GENERATION=7;

sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
addRefColumns(file);
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
const taken=await Authority.acquireLease(env,{programmeRunId:null});
env.discoveryLease=taken.lease;
const item={key:'bad day',title:'Bad Day',normalizedTitle:'bad day',year:2026,durations:[100],shows:[{channelId:'c',channel:'Channel c',start:START+3600000,end:START+3600000+100*MIN}],seenInLatestSnapshot:true,lastAiring:START+3600000};
await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;})()});
sql(`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-29T19:00:00Z','x','2026-11-29T19:00:00Z')`);
sql(`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId:RUN,films:[]})}')`);
sql(`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=${GENERATION}`);

// Production order (src/discovery.js saveCandidate): Discovery's own non-member admission is written BEFORE the verified decision, assignment is a separate later step. A crash or yield after the decision leaves an ELIGIBLE target with no slot row.
const decision={status:'verified',filmId:'tmdb_1515392',tmdbId:'1515392',canonicalIdentity:'tmdb:1515392',identitySource:'tmdb_detail',anchor:[100],evidenceKey:Authority.evidenceKey(item)};
await Authority.upsertAdmissions(env,{tmdb_1515392:{id:'tmdb_1515392',tmdbId:'1515392',canonicalIdentity:'tmdb:1515392',title:'Bad Day'}},{lease:env.discoveryLease});
await Authority.writeDecisionDelta(env,{[item.key]:{previous:null,next:decision}});
const decisionRow=()=>JSON.stringify(sql("SELECT observation_key,status,film_id,tmdb_id,decision_hash FROM discovery_decision"));
const decisionBefore=decisionRow();

const snapshot={version:9,snapshotId:'s9',lastSuccessAt:'2026-11-29T20:00:00.000Z',stale:false,films:[{lid:'WnpI',title:'Bad Day',year:2026,url:'https://letterboxd.com/film/bad-day-2026/'}]};
const card=async()=>{
  const programme=await PublishedEpg.readCompletedProgramme(env,RUN);
  return composeWatchlist({snapshot,generation:{watchlist:{updatedAt:null,films:[]},programme},identityByLid:{WnpI:'1515392'}});
};

const showRows=()=>sql("SELECT COUNT(*) AS n FROM published_epg_show")[0].n;
// 1. Verified, eligible target, NOT assigned: the card is unknown (not an empty availability fact).
{
  const out=await card();
  assert.equal(out.doc.films[0].scheduleKnown,false,'verified is not assigned: the availability is unknown');
  assert.deepEqual(out.doc.films[0].shows,[]);assert.deepEqual(out.unknown,['WnpI']);
  assert.equal(showRows(),0);
}

// 2. The scheduler, for real. The setup lease is released (an idle Discovery has none). The Workflow record and the continuation are persisted through the real authority as a finished run leaves them: terminal `complete`, same
// generation. The VM clock is the test's clock (Date.now() inside the handlers is the same clock as `options.now`). The window is the 10 minutes 19:58 to 20:08 UTC, which contains the hourly tick at 20:00; the fast cron fires on
// the even minutes. A recording binding sees every create. A manual chunk is not used. The clock is not "time elapsed after a Sync": it is a model of a window in which the scheduled handlers run.
await Authority.releaseLease(env,env.discoveryLease);
let clock=Date.parse('2026-11-29T19:58:00Z');
const ClockDate=class extends Date{constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}};
const WB=workerBundle();
const source=fs.readFileSync(WB.index,'utf8');
const created=[];
const binding={async create(request){created.push(request);return {id:request.id};},async get(){return {status:async()=>({status:'complete'})};}};
const world={DB:env.DB,BUCKET:env.BUCKET,DISCOVERY_WORKFLOW:binding,TMDB_API_READ_ACCESS_TOKEN:'t',LETTERBOXD_USERNAME:'tester'};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date:ClockDate,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(){},error(){},warn(){}},ASSETS:{},fetch:async()=>new Response('x',{status:404})});
vm.runInContext(source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
context.__env=world;
const run=code=>vm.runInContext(code,context);
const json=value=>JSON.parse(JSON.stringify(value));
const persistWorkflow=async record=>{const current=await run('DiscoveryAuthority.readWorkflow(__env)');const saved=await run('DiscoveryAuthority.writeWorkflow(__env,'+JSON.stringify(record)+','+JSON.stringify(current.etag)+')');assert.equal(saved.saved,true,JSON.stringify(saved));};
const persistContinuation=async record=>{const current=await run('DiscoveryAuthority.readContinuation(__env)');const saved=await run('DiscoveryAuthority.writeContinuation(__env,'+JSON.stringify(record)+','+JSON.stringify(current.etag)+')');assert.equal(saved.saved,true,JSON.stringify(saved));};
// The hourly tick records its own period report (AIR-410) on the workflow record; every other field must stay as persisted.
const workflowOf=()=>json(sql("SELECT instance_id,programme_run_id,series,payload_json FROM discovery_workflow")).map(row=>{const payload=JSON.parse(row.payload_json);delete payload.report;if(payload.outbox!==undefined){assert.deepEqual(payload.outbox,[],'the hourly report leaves no pending outbox entry');delete payload.outbox;}return {...row,payload_json:undefined,payload};});
const continuationOf=()=>json(sql("SELECT programme_run_id,payload_json FROM discovery_continuation"));
const instance='discovery_'+RUN+'_0';
const terminalWorkflow=reason=>({schemaVersion:1,programmeRunId:RUN,series:0,instanceId:instance,phase:'stopped',reason,updatedAt:'2026-11-29T19:50:00.000Z',waitingUntil:null,chunksThisInstance:3,lastProgress:null,recovery:null});
const terminalContinuation={stage:'complete',reason:'complete',at:'2026-11-29T19:50:00.000Z',hopId:null,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN};

// Healthy preconditions: the exact published pin, the open authority and no live lease, so a refusal below cannot be a broken harness.
assert.equal(sql("SELECT programme_run_id AS r FROM published_epg_authority")[0].r,RUN);
assert.equal(sql('SELECT expires_at FROM discovery_lease')[0].expires_at,0,'the setup lease is released: no live Discovery lease while idle');
const slotsBefore=JSON.stringify(sql("SELECT film_id,channel_id,start_ms,end_ms,basis FROM published_epg_show"));
for(const reason of ['complete','backlog_empty']){
  await persistContinuation(terminalContinuation);
  await persistWorkflow(terminalWorkflow(reason));
  const workflowBefore=workflowOf(),continuationBefore=continuationOf();
  const fast=[];
  for(const minute of [-2,0,2,4,6,8,10]){
    clock=Date.parse('2026-11-29T20:00:00Z')+minute*MIN;
    const outcome=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
    fast.push(outcome);
    assert.equal(outcome.started,false,reason+' +'+minute+': '+JSON.stringify(outcome));
    assert.equal(outcome.reason,'stopped',reason+' +'+minute+': the typed answer is the terminal stop, not a refusal or an error: '+JSON.stringify(outcome));
    if(minute===0){
      const hourly=json(await run('reconcileDiscoveryWorkflow(__env,{scheduled:true,now:'+clock+'})'));
      assert.equal(hourly.started,false);assert.equal(hourly.reason,'stopped',reason+': the hourly reconcile at :00 answers the typed terminal stop: '+JSON.stringify(hourly));
    }
  }
  assert.deepEqual(created,[],reason+': no Workflow instance was created inside the window');
  assert.deepEqual(workflowOf(),workflowBefore,'the workflow record is unchanged apart from the hourly period report');
  assert.deepEqual(continuationOf(),continuationBefore,'the continuation is unchanged');
  assert.equal(JSON.stringify(sql("SELECT film_id,channel_id,start_ms,end_ms,basis FROM published_epg_show")),slotsBefore,'no slot row was written');
  assert.equal(decisionRow(),decisionBefore,'the decision is untouched');
  assert.equal((await card()).doc.films[0].scheduleKnown,false,'the Watchlist card stays unknown through the window');
}

// Positive control through the SAME handlers: a runnable state (a non-terminal stop whose recovery is due, and a continuation that says continue) makes the fast tick hand over and create exactly one instance. A harness that
// cannot start anything would fail here.
{
  await persistContinuation({stage:'paused',reason:'epg_committed',at:'2026-11-29T19:50:00.000Z',hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
  await persistWorkflow({...terminalWorkflow('step_failure'),recovery:{attempts:1,reason:'step_failure',at:'2026-11-29T19:40:00.000Z',dueAt:'2026-11-29T19:45:00.000Z',quarantined:false}});
  clock=Date.parse('2026-11-29T20:02:00Z');
  const outcome=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
  assert.equal(created.length,1,'a runnable state starts exactly one instance through the same fast tick: '+JSON.stringify(outcome));
  assert.equal(outcome.started,true,JSON.stringify(outcome));
}

// 3. If the guarded same-generation replay is legitimately reached, it assigns the slot with no TMDB call and no EPG generation move, and the read-time join shows it. A legitimate lease is reacquired for it.
{
  env.discoveryLease=null;const lease2=await Authority.acquireLease(env,{programmeRunId:RUN});env.discoveryLease=lease2.lease;
  const replay=await Authority.replayUnassignedSlots(env,{},{lease:env.discoveryLease});
  assert.equal(replay.outcomes.assigned,1,JSON.stringify(replay.outcomes));
  assert.deepEqual(sql("SELECT film_id,basis FROM published_epg_show"),[{film_id:'tmdb_1515392',basis:'discovery'}]);
  const out=await card();
  assert.deepEqual(out.joined,['WnpI']);assert.equal(out.doc.films[0].shows.length,1);
  assert.equal(sql("SELECT generation FROM published_epg_authority")[0].generation,GENERATION);
  assert.equal(decisionRow(),decisionBefore,'the replay never writes the decision');
  const slotRows=()=>JSON.stringify(sql("SELECT film_id,channel_id,start_ms,end_ms,basis FROM published_epg_show"));
  assert.deepEqual(JSON.parse(slotRows()),[{film_id:'tmdb_1515392',channel_id:'c',start_ms:item.shows[0].start,end_ms:item.shows[0].end,basis:'discovery'}],'the exact slot coordinates');
  const rowsBefore=slotRows();
  assert.equal((await Authority.replayUnassignedSlots(env,{},{lease:env.discoveryLease})).outcomes.assigned,0,'replay assigns nothing more');
  assert.equal(slotRows(),rowsBefore,'the assigned rows are unchanged by a second replay');
}

console.log('discovery-air697-readiness-clock ok');
