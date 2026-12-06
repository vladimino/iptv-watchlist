// AIR-737 slice (b) / ADR 0247 (Accepted): the Catalog Enrichment episode as a D1 domain entity. Offline: the REAL migrations (through 0067) on scratch sqlite, the REAL shared publisher, the REAL Events authority marker,
// the REAL acquireLease / drain tick bookkeeping / seal / delivery. INERT: nothing here activates admission in production; `openAdmission` is called by the test only.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migratedD1,switchEventsToD1} from './event-authority-lib.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as E from '../src/catalog-enrichment-episode-d1.js';
import * as W from '../src/catalog-enrichment-workflow.js';

const T0=Date.parse('2026-12-06T10:00:00.000Z');
const HOUR=3600000;
const iso=ms=>new Date(ms).toISOString();
const run=file=>({DB:d1Standin(file)});
const tick=(file,gen,{counts={},stop='idle',state='finished',end=T0+gen*60000}={})=>sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen) VALUES ('t-g${gen}','${iso(end-1000)}','${iso(end)}','${state}','${JSON.stringify({units:2,steps:1,errors:0,failedStatements:0,bySource:{tmdb:2},...counts,stop}).replace(/'/g,"''")}',${gen})`);
const setRun=(file,gen,lease=null)=>sql(file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at,attempt_gen) VALUES ('catalog_enrichment',${lease?`'${lease}','${iso(T0+10*HOUR)}'`:'NULL,NULL'},'${iso(T0)}',${gen}) ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,attempt_gen=excluded.attempt_gen`);
const episodes=file=>sql(file,'SELECT * FROM catalog_enrichment_episode ORDER BY lower_gen');
const events=file=>sql(file,'SELECT id,occurred_at,details FROM event_record ORDER BY seq');
const NOW=iso(T0+5*HOUR);

// ---- acquire advances the generation in the same statement; a held lease advances nothing ----
{
 const file=migrated();const env=run(file);
 const a=await S.acquireLease(env,{leaseId:'lease-aaaaaaaa',now:iso(T0)});
 assert.deepEqual([a.acquired,a.attemptGen],[true,1],'first acquire = generation 1');
 const held=await S.acquireLease(env,{leaseId:'lease-bbbbbbbb',now:iso(T0+1000)});
 assert.deepEqual(held,{acquired:false},'a live lease is not taken and the generation does not move');
 assert.equal(sql(file,"SELECT attempt_gen AS g FROM projection_run")[0].g,1);
 await S.releaseLease(env,{leaseId:'lease-aaaaaaaa',now:iso(T0+2000)});
 const b=await S.acquireLease(env,{leaseId:'lease-cccccccc',now:iso(T0+3000)});
 assert.deepEqual([b.acquired,b.attemptGen],[true,2],'every acquisition advances the generation by one');
}
// ---- schema without 0067: legacy statement, no generation ----
{
 const file=migrated(66);const env=run(file);
 const a=await S.acquireLease(env,{leaseId:'lease-aaaaaaaa',now:iso(T0)});
 assert.deepEqual([a.acquired,a.attemptGen],[true,null],'no attempt_gen column: the legacy acquire, no generation, nothing guessed');
 assert.equal(await E.episodeSchema(d1Standin(file)),'absent');
 const sealed=await E.sealEpisode(env,{now:NOW});
 assert.deepEqual(sealed,{sealed:false,reason:'absent'});
 assert.deepEqual(await E.deliverEpisodes(env,{nowMs:T0+HOUR}),{taken:0,delivered:0,failed:0,skipped:'absent'});
}

// ---- seal: frozen result of the interval, next open row, delivery of the final Event ----
{
 const file=migratedD1();const env=run(file);
 setRun(file,3);
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'no_open'},'no open row: admission is not active, nothing is sealed');
 assert.deepEqual(await E.openAdmission(env,{now:NOW}),{opened:true,lowerGen:4},'the first row starts at attempt_gen+1');
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'not_ready'},'attempt_gen below lower_gen: nothing to seal');
 setRun(file,6);
 tick(file,4);tick(file,5,{counts:{failedStatements:2}});tick(file,6,{counts:{errors:1}});
 setRun(file,6,'lease-live-1');
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'lease_live'},'a live lease: no seal');
 setRun(file,6);
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:true,lowerGen:4,closedThrough:6});
 const rows=episodes(file);
 assert.deepEqual(rows.map(r=>[r.lower_gen,r.closed_through,r.close_reason]),[[4,6,'quiescence'],[7,null,null]],'sealed row and the next open row at closed_through+1');
 assert.deepEqual([rows[0].units,rows[0].film_steps,rows[0].errors,rows[0].failed_statements,rows[0].by_source_json],[6,3,1,2,'{"tmdb":6}'],'frozen result from the ticks of the interval');
 assert.deepEqual([rows[0].first_warning_gen,rows[0].first_error_gen],[5,6],'first positives from stored ticks');
 // a late tick inside the interval does not change the frozen result (the trigger refuses any rewrite)
 assert.throws(()=>sql(file,'UPDATE catalog_enrichment_episode SET units=99 WHERE lower_gen=4'),/sealed/);
 const stats=await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 assert.deepEqual([stats.taken,stats.delivered,stats.failed],[1,3,0],'warning, error and final delivered');
 assert.deepEqual(events(file).map(e=>e.id),['ceep-4-sql_warning-1','ceep-4-enrichment_error-1','ceep-4-final']);
 const final=JSON.parse(events(file)[2].details);
 assert.deepEqual([final.report,final.counts],['final',{units:6,filmSteps:3,errors:1,failedStatements:2}]);
 assert.deepEqual(events(file).map(e=>e.occurred_at).slice(0,2),[iso(T0+5*60000),iso(T0+6*60000)],'warning and error carry the end of their own tick');
 const again=await E.deliverEpisodes(env,{nowMs:T0+7*HOUR});
 assert.deepEqual([again.taken,again.delivered],[0,0],'delivered episode leaves the owed set');
 assert.equal(events(file).length,3,'no second Event');
 // the seal is idempotent: the open row [7, ...] has no ticks yet
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'not_ready'});
}

// ---- unknown stays NULL: a missing tick or an error-stopped tick makes the totals unknown, never zero ----
{
 const file=migratedD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1);tick(file,3,{counts:{errors:2}});setRun(file,3);
 assert.equal((await E.sealEpisode(env,{now:NOW})).sealed,true);
 const row=episodes(file)[0];
 assert.deepEqual([row.units,row.film_steps,row.errors,row.failed_statements,row.by_source_json],[null,null,null,null,null],'generation 2 has no tick: every total is unknown');
 assert.equal(row.first_error_gen,3,'a stored positive is still the first error');
 await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 const final=JSON.parse(events(file).find(e=>e.id==='ceep-1-final').details);
 assert.deepEqual(final.counts,{units:null,filmSteps:null,errors:null,failedStatements:null});
}
{
 const file=migratedD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{stop:'error',state:'stopped',counts:{units:5}});setRun(file,1);
 await E.sealEpisode(env,{now:NOW});
 assert.equal(episodes(file)[0].units,null,'a tick that stopped with `error` is not complete: unknown, not a partial sum');
}

// ---- an empty interval seals nothing; stopping admission removes a proven-empty open row ----
{
 const file=migratedD1();const env=run(file);
 setRun(file,2);
 await E.openAdmission(env,{now:NOW});
 setRun(file,3);
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'empty'},'a generation with no stored tick: nothing is sealed, nothing published');
 assert.deepEqual(await E.stopAdmission(env,{now:NOW}),{stopped:true,sealed:false});
 assert.equal(episodes(file).length,0,'the empty open row is removed');
}
// ---- stopping with observed work: seal with reason `stopped` and no successor; restart opens a new row ----
{
 const file=migratedD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1);setRun(file,1);
 assert.deepEqual(await E.stopAdmission(env,{now:NOW}),{stopped:true,sealed:true});
 assert.deepEqual(episodes(file).map(r=>[r.lower_gen,r.close_reason]),[[1,'stopped']],'no successor row');
 setRun(file,4);
 assert.deepEqual(await E.openAdmission(env,{now:NOW}),{opened:true,lowerGen:5},'restart opens at the current attempt_gen+1');
}
// ---- admission is never opened while Events authority is not d1 ----
{
 const file=migrated();setRun(file,1);
 assert.deepEqual(await E.openAdmission(run(file),{now:NOW}),{opened:false,reason:'authority_not_d1'});
 assert.equal(episodes(file).length,0);
}

// ---- shared owed predicate: covered ticks are diagnostic only, uncovered ticks still owe per-tick Events ----
{
 const file=migratedD1();const env=run(file);
 tick(file,1);                       // before admission: legacy period, owes
 sql(file,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('legacy-null','2026-12-06T09:00:00.000Z','2026-12-06T09:00:01.000Z','finished','{}')");
 await E.openAdmission(env,{now:NOW});  // lower_gen = 1 when attempt_gen row is absent
 const aware=await S.episodeAwareSchema(d1Standin(file));
 assert.equal(aware,true);
 const owed=sql(file,`SELECT tick_id FROM catalog_enrichment_tick WHERE ${S.owedWhere(true)} ORDER BY tick_id`).map(r=>r.tick_id);
 assert.deepEqual(owed,['legacy-null'],'the tick covered by the open episode is not owed; a tick without a generation always is');
 const stats=await S.deliverTicks(env,{nowMs:T0+HOUR*8});
 assert.deepEqual([stats.taken,stats.delivered],[1,1],'deliverTicks follows the same predicate');
 sql(file,"INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'2026-12-06T09:00:00.000Z','test')");
 assert.equal((await S.readMonitorFacts(env,{now:iso(T0+9*HOUR)})).delivery.pending,0,'the aggregate follows the same predicate (the covered tick is not pending, the legacy one was delivered)');
}

// ---- publication: a lost reply is settled by the delivered marker; failure backs off per row ----
{
 const file=migratedD1();const real=d1Standin(file);
 await E.openAdmission({DB:real},{now:NOW});
 tick(file,1,{counts:{errors:1}});setRun(file,1);
 await E.sealEpisode({DB:real},{now:NOW});
 let armed=true;
 const lossy=new Proxy(real,{get(target,key){if(key==='batch')return async(...args)=>{const result=await target.batch(...args);if(armed&&args[0].some(item=>/SET warning_delivered_at|SET error_delivered_at|SET final_delivered_at/.test(item.text||''))){armed=false;throw new Error('reply lost');}return result;};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 const stats=await E.deliverEpisodes({DB:lossy},{nowMs:T0+6*HOUR});
 assert.equal(stats.failed,0,'the marker settles the ambiguous batch: delivered, not failed');
 assert.equal(events(file).length,2,'error and final published once each');
 assert.equal(episodes(file)[0].attempts,0);
}
{
 const file=migratedD1();const real=d1Standin(file);
 await E.openAdmission({DB:real},{now:NOW});
 tick(file,1);setRun(file,1);
 await E.sealEpisode({DB:real},{now:NOW});
 const broken=new Proxy(real,{get(target,key){if(key==='batch')return async()=>{throw new Error('d1 down');};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 const stats=await E.deliverEpisodes({DB:broken},{nowMs:T0+6*HOUR});
 assert.deepEqual([stats.delivered,stats.failed],[0,1]);
 assert.deepEqual([episodes(file)[0].attempts,episodes(file)[0].next_attempt_at],[1,T0+6*HOUR+HOUR],'per-row backoff');
 assert.deepEqual(await E.deliverEpisodes({DB:real},{nowMs:T0+6*HOUR+1000}),{taken:0,delivered:0,failed:0},'not due yet');
 const ok=await E.deliverEpisodes({DB:real},{nowMs:T0+8*HOUR});
 assert.equal(ok.delivered,1,'due again: delivered');
 assert.equal(events(file).length,1);
}
// ---- reconcile: a confirmed paused control is quiescence; the safety net seals and delivers BEFORE the not-active return ----
{
 const file=migratedD1();const env=run(file);
 sql(file,"INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'paused',2,3,'2026-12-06T09:00:00.000Z','test')");
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{counts:{failedStatements:1}});setRun(file,1);
 const result=await W.reconcile(env,{clock:()=>iso(T0+6*HOUR)});
 assert.deepEqual(result,{reconciled:false,reason:'not_active'});
 assert.deepEqual(episodes(file).map(r=>[r.lower_gen,r.closed_through]),[[1,1],[2,null]],'sealed with a successor');
 assert.deepEqual(events(file).map(e=>e.id),['ceep-1-sql_warning-1','ceep-1-final'],'warning and final delivered by the safety net');
 // a live lease blocks the seal even while the control is paused
 tick(file,2);setRun(file,2,'lease-live-2');
 await W.reconcile(env,{clock:()=>iso(T0+7*HOUR)});
 assert.equal(episodes(file)[1].closed_through,null,'a live lease: nothing sealed');
}
console.log('catalog-enrichment-episode-d1: ok');
