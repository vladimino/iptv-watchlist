// AIR-697 (fifth slice, branch 2): a Watchlist Film whose broadcast Discovery has VERIFIED but not yet ASSIGNED. Offline: sqlite stand-ins, the real Discovery authority and the real completed programme read, the real read-time
// Watchlist composition and the real recovery plan with an explicit clock. Nothing is seeded that the Watchlist-only path would not have: the decision exists (Discovery verified the broadcast earlier), the catalog Film
// `tmdb_<id>` does not (the Watchlist admission does not create it), and no slot row exists. It reproduces the known barriers; it is NOT a production latency measurement.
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

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-clock-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
const file=path.join(root,'a.sqlite');
{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr||'migration failed');}
const sql=text=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const RUN='run-air697',MIN=60000,START=Date.parse('2026-11-29T20:00:00Z');
const GENERATION=7;

sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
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

// 2. The scheduler, for real. The Workflow record is persisted through the real authority (the way a finished Discovery run leaves it), terminal `complete`, same generation. The REAL fast-tick handler and the REAL hourly
// reconcile of the built Worker read that persisted record, the published pointer and the admission gate; a recording binding sees every create. A manual chunk is not used.
const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8',maxBuffer:1<<26});assert.equal(built.status,0,built.stderr);
const source=fs.readFileSync('dist/server/index.js','utf8');
const created=[];
const binding={async create(request){created.push(request);return {id:request.id};},async get(){return {status:async()=>({status:'complete'})};}};
const world={DB:env.DB,BUCKET:env.BUCKET,DISCOVERY_WORKFLOW:binding,TMDB_API_READ_ACCESS_TOKEN:'t',LETTERBOXD_USERNAME:'tester'};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(){},error(){},warn(){}},ASSETS:{},fetch:async()=>new Response('x',{status:404})});
vm.runInContext(source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
context.__env=world;
const run=code=>vm.runInContext(code,context);
const t0=Date.parse('2026-11-29T20:05:00Z');
for(const reason of ['complete','backlog_empty']){
  const record={schemaVersion:1,programmeRunId:RUN,series:0,instanceId:'discovery_'+RUN+'_0',phase:'stopped',reason,updatedAt:new Date(t0).toISOString(),waitingUntil:null,chunksThisInstance:3,lastProgress:null,recovery:null};
  const current=await run('DiscoveryAuthority.readWorkflow(__env)');
  const saved=await run('DiscoveryAuthority.writeWorkflow(__env,'+JSON.stringify(record)+','+JSON.stringify(current.etag)+')');
  assert.equal(saved.saved,true,'the terminal record is persisted through the real authority: '+JSON.stringify(saved));
  const outcomes=[];
  // The natural 10 minute window after the Sync: the fast cron (every two minutes) and the hourly tick at its minute.
  for(const minute of [2,4,6,8,10]){
    context.__now=t0+minute*MIN;
    outcomes.push(JSON.parse(JSON.stringify(await run('reconcileDiscoveryRecovery(__env,{now:__now})'))));
  }
  const hourly=JSON.parse(JSON.stringify(await run('reconcileDiscoveryWorkflowAttempt(__env,{scheduled:true,now:'+(t0+10*MIN)+'})')));
  assert.deepEqual(created,[],reason+': no Workflow instance is created by the fast ticks or the hourly reconcile inside 10 minutes: '+JSON.stringify({outcomes,hourly}));
  for(const o of outcomes)assert.equal(o.started,false,reason+': '+JSON.stringify(o));
  assert.equal(showRows(),0,'no assignment happened on its own');
  assert.equal(decisionRow(),decisionBefore,'the decision is untouched');
  const out=await card();
  assert.equal(out.doc.films[0].scheduleKnown,false,'the Watchlist card stays truthfully unknown through the whole window');
}

// 3. If the guarded same-generation replay is legitimately reached, it assigns the slot with no TMDB call and no EPG generation move, and the read-time join shows it. Idempotent.
{
  const replay=await Authority.replayUnassignedSlots(env,{},{lease:env.discoveryLease});
  assert.equal(replay.outcomes.assigned,1,JSON.stringify(replay.outcomes));
  assert.deepEqual(sql("SELECT film_id,basis FROM published_epg_show"),[{film_id:'tmdb_1515392',basis:'discovery'}]);
  const out=await card();
  assert.deepEqual(out.joined,['WnpI']);assert.equal(out.doc.films[0].shows.length,1);
  assert.equal(sql("SELECT generation FROM published_epg_authority")[0].generation,GENERATION);
  assert.equal(decisionRow(),decisionBefore,'the replay never writes the decision');
  assert.equal((await Authority.replayUnassignedSlots(env,{},{lease:env.discoveryLease})).outcomes.assigned,0,'replay is idempotent');
}

console.log('discovery-air697-readiness-clock ok');
