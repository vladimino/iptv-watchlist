// ADR 0232: the fast tick creates one successor for a complete owner when capture owes work, and creates nothing for a live owner or a refused gate.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {loadBundle,buildScenario,root} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Ack from '../src/watchlist-discovery-ack.js';
import * as Authority from '../src/discovery-authority.js';

const scenario=await buildScenario('d1');
const file=root+'/wake.sqlite';
fs.copyFileSync(scenario.dbFile,file);
const db=d1Standin(file);
const NOW=Date.parse('2026-11-30T02:10:00.000Z');
const PAST=new Date(NOW-3600000).toISOString();
const RUN='33333333-3333-4333-8333-333333333333';
const bucket=new MemoryBucket();
const programme={runId:RUN,updatedAt:PAST,watchlistCount:0,films:[],catalogFilms:[],stats:{}};
const published=await PublishedEpg.publishGeneration({DB:db,BUCKET:bucket},{programmeRunId:RUN,phase:'published',expectedProgrammeRunId:'22222222-2222-4222-8222-222222222222',programme,watchlist:{updatedAt:PAST,films:[]}},{now:NOW});
assert.ok(published.pointed,JSON.stringify(published));
db.sql("UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+RUN+"', published_programme_run_id='"+RUN+"' WHERE id=1");
db.sql("UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(NOW-1000)+", programme_run_id='"+RUN+"' WHERE id=1");
db.sql("UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+RUN+"' WHERE id=1");
db.sql("UPDATE watchlist_authority SET mode='d1', writes='open', generation=1 WHERE id=1");
const T=new Date(NOW).toISOString();
const SLOT='2026-11-30T0210';
db.sql("INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,NULL,'"+T+"',1,'write')");
db.sql("INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('"+SLOT+"','"+T+"',1,'inst',1,'finished','done','run',0,0,NULL,NULL,NULL,'finished','"+T+"','committed','"+T+"',NULL,'done','"+T+"','"+T+"','"+T+"',1,'write')");
assert.equal((await Ack.installWatermark(db,{now:NOW,epoch:3})).outcome,'installed');
const snap=await Watchlist.publishSnapshot(db,[{id:'lb1',title:'Film',year:2000,url:'https://letterboxd.com/film/film/'}],{scanId:'wake',observedAt:T,runId:'run-wake',slotKey:SLOT},{now:NOW,epoch:3});
assert.equal(snap.ok,true,JSON.stringify(snap));
const summary=await Ack.readHandoffSummary(db);
assert.equal(summary.sourceAhead,true,JSON.stringify(summary));
db.sql("UPDATE published_epg_authority SET madrid_run_key='2026-11-29', finalized_run_id='"+RUN+"' WHERE id=1");

const bundle=await loadBundle();
const source=bundle.source;
const created=[];
const binding={async create(request){created.push(request);return {id:request.id};},async get(id){return {status:async()=>({status:created.some(item=>item.id===id)?'running':'complete'})};}};
let clock=NOW;
const ClockDate=class extends Date{constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date:ClockDate,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(){},error(){},warn(){}},ASSETS:{},fetch:async()=>new Response('x',{status:404})});
vm.runInContext(source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace(/^export /gm,''),context);
context.__env={DB:db,BUCKET:bucket,DISCOVERY_WORKFLOW:binding,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
const run=code=>vm.runInContext(code,context);
const json=value=>JSON.parse(JSON.stringify(value));
const instance='discovery_'+RUN.replace(/[^0-9A-Za-z]/g,'').slice(0,32)+'_0';
async function persist(name,record){
 const current=json(await run('DiscoveryAuthority.read'+name+'(__env)'));
 const saved=json(await run('DiscoveryAuthority.write'+name+'(__env,'+JSON.stringify(record)+','+JSON.stringify(current.etag)+')'));
 assert.equal(saved.saved,true,name+' '+JSON.stringify(saved));
}
const terminal={stage:'complete',reason:'complete',at:PAST,hopId:null,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN,report:{hour:'h',checked:1},outbox:[{id:'pending'}],rollover:{request:'kept'}};
await persist('Continuation',terminal);
await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series:2,instanceId:instance,phase:'stopped',reason:'complete',updatedAt:PAST,waitingUntil:null,chunksThisInstance:3,lastProgress:null,recovery:null,report:terminal.report,outbox:terminal.outbox,rollover:terminal.rollover});
const started=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.equal(started.started,true,JSON.stringify(started));
assert.equal(created.length,1);
assert.equal(created[0].id,'discovery_'+RUN.replace(/[^0-9A-Za-z]/g,'').slice(0,32)+'_3');
assert.equal(created[0].params.series,3);
const carried=json(await run('DiscoveryAuthority.readWorkflow(__env)')).record;
assert.equal(carried.report.checked,1);
assert.equal(carried.outbox[0].id,'pending');
assert.equal(carried.rollover.request,'kept');
const again=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.equal(again.started,false,JSON.stringify(again));
assert.equal(created.length,1,'a live successor is not created twice');

const before=json(await run('DiscoveryAuthority.readContinuation(__env)')).etag;
await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series:2,instanceId:instance,phase:'stopped',reason:'stale_generation',updatedAt:PAST,waitingUntil:null,chunksThisInstance:0,lastProgress:null,recovery:null});
const stale=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.notEqual(stale.started,true,JSON.stringify(stale));
assert.equal(created.length,1);
assert.equal(json(await run('DiscoveryAuthority.readContinuation(__env)')).etag,before,'a stale workflow generation changes no continuation');
await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series:2,instanceId:instance,phase:'stopped',reason:'recovery_exhausted',updatedAt:PAST,waitingUntil:null,chunksThisInstance:0,lastProgress:null,recovery:{quarantined:true}});
const exhausted=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.notEqual(exhausted.started,true,JSON.stringify(exhausted));
assert.equal(created.length,1,'quarantine creates nothing');

async function revisions(){
 const continuation=json(await run('DiscoveryAuthority.readContinuation(__env)'));
 const workflow=json(await run('DiscoveryAuthority.readWorkflow(__env)'));
 return {continuation:continuation.etag,workflow:workflow.etag,crecord:continuation.record,wrecord:workflow.record};
}
async function restoreTerminal(reason){
 await persist('Continuation',{...terminal,stage:'complete',reason,remainingChunks:0,retryAt:null});
 await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series:2,instanceId:instance,phase:'stopped',reason,updatedAt:PAST,waitingUntil:null,chunksThisInstance:0,lastProgress:null,recovery:null,report:terminal.report,outbox:terminal.outbox,rollover:terminal.rollover});
}
const rawBatch=db.batch.bind(db);
let inject=null;
db.batch=async statements=>{
 if(inject&&statements.some(item=>String(item.text).includes('watchlist_discovery_wake'))){const sql=inject;inject=null;db.sql(sql);}
 return rawBatch(statements);
};
await restoreTerminal('complete');
const quiet=await revisions();
inject="UPDATE discovery_lease SET lease_id='foreign', expires_at="+(NOW+600000)+" WHERE id=1";
const raced=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.notEqual(raced.started,true,JSON.stringify(raced));
const afterLease=await revisions();
assert.equal(afterLease.continuation,quiet.continuation);
assert.equal(afterLease.workflow,quiet.workflow);
assert.equal(created.length,1,'a lease taken before the batch creates nothing');
db.sql("UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(NOW-1000)+" WHERE id=1");
inject="UPDATE discovery_workflow SET revision=revision+1 WHERE id=1";
const movedWorkflow=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.notEqual(movedWorkflow.started,true,JSON.stringify(movedWorkflow));
assert.equal(created.length,1);
const afterWorkflow=await revisions();
assert.equal(afterWorkflow.crecord.reason,'complete','a moved workflow revision leaves the continuation');
await restoreTerminal('complete');
const beforePublication=await revisions();
inject="UPDATE published_epg_authority SET programme_run_id='44444444-4444-4444-8444-444444444444' WHERE id=1";
const movedPublication=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.notEqual(movedPublication.started,true,JSON.stringify(movedPublication));
db.sql("UPDATE published_epg_authority SET programme_run_id='"+RUN+"' WHERE id=1");
const afterPublication=await revisions();
assert.equal(afterPublication.continuation,beforePublication.continuation);
assert.equal(created.length,1,'a moved publication creates nothing');
await persist('Continuation',{...terminal,stage:'interrupted',reason:'interrupted',retryAt:null});
await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series:2,instanceId:instance,phase:'stopped',reason:'complete',updatedAt:PAST,waitingUntil:null,chunksThisInstance:0,lastProgress:null,recovery:null});
const guarded=await revisions();
const interrupted=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.equal(interrupted.reason,'continuation_guard',JSON.stringify(interrupted));
assert.equal((await revisions()).continuation,guarded.continuation);
assert.equal(created.length,1,'an interrupted continuation is not replaced');

const version=db.sql('SELECT version FROM watchlist_current WHERE id=1')[0].version;
execFileSync('sqlite3',[file,`DROP TRIGGER watchlist_discovery_watermark_forward;
UPDATE watchlist_discovery_watermark SET version=(SELECT version FROM watchlist_current WHERE id=1);
CREATE TRIGGER watchlist_discovery_watermark_forward BEFORE UPDATE ON watchlist_discovery_watermark FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_watermark_leap')
 WHERE NEW.id <> 1 OR NEW.version <> OLD.version + 1 OR NEW.version > (SELECT version FROM watchlist_current WHERE id = 1);
END;`]);
const due=new Date(NOW-1000).toISOString();
const snapId=db.sql('SELECT snapshot_id FROM watchlist_snapshot LIMIT 1')[0].snapshot_id;
db.sql("INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, closed_at, slot_status, identity, programme_generation, state, due_at, reason, breach, metadata_state, serving_state, revision, updated_at) VALUES ('"+snapId+"','added','lb1',"+version+",'"+SLOT+"','"+due+"','"+due+"','finished','film:tmdb:1','"+RUN+"','pending','"+due+"','due',NULL,NULL,NULL,1,'"+due+"')");
await restoreTerminal('backlog_empty');
const probe=json(await run('readHandoffSummary(__env)'));
assert.equal(probe.ok,true,JSON.stringify(probe));
assert.equal(probe.sourceAhead,false,JSON.stringify(probe));
assert.equal(typeof probe.nextDue,'string',JSON.stringify(probe));
const beforeLoss=created.length;
binding.create=async()=>{throw new Error('lost response');};
const lost=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.equal(lost.reason,'start_uncertain',JSON.stringify(lost));
assert.equal(created.length,beforeLoss,'a lost create records no second id');
const admittedId='discovery_'+RUN.replace(/[^0-9A-Za-z]/g,'').slice(0,32)+'_3';
binding.create=async request=>{created.push(request);return {id:request.id};};
clock=NOW+61000;
const recovered=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.equal(recovered.started,true,JSON.stringify(recovered));
assert.equal(created.at(-1).id,admittedId,'recovery uses the admitted id');

execFileSync('sqlite3',[file,`DROP TRIGGER watchlist_discovery_wake_forward;
UPDATE watchlist_discovery_wake SET mode='off';
CREATE TRIGGER watchlist_discovery_wake_forward BEFORE UPDATE ON watchlist_discovery_wake FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_wake_regress')
 WHERE NEW.id <> 1 OR NEW.generation <> OLD.generation + 1 OR NOT (OLD.mode = 'off' AND NEW.mode = 'capture');
END;`]);
const step={async do(_name,fn){return await fn();},async sleepUntil(){}};
const ports={ratings:{async run(){return {done:true,outcome:'finished'};}},watchlist:{async run(){return {done:true,outcome:'no_change'};}},reconcile:{async run(){return {done:true,outcome:'skipped'};}}};
const openKey='2026-11-30T0430';
db.sql("INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('"+openKey+"','"+T+"',0,'letterboxd',3,'running','watchlist','run',0,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'"+T+"',NULL,'"+T+"',1,'write')");
context.__ports=ports;
context.__step=step;
const dormant=json(await run('LetterboxdSync.run(__env,{slotKey:"'+openKey+'",series:0,epoch:3},__step,{now:()=>'+NOW+',ports:__ports})'));
assert.equal(dormant.watchlistWake.action,'dormant',JSON.stringify(dormant));
assert.equal(dormant.watchlistWake.reason,'capture_off');
db.sql("UPDATE watchlist_discovery_wake SET mode='capture', generation=generation+1 WHERE id=1");
db.sql("UPDATE discovery_lease SET lease_id='foreign', expires_at="+(NOW+600000)+" WHERE id=1");
const refusedKey='2026-11-30T1030';
db.sql("INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('"+refusedKey+"','"+T+"',0,'letterboxd-2',3,'running','watchlist','run',0,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'"+T+"',NULL,'"+T+"',1,'write')");
const refused=json(await run('LetterboxdSync.run(__env,{slotKey:"'+refusedKey+'",series:0,epoch:3},__step,{now:()=>'+NOW+',ports:__ports})'));
assert.equal(refused.watchlistWake.started,false,JSON.stringify(refused.watchlistWake));
assert.notEqual(refused.watchlistWake.reason,'capture_off');
