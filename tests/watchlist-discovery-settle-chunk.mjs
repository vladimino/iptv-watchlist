// AIR-697 / ADR 0232: the REAL Discovery chunk entry (`resolveDiscoveryChunk`) records receipts and runs settlement; capture off and a schema below 59 leave it untouched.
// Local sqlite stand-ins only. Nothing here calls Cloudflare, TMDB or production D1.
import {holdNames,holdRead} from './on-hold-chain.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import * as AckNs from '../src/watchlist-discovery-ack.js';
import * as SettleNs from '../src/watchlist-discovery-settle.js';
import * as CoverageNs from '../src/watchlist-discovery-coverage.js';
import * as Watchlist from '../src/watchlist-d1.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {addRefColumns,seedBindableFilm} from './typed-refs-fixture.mjs';
import * as RealBinding from '../src/availability-binding.js';
globalThis.availabilityBindingApi=()=>RealBinding;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-chunk-'));
const names=holdNames();
let databases=0;
const migrated=upTo=>{
 const file=path.join(root,'a-'+(databases++)+'.sqlite');
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+names.filter(name=>name<=upTo).map(name=>holdRead(name)).join('\n'),encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 addRefColumns(file);
 return file;
};
const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const RUN='run-chunk',MIN=60000,START=Date.now()+3*3600000;
const T=new Date().toISOString();
const wl={key:'film 1|2000',title:'Film 1',normalizedTitle:'film 1',year:2000,durations:[90],shows:[{channelId:'w',channel:'Channel w',start:START+3600000,end:START+3600000+90*MIN}],seenInLatestSnapshot:true,lastAiring:START};
const item={key:'a',title:'Film a',normalizedTitle:'film a',year:2001,durations:[90],shows:[{channelId:'c',channel:'Channel c',start:START,end:START+90*MIN}],seenInLatestSnapshot:true,lastAiring:START};
async function chunkAgainst(file,{authority=Authority,movieId=101,title='Film a',scopes=true,coverage=true}={}){
 const assigns=[];
 const wrapped=new Proxy(authority,{
  get(target,prop,receiver){
   const value=Reflect.get(target,prop,receiver);
   if(prop!=='assignObservationSlots'||typeof value!=='function')return value;
   return async(...args)=>{assigns.push(args[1]?.observationKey??null);return value.apply(target,args);};
  }
 });
 const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 const movie={id:movieId,title,original_title:title,release_date:'2001-05-01',runtime:90,genres:[],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}};
 const context=vm.createContext({console,Date,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url);return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
  DiscoveryAuthority:wrapped,AvailabilityBinding:RealBinding,...(scopes?{WatchlistDiscoveryAck:AckNs,WatchlistDiscoverySettle:SettleNs,...(coverage?{WatchlistDiscoveryCoverage:CoverageNs}:{})}:{}),pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
  loadJSON:async(target,key)=>{if(key==='programme.json')return {runId:RUN,films:[{id:'member-1',tmdbId:'101',title,original:title,year:2001,runtime:90,shows:[]}]};if(key==='epg/published-generation.json')return {phase:'published',programmeRunId:RUN};const routed=await wrapped.routeRead(target,key);return routed.handled?routed.value:null;},
  saveJSON:async(target,key,value)=>{const routed=await wrapped.routeWrite(target,key,value);if(!routed.handled)throw new Error('not stored');}});
 for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
 const report={films:[{id:'member-1',tmdbId:'101',title,original:title,year:2001,runtime:90,canonicalIdentity:'tmdb:101',shows:[]}]};
 const lease=await wrapped.acquireLease(env,{programmeRunId:RUN,role:'epg'});env.discoveryLease=lease.lease;
 try{
  sql(file,'DELETE FROM discovery_status');
  const status=await context.resolveDiscoveryChunk(env,report,24,lease.lease);
  return {status,assigns,env};
 }finally{await wrapped.releaseLease(env,lease.lease);}
}

async function setup(upTo,{capture}){
 const file=migrated(upTo);
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
 const taken=await Authority.acquireLease(env,{programmeRunId:null,role:'epg'});
 await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;yield wl;})()});
 sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','${T}','x','${T}')`);
 sql(file,`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'film:tmdb_101')`);
 sql(file,`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId:RUN,films:[{id:'film:tmdb_101',tmdbId:'101',shows:[]}]})}')`);
 sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
 env.discoveryLease=taken.lease;
 await Authority.writeDecisionDelta(env,{[wl.key]:{previous:null,next:{status:'verified',filmId:'film:tmdb_101',tmdbId:'101',canonicalIdentity:'tmdb:101',identitySource:'known_epg_alias',evidenceKey:Authority.evidenceKey(wl)}}});
 sql(file,`UPDATE discovery_observation SET payload_json='${JSON.stringify({confirmedSlots:[{channelId:'w',start:wl.shows[0].start,tmdbId:'101'}]})}' WHERE observation_key='${wl.key}'`);
 await Authority.releaseLease(env,taken.lease);
 sql(file,`UPDATE discovery_authority SET programme_run_id='${RUN}', published_programme_run_id='${RUN}'`);
 if(upTo>='0059'){
  sql(file,"UPDATE watchlist_authority SET mode='d1', writes='open', generation=1 WHERE id=1");
  sql(file,`INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,NULL,'${T}',1,'write')`);
  sql(file,`INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('2026-12-02T1400','${T}',1,'i',3,'finished','done','r',0,0,NULL,NULL,NULL,'finished','${T}','committed','${T}',NULL,'done','${T}','${T}','${T}',1,'w')`);
  sql(file,`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_101',1,'tmdb_101','Film 1','${T}'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_101','letterboxd','lb1',1,0); INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_101',1,2000,100,'s','p','u','["Drama"]','{}','${T}'); INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, cohort, held, refresh_epoch, plan_epoch, failures, transport_streak, due_since, updated_at) VALUES ('film:tmdb_101','core','tmdb',0,'complete','live',0,0,0,0,0,'${T}','${T}')`);
  seedBindableFilm(file,'film:tmdb_101','101');
  if(capture)assert.equal((await AckNs.installWatermark(env,{now:Date.now(),epoch:3})).outcome,'installed');
  const out=await Watchlist.publishSnapshot(d1Standin(file),[{id:'lb1',title:'Film 1',year:2000,url:'https://letterboxd.com/film/film-1/'}],{scanId:'c',observedAt:T,runId:'run-c',slotKey:'2026-12-02T1400'},{now:Date.now(),epoch:3});
  assert.equal(out.ok,true,JSON.stringify(out));
 }
 return {file,env};
}
const acks=file=>sql(file,"SELECT lid, kind, state, reason FROM watchlist_discovery_ack ORDER BY lid, kind");
const shows=file=>sql(file,"SELECT COUNT(*) AS n FROM published_epg_show")[0].n;

// Capture on, real coverage: the chunk records the receipt, the bounded lookup finds the verified observation of the Film by its title range, the existing guarded insert writes the showing and the receipt settles ready.
{
 const {file}=await setup('0059_watchlist_discovery_ack.sql',{capture:true});
 const result=await chunkAgainst(file);
 assert.ok(result.status,'the chunk completes');
 assert.deepEqual(acks(file),[{lid:'lb1',kind:'added',state:'settled',reason:null}]);
 assert.equal(sql(file,"SELECT serving_state, metadata_state, identity FROM watchlist_discovery_ack WHERE lid='lb1'")[0].serving_state,'ready');
 assert.equal(sql(file,"SELECT COUNT(*) AS n FROM published_epg_show WHERE film_id='film:tmdb_101' AND match_reason='film 1|2000'")[0].n,1,'the showing of the verified observation is in the authoritative D1 rows');
 assert.equal(sql(file,"SELECT version FROM watchlist_discovery_watermark")[0].version,0,'the chunk does not advance the handoff');
}
// Without the coverage scope the same chunk settles nothing terminally: the receipt stays pending as `coverage_pending`.
{
 const {file}=await setup('0059_watchlist_discovery_ack.sql',{capture:true});
 const result=await chunkAgainst(file,{coverage:false});
 assert.ok(result.status);
 assert.deepEqual(acks(file),[{lid:'lb1',kind:'added',state:'pending',reason:'coverage_pending'}]);
}
// An unverified observation of the same title (an unresolved candidate) keeps the receipt pending: unknown, never absence.
{
 const {file}=await setup('0059_watchlist_discovery_ack.sql',{capture:true});
 sql(file,"DELETE FROM discovery_decision WHERE observation_key='film 1|2000'");
 const result=await chunkAgainst(file);
 assert.ok(result.status);
 assert.deepEqual(acks(file),[{lid:'lb1',kind:'added',state:'pending',reason:'showings_unknown'}]);
}
// Capture off: the chunk behaves as before and touches no receipt.
{
 const {file}=await setup('0059_watchlist_discovery_ack.sql',{capture:false});
 const result=await chunkAgainst(file);
 assert.ok(result.status);
 assert.deepEqual(acks(file),[]);
 assert.equal(sql(file,"SELECT mode FROM watchlist_discovery_wake")[0].mode,'off');
}
// Schema below 59: the receipt tables do not exist and the chunk is unchanged.
{
 const {file}=await setup('0058_watchlist_discovery_handoff.sql',{capture:false});
 const result=await chunkAgainst(file);
 assert.ok(result.status);
 assert.equal(sql(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_discovery_ack'")[0].n,0);
}
// A chunk without the receipt scopes (an older bundle shape) runs untouched.
{
 const {file}=await setup('0059_watchlist_discovery_ack.sql',{capture:true});
 const result=await chunkAgainst(file,{scopes:false});
 assert.ok(result.status);
 assert.deepEqual(acks(file),[]);
}
// A chunk whose budget is already gone still runs the replay slice and writes no receipt. The saved status stays partial, with the safe receipt cursor, and the next same-run chunk records and settles that receipt once.
{
 const {file}=await setup('0059_watchlist_discovery_ack.sql',{capture:true});
 const open=await chunkAgainst(file);
 const stopped=await (async()=>{
  const file2=(await setup('0059_watchlist_discovery_ack.sql',{capture:true})).file;
  const assigns=[];
  const wrapped=new Proxy(Authority,{get(target,prop,receiver){const value=Reflect.get(target,prop,receiver);if(prop!=='assignObservationSlots'||typeof value!=='function')return value;return async(...args)=>{assigns.push(args[1]?.observationKey??null);return value.apply(target,args);};}});
  const env={DB:d1Standin(file2),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
  const movie={id:101,title:'Film a',original_title:'Film a',release_date:'2001-05-01',runtime:90,genres:[],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}};
  const context=vm.createContext({console,Date,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
   fetch(url){const parsed=new URL(url);return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
   DiscoveryAuthority:wrapped,AvailabilityBinding:RealBinding,WatchlistDiscoveryAck:AckNs,WatchlistDiscoverySettle:SettleNs,WatchlistDiscoveryCoverage:CoverageNs,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
   loadJSON:async(target,key)=>{if(key==='programme.json')return {runId:RUN,films:[{id:'member-1',tmdbId:'101',title:'Film a',original:'Film a',year:2001,runtime:90,shows:[]}]};if(key==='epg/published-generation.json')return {phase:'published',programmeRunId:RUN};const routed=await wrapped.routeRead(target,key);return routed.handled?routed.value:null;},
   saveJSON:async(target,key,value)=>{const routed=await wrapped.routeWrite(target,key,value);if(!routed.handled)throw new Error('not stored');}});
  for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
  const report={films:[{id:'member-1',tmdbId:'101',title:'Film a',original:'Film a',year:2001,runtime:90,canonicalIdentity:'tmdb:101',shows:[]}]};
  const lease=await wrapped.acquireLease(env,{programmeRunId:RUN,role:'epg'});env.discoveryLease=lease.lease;
  try{
   sql(file2,"DELETE FROM discovery_status; DELETE FROM discovery_checkpoint; INSERT INTO discovery_status (id, programme_run_id, generation, retry_at, payload_json) VALUES (1, NULL, 0, NULL, NULL); INSERT INTO discovery_checkpoint (id, programme_run_id, generation, hop_id, payload_json) VALUES (1, NULL, 0, NULL, NULL);");
   const status=await context.resolveDiscoveryChunk(env,report,24,lease.lease,null,null,1);
   const budgetHop=context.continuationAfterChunk(status,3,'hop',new Date().toISOString(),RUN);
   const budgetDecision=context.continuationDecision(budgetHop,Date.now());
   const conflictHop=context.continuationAfterChunk({...status,error:'admission_identity_conflict',retryAt:new Date(Date.now()+3600000).toISOString()},3,'hop',new Date().toISOString(),RUN);
   const conflictDecision=context.continuationDecision(conflictHop,Date.now());
   const stored=JSON.parse(sql(file2,'SELECT payload_json FROM discovery_status WHERE id=1')[0].payload_json);
   const acksAfterStop=acks(file2);
   const assignsAfterStop=assigns.length;
   const conflictFile=file2+'.conflict';
   fs.copyFileSync(file2,conflictFile);
   const conflictStatus={...stored,error:'admission_identity_conflict',retryAt:new Date(Date.now()+3600000).toISOString()};
   sql(conflictFile,"UPDATE discovery_status SET payload_json='"+JSON.stringify(conflictStatus).replaceAll("'","''")+"' WHERE id=1");
   const conflictChunk=await context.resolveDiscoveryChunk({...env,DB:d1Standin(conflictFile)},report,24,lease.lease);
   const continued=await context.resolveDiscoveryChunk(env,report,24,lease.lease);
   const kept=sql(file2,'SELECT payload_json FROM discovery_status WHERE id=1')[0];
   return {status,stored,continued,acksAfterStop,assignsAfterStop,budgetHop,budgetDecision,conflictHop,conflictDecision,conflictChunk,kept:kept?JSON.parse(kept.payload_json):null,file:file2};
  }finally{await wrapped.releaseLease(env,lease.lease);}
 })();
 assert.equal(stopped.status.replayAfter,open.status.replayAfter,'a deadline before the receipt scan does not move the replay cursor');
 assert.equal(stopped.status.stage,'partial');
 assert.equal(typeof stopped.status.receiptAfter,'object');
 assert.equal(Number.isInteger(stopped.status.receiptAfter?.version),true);
 assert.deepEqual(stopped.acksAfterStop,[],'an expired budget writes no receipt');
 assert.equal(stopped.assignsAfterStop,0,'no slot assignment starts after the deadline');
 assert.equal(stopped.stored.stage,'partial');
 assert.equal(Number.isInteger(stopped.stored.receiptAfter?.version),true,'the expired chunk persists the safe receipt cursor');
 assert.equal(stopped.kept?.programmeRunId,RUN,'the continuation keeps the status checkpoint');
 assert.equal(stopped.continued.replayAfter,open.status.replayAfter,'the continuation keeps the replay cursor');
 assert.deepEqual(acks(stopped.file),[{lid:'lb1',kind:'added',state:'settled',reason:null}],'the next chunk of the same run records and settles the missing receipt once');
 assert.equal(sql(stopped.file,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack")[0].n,1);
 assert.equal(stopped.budgetHop.retryAt,null,'a budget stop with a receipt cursor is not a provider backoff');
 assert.equal(stopped.budgetDecision.run,true);
 assert.equal(stopped.conflictHop.reason,'backoff');
 assert.equal(stopped.conflictDecision.run,false,'an identity conflict still waits out its retry');
 assert.equal(stopped.conflictChunk.checked,0,'a future identity retry does not enter the candidate walk');
 assert.equal(stopped.conflictChunk.error,'admission_identity_conflict');
 assert.ok(Date.parse(stopped.conflictChunk.retryAt)>Date.now());
 assert.equal(stopped.continued.checked,0,'the owed receipt pass does not enter the candidate walk');
 assert.equal(stopped.continued.error,'wall_budget');
 assert.equal(stopped.continued.stage,stopped.kept.stage,'the stored and returned receipt pass name the same stage');
 assert.equal(stopped.continued.hopId,stopped.kept.hopId);
}
// Two acquired hops. The second is the receipt-only pass: its status names that hop, and a crash after the status write is a completed chunk. A typed refusal of the status write does not checkpoint the new cursor.
{
 const file=(await setup('0059_watchlist_discovery_ack.sql',{capture:true})).file;
 const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 const movie={id:101,title:'Film a',original_title:'Film a',release_date:'2001-05-01',runtime:90,genres:[],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}};
 let refuseStatus=false,checkpoints=[];
 const context=vm.createContext({console,Date,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url);return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
  DiscoveryAuthority:Authority,AvailabilityBinding:RealBinding,WatchlistDiscoveryAck:AckNs,WatchlistDiscoverySettle:SettleNs,WatchlistDiscoveryCoverage:CoverageNs,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
  loadJSON:async(target,key)=>{if(key==='programme.json')return {runId:RUN,films:[{id:'member-1',tmdbId:'101',title:'Film a',original:'Film a',year:2001,runtime:90,shows:[]}]};if(key==='epg/published-generation.json')return {phase:'published',programmeRunId:RUN};const routed=await Authority.routeRead(target,key);return routed.handled?routed.value:null;},
  saveJSON:async(target,key,value)=>{if(refuseStatus&&key==='epg/discovery-status.json'){const error=new Error('discovery_fence');error.code='discovery_fence';throw error;}const routed=await Authority.routeWrite(target,key,value);if(!routed.handled)throw new Error('not stored');}});
 for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
 const report={films:[{id:'member-1',tmdbId:'101',title:'Film a',original:'Film a',year:2001,runtime:90,canonicalIdentity:'tmdb:101',shows:[]}]};
 const first=await Authority.acquireLease(env,{programmeRunId:RUN,role:'epg'});env.discoveryLease=first.lease;
 const openedFirst=new Date(Date.now()-1000).toISOString();
 const priorFirst=await context.readContinuation(env);
 assert.equal(await context.replaceContinuation(env,{stage:'running',reason:null,at:openedFirst,hopId:first.lease.id,remainingChunks:3,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN},priorFirst.etag),true);
 let firstStatus;
 try{firstStatus=await context.resolveDiscoveryChunk(env,report,24,first.lease,async()=>{},null,1);}finally{await Authority.releaseLease(env,first.lease);}
 assert.equal(firstStatus.hopId,first.lease.id);
 const refusalFile=file+'.refusal';
 fs.copyFileSync(file,refusalFile);
 const second=await Authority.acquireLease(env,{programmeRunId:RUN,role:'epg'});
 assert.notEqual(second.lease.id,first.lease.id,'the receipt pass takes a different hop');
 env.discoveryLease=second.lease;
 const openedSecond=new Date().toISOString();
 await new Promise(resolve=>setTimeout(resolve,5));
 const running={stage:'running',reason:null,at:openedSecond,hopId:second.lease.id,remainingChunks:3,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN};
 const priorSecond=await context.readContinuation(env);
 assert.equal(await context.replaceContinuation(env,running,priorSecond.etag),true);
 let crashed=false;
 try{
  await context.resolveDiscoveryChunk(env,report,24,second.lease,async()=>{crashed=true;const error=new Error('lost');error.code='discovery_unavailable';throw error;});
  assert.fail('a lost checkpoint reply must not look like a finished return');
 }catch(error){assert.equal(error.code,'discovery_unavailable');}
 assert.equal(crashed,true,'the status write happens before the continuation write');
 const stored=JSON.parse(sql(file,'SELECT payload_json FROM discovery_status WHERE id=1')[0].payload_json);
 const keptRunning=JSON.parse(sql(file,'SELECT payload_json FROM discovery_continuation WHERE id=1')[0].payload_json);
 assert.equal(stored.hopId,second.lease.id);
 assert.equal(stored.startedAt>=openedSecond,true);
 assert.equal(typeof stored.finishedAt,'string');
 assert.equal(stored.checked,0);
 assert.equal(stored.error,firstStatus.error);
 assert.equal(stored.retryAt,firstStatus.retryAt);
 const health=context.continuationHealth(keptRunning,{id:second.lease.id,expiresAt:Date.now()-1},stored,Date.now(),RUN);
 assert.equal(health.chunkCompleted,true,'the next advance recognises the hop whose status was stored');
 assert.equal(health.failClosed,false);
 const refusalEnv={...env,DB:d1Standin(refusalFile)};
 const refusalLease=await Authority.acquireLease(refusalEnv,{programmeRunId:RUN,role:'epg'});
 refusalEnv.discoveryLease=refusalLease.lease;
 const before=sql(refusalFile,'SELECT payload_json FROM discovery_status WHERE id=1')[0].payload_json;
 refuseStatus=true;checkpoints=[];
 await assert.rejects(context.resolveDiscoveryChunk(refusalEnv,report,24,refusalLease.lease,async summary=>{checkpoints.push(summary);}));
 assert.deepEqual(checkpoints,[],'a refused status write does not checkpoint the new cursor');
 assert.equal(sql(refusalFile,'SELECT payload_json FROM discovery_status WHERE id=1')[0].payload_json,before);
 await Authority.releaseLease(env,second.lease);
 await Authority.releaseLease(refusalEnv,refusalLease.lease);
}
// The deadline moves when coverage starts, after the replay slice has run. The receipt stays pending and the replay cursor is the one that slice wrote.
{
 const open=await chunkAgainst((await setup('0059_watchlist_discovery_ack.sql',{capture:true})).file);
 const moved=await (async()=>{
  const file=(await setup('0059_watchlist_discovery_ack.sql',{capture:true})).file;
  let jump=false,settlementAssigns=0;
  const RealDate=Date;
  function Clock(...args){return new RealDate(...args);}
  Clock.now=()=>jump?RealDate.now()+30*60*1000:RealDate.now();
  Clock.parse=RealDate.parse.bind(RealDate);Clock.UTC=RealDate.UTC.bind(RealDate);
  const wrapped=new Proxy(Authority,{get(target,prop,receiver){const value=Reflect.get(target,prop,receiver);if(prop!=='assignObservationSlots'||typeof value!=='function')return value;return async(...args)=>{if(args[1]?.expectedFilmId)settlementAssigns++;return value.apply(target,args);};}});
  const coverage={...CoverageNs,lookupCoverage:(...args)=>{jump=true;return CoverageNs.lookupCoverage(...args);}};
  const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
  const movie={id:101,title:'Film a',original_title:'Film a',release_date:'2001-05-01',runtime:90,genres:[],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}};
  const context=vm.createContext({console,Date:Clock,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
   fetch(url){const parsed=new URL(url);return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
   DiscoveryAuthority:wrapped,AvailabilityBinding:RealBinding,WatchlistDiscoveryAck:AckNs,WatchlistDiscoverySettle:SettleNs,WatchlistDiscoveryCoverage:coverage,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
   loadJSON:async(target,key)=>{if(key==='programme.json')return {runId:RUN,films:[{id:'member-1',tmdbId:'101',title:'Film a',original:'Film a',year:2001,runtime:90,shows:[]}]};if(key==='epg/published-generation.json')return {phase:'published',programmeRunId:RUN};const routed=await wrapped.routeRead(target,key);return routed.handled?routed.value:null;},
   saveJSON:async(target,key,value)=>{const routed=await wrapped.routeWrite(target,key,value);if(!routed.handled)throw new Error('not stored');}});
  for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
  const report={films:[{id:'member-1',tmdbId:'101',title:'Film a',original:'Film a',year:2001,runtime:90,canonicalIdentity:'tmdb:101',shows:[]}]};
  const lease=await wrapped.acquireLease(env,{programmeRunId:RUN,role:'epg'});env.discoveryLease=lease.lease;
  try{
   sql(file,'DELETE FROM discovery_status');
   const status=await context.resolveDiscoveryChunk(env,report,24,lease.lease,null,null);
   return {status,settlementAssigns,file};
  }finally{await wrapped.releaseLease(env,lease.lease);}
 })();
 assert.equal(moved.status.replayAfter,open.status.replayAfter,'a deadline during coverage does not move the replay cursor');
 assert.deepEqual(acks(moved.file),[{lid:'lb1',kind:'added',state:'pending',reason:'pending'}],'the receipt stays pending when coverage crosses the deadline');
 assert.equal(moved.settlementAssigns,0,'no settlement assignment starts after coverage crosses the deadline');
}
console.log('watchlist discovery settle chunk ok');
