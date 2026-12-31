// AIR-737 slice (b) / ADR 0247 (Accepted): the Catalog Enrichment episode as a D1 domain entity. Offline: the REAL migrations (through 0068) on scratch sqlite, the REAL shared publisher, the REAL Events authority marker,
// the REAL acquireLease / reportTick / seal / delivery / reconcile. INERT: nothing here activates admission in production; `openAdmission` is called by the test only.
// AIR-804 keep: owed warning/error/final is the episode delivered-mark columns, not absence of `event_record`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {migratedEpisode,migratedEpisodeD1} from './catalog-enrichment-episode-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as E from '../src/catalog-enrichment-episode-d1.js';
import {countingEnv} from '../src/catalog-enrichment-drain.js';
import * as W from '../src/catalog-enrichment-workflow.js';

const T0=Date.parse('2026-12-06T10:00:00.000Z');
const HOUR=3600000;
const iso=ms=>new Date(ms).toISOString();
const run=file=>({DB:d1Standin(file)});
const SOURCE={tmdb:{requests:2,transport:0,failed:0,cooldownSkips:0}};
const tick=(file,gen,{counts={},stop='idle',state='finished',end=T0+gen*60000}={})=>sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen) VALUES ('t-g${gen}','${iso(end-1000)}','${iso(end)}','${state}','${JSON.stringify({units:2,steps:1,errors:0,failedStatements:0,bySource:SOURCE,...counts,stop}).replace(/'/g,"''")}',${gen})`);
const setRun=(file,gen,lease=null)=>sql(file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at,attempt_gen) VALUES ('catalog_enrichment',${lease?`'${lease}','${iso(T0+10*HOUR)}'`:'NULL,NULL'},'${iso(T0)}',${gen}) ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until,attempt_gen=excluded.attempt_gen`);
const control=(file,state)=>{
 const row=sql(file,'SELECT state FROM catalog_enrichment_control WHERE id=1')[0];
 if(!row){sql(file,"INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'2026-12-06T09:00:00.000Z','test')");}
 const from=row?.state||'inactive';
 if(from===state)return;
 if(from==='inactive'&&state==='paused'){control(file,'active');return control(file,'paused');}
 sql(file,`UPDATE catalog_enrichment_control SET state='${state}',generation=generation+1,revision=revision+1 WHERE id=1 AND state='${from}'`);
};
const record=(file,phase)=>sql(file,`INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','${JSON.stringify({phase,instance:null,seq:1,wakeAt:null,successor:null,at:iso(T0)})}') ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json`);
const episodes=file=>sql(file,'SELECT * FROM catalog_enrichment_episode ORDER BY lower_gen');
const events=file=>sql(file,'SELECT id,occurred_at,details FROM event_record ORDER BY seq');
const DIGEST='a'.repeat(64);
const bulkBusyTicks=(file,{lower,hours,perHour,t0=T0,unitsOf=h=>h+1}={})=>{
 const rows=[];
 let gen=lower;
 for(let h=0;h<hours;h++){
  const body=JSON.stringify({units:unitsOf(h),steps:1,errors:0,failedStatements:0,bySource:SOURCE,stop:'idle'}).replace(/'/g,"''");
  for(let t=0;t<perHour;t++){
   const end=t0+h*HOUR+(t+1)*40000;
   rows.push(`('t-g${gen}','${iso(end-1000)}','${iso(end)}','finished','${body}',${gen})`);
   gen++;
  }
 }
 sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen) VALUES ${rows.join(',')}`);
 return gen-1;
};
const archiveHourWitness=(file,lower,hourKey,seq)=>{
 const id=E.episodeHourEventId(lower,hourKey);
 const at=E.hourStartOf(hourKey);
 const key=String(9999999999999-Date.parse(at)).padStart(13,'0')+'1'+id;
 sql(file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count,source_count) VALUES (${seq},'${id}','catalog_enrichment','archive',0,'${at}','${at}','${key}','${DIGEST}',0,'${DIGEST}','{}',0,0)`);
};
const NOW=iso(T0+5*HOUR);
const throughTicks=(file,env,rows)=>{rows.forEach(([gen,counts,stop,state])=>tick(file,gen,{counts,stop,state}));return env;};

// ---- owner-aware admission on the STAGED attempt_gen schema (the changed branch of acquireLease): a known no-op never acquires, an unknown reply fails closed ----
{
 const file=migratedEpisode();const env=run(file);
 sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',3,1,'${iso(T0)}','owner')`);
 const own={instance:'ce-00000001',generation:3};
 const first=await S.acquireLease(env,{leaseId:'lease-ce-00000001-0',now:iso(T0),owner:own});
 assert.deepEqual([first.acquired,first.attemptGen],[true,1],'absent record admits; the RETURNING row is the mutation evidence');
 const repeat=await S.acquireLease(env,{leaseId:'lease-ce-00000001-0',now:iso(T0),owner:own});
 assert.equal(repeat.acquired,false,'the exact same id and expiry at the same instant is a known no-op: never acquired by a readback match');
 assert.equal(sql(file,"SELECT attempt_gen AS g FROM projection_run WHERE projection='catalog_enrichment'")[0].g,1);
 // a changed owner or control with the matching row left in place
 sql(file,`UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='catalog_enrichment'`);
 sql(file,`INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"running","instance":"ce-00000009","seq":9,"at":"${iso(T0)}"}')`);
 const moved=await S.acquireLease(env,{leaseId:'lease-ce-00000001-1',now:iso(T0+1000),owner:own});
 assert.deepEqual(moved,{acquired:false,reason:'not_owner'});
 sql(file,`UPDATE projection_run SET summary_json='{"phase":"running","instance":"ce-00000001","seq":1,"at":"${iso(T0)}"}' WHERE projection='catalog_enrichment_run'`);
 const gen=await S.acquireLease(env,{leaseId:'lease-ce-00000001-1',now:iso(T0+1000),owner:{...own,generation:2}}); // the control is at 3: the generation the caller read is stale
 assert.deepEqual(gen,{acquired:false,reason:'generation_moved'});
 // an unknown reply (the RETURNING response is lost after the commit) fails closed
 const lost=new Proxy(env.DB,{get(t,prop){if(prop!=='prepare')return typeof t[prop]==='function'?t[prop].bind(t):t[prop];return text=>{const st=t.prepare(text);if(!/RETURNING attempt_gen/.test(text))return st;return {bind:(...a)=>{const b=st.bind(...a);return {...b,first:async()=>{await b.first();throw new Error('D1_ERROR: D1 DB is overloaded');}};}};};}});
 await assert.rejects(()=>S.acquireLease({DB:lost},{leaseId:'lease-ce-00000001-2',now:iso(T0+2000),owner:own}),/overloaded/);
 assert.equal(sql(file,"SELECT lease_id AS l FROM projection_run WHERE projection='catalog_enrichment'")[0].l,'lease-ce-00000001-2','the statement did commit; the caller took nothing and the lease expires');
}

// ---- acquire: the generation comes from the acquiring statement's own RETURNING row ----
{
 const file=migratedEpisode();const env=run(file);
 const a=await S.acquireLease(env,{leaseId:'lease-aaaaaaaa',now:iso(T0)});
 assert.deepEqual([a.acquired,a.attemptGen],[true,1],'first acquire = generation 1');
 const held=await S.acquireLease(env,{leaseId:'lease-bbbbbbbb',now:iso(T0+1000)});
 assert.deepEqual(held,{acquired:false},'a live lease of another id is not taken and the generation does not move');
 const again=await S.acquireLease(env,{leaseId:'lease-aaaaaaaa',now:iso(T0+2000)});
 assert.deepEqual([again.acquired,again.attemptGen],[true,null],'a repeat with the SAME live lease id takes nothing: acquired as before, but no generation is claimed');
 assert.equal(sql(file,"SELECT attempt_gen AS g FROM projection_run WHERE projection='catalog_enrichment'")[0].g,1,'and the generation did not move');
 await S.releaseLease(env,{leaseId:'lease-aaaaaaaa',now:iso(T0+3000)});
 const b=await S.acquireLease(env,{leaseId:'lease-cccccccc',now:iso(T0+4000)});
 assert.deepEqual([b.acquired,b.attemptGen],[true,2],'every real acquisition advances the generation by one');
}
// ---- a lost acquire reply: the lease is ours, the generation is missing, never guessed ----
{
 const file=migratedEpisode();const real=d1Standin(file);let armed=true;
 const lossy=new Proxy(real,{get(target,key){
  if(key==='prepare')return sqlText=>{const statement=target.prepare(sqlText);if(!/RETURNING attempt_gen/.test(sqlText))return statement;return {bind:(...params)=>{const bound=statement.bind(...params);return {...bound,first:async()=>{const row=await bound.first();if(armed){armed=false;throw new Error('reply lost');}return row;}};}};};
  const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 const out=await S.acquireLease({DB:lossy},{leaseId:'lease-aaaaaaaa',now:iso(T0)});
 assert.deepEqual([out.acquired,out.attemptGen],[true,null],'the committed lease is proven by the read-back; the generation is a missing observation');
 assert.equal(sql(file,"SELECT attempt_gen AS g FROM projection_run WHERE projection='catalog_enrichment'")[0].g,1);
}
// ---- schema without 0068: legacy statement, no generation, the episode functions are absent ----
{
 const file=migrated(67);const env=run(file);
 const a=await S.acquireLease(env,{leaseId:'lease-aaaaaaaa',now:iso(T0)});
 assert.deepEqual([a.acquired,a.attemptGen],[true,null],'no attempt_gen column: the legacy acquire, no generation, nothing guessed');
 assert.equal(await E.episodeSchema(d1Standin(file)),'absent');
 assert.equal(await E.admissionOpen(env),false,'the legacy period is not admission mode');
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'absent'});
 assert.deepEqual(await E.deliverEpisodes(env,{nowMs:T0+HOUR}),{taken:0,delivered:0,failed:0,skipped:'absent'});
}

// ---- reportTick: coverage fixed at the terminal write, pointers only from a persisted tick ----
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,2);
 await E.openAdmission(env,{now:NOW});               // lower_gen = 3
 sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('r-g3','${iso(T0)}','started','{}',3)`);
 assert.equal(await E.reportTick(env,{tickId:'r-g3',attemptGen:3,state:'finished',finishedAt:iso(T0+1000),counts:{failedStatements:1,errors:0},stop:'idle',budget:{}}),true);
 assert.deepEqual(sql(file,"SELECT covered,state FROM catalog_enrichment_tick WHERE tick_id='r-g3'")[0],{covered:1,state:'finished'},'a tick inside the open episode is covered at its terminal write');
 assert.equal(episodes(file)[0].first_warning_gen,3,'the first positive of a persisted tick');
 // a tick whose start insert failed: the update matches nothing and NO pointer is set
 await E.reportTick(env,{tickId:'missing-g4',attemptGen:4,state:'finished',finishedAt:iso(T0+2000),counts:{failedStatements:0,errors:5},stop:'idle',budget:{}});
 assert.equal(episodes(file)[0].first_error_gen,null,'no persisted tick: no pointer');
 // a positive error on a PARTIAL tick (stop error) is a stored positive too
 sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('r-g4','${iso(T0)}','started','{}',4)`);
 await E.reportTick(env,{tickId:'r-g4',attemptGen:4,state:'stopped',finishedAt:iso(T0+2000),counts:{failedStatements:0,errors:3},stop:'error',budget:{}});
 assert.equal(episodes(file)[0].first_error_gen,4,'errors on a partial tick still owe the error transition');
 // a tick below the episode is NOT covered (it owes its own per-tick Event)
 sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('r-g1','${iso(T0)}','started','{}',1)`);
 await E.reportTick(env,{tickId:'r-g1',attemptGen:1,state:'finished',finishedAt:iso(T0+3000),counts:{},stop:'idle',budget:{}});
 assert.equal(sql(file,"SELECT covered FROM catalog_enrichment_tick WHERE tick_id='r-g1'")[0].covered,null,'before the episode: not covered');
 assert.equal(await E.reportTick(env,{tickId:null,attemptGen:null,state:'finished',finishedAt:NOW,counts:{},stop:'idle',budget:{}}),false,'a generationless run in admission mode has no tick');
}

// ---- seal: frozen result in the producer's real counter shape, next open row, final delivered ----
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,3);
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'no_open'});
 assert.deepEqual(await E.openAdmission(env,{now:NOW}),{opened:true,lowerGen:4},'the first row starts at attempt_gen+1');
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'not_ready'},'no generation taken inside the interval yet');
 const units=[4,25,28,11,26,10];
 units.forEach((u,i)=>tick(file,4+i,{counts:{units:u,steps:2,failedStatements:i===1?2:0,errors:i===2?1:0,bySource:{tmdb:{requests:3,transport:1,failed:0,cooldownSkips:0},letterboxd:{requests:1,transport:0,failed:i===2?1:0,cooldownSkips:1}}}}));
 setRun(file,9,'lease-live-1');
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:false,reason:'lease_live'},'a live lease: no seal');
 setRun(file,9);
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:true,lowerGen:4,closedThrough:9});
 const rows=episodes(file);
 assert.deepEqual(rows.map(r=>[r.lower_gen,r.closed_through,r.close_reason]),[[4,9,'quiescence'],[10,null,null]]);
 assert.deepEqual([rows[0].units,rows[0].film_steps,rows[0].errors,rows[0].failed_statements],[104,12,1,2],'4+25+28+11+26+10 = 104');
 assert.deepEqual(JSON.parse(rows[0].by_source_json),{tmdb:{requests:18,transport:6,failed:0,cooldownSkips:0},letterboxd:{requests:6,transport:0,failed:1,cooldownSkips:6}},'the real per-source counters, summed field by field');
 assert.equal(rows[0].provenance_json,null,'provenance stays NULL until the one measured C1 freeze (AIR-769); a receipt count is not provenance');
 assert.deepEqual([rows[0].first_warning_gen,rows[0].first_error_gen],[5,6]);
 assert.throws(()=>sql(file,'UPDATE catalog_enrichment_episode SET units=99 WHERE lower_gen=4'),/sealed/);
 const stats=await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 assert.deepEqual([stats.taken,stats.delivered,stats.failed],[1,3,0]);
 assert.deepEqual(events(file).map(e=>e.id),['ceep-4-sql_warning-1','ceep-4-enrichment_error-1','ceep-4-final']);
 const [warning,error,final]=events(file).map(e=>JSON.parse(e.details));
 assert.deepEqual([warning.report,warning.transition,warning.observation],['transition','sql_warning',{failedStatements:2,generation:5}],'the real positive observation of the first tick, in the reader shape');
 assert.deepEqual([error.transition,error.observation],['enrichment_error',{errors:1,generation:6}]);
 assert.deepEqual(warning.counts,{units:25,filmSteps:2,errors:0,failedStatements:2},'a transition carries the first-positive tick, not the episode freeze');
 assert.deepEqual(error.counts,{units:28,filmSteps:2,errors:1,failedStatements:0});
 assert.deepEqual([final.report,final.counts],['final',{units:104,filmSteps:12,errors:1,failedStatements:2}]);
 assert.deepEqual(events(file).map(e=>e.occurred_at).slice(0,2),[iso(T0+5*60000),iso(T0+6*60000)],'a transition occurs when its own first tick ended');
 assert.deepEqual((await E.deliverEpisodes(env,{nowMs:T0+7*HOUR})).delivered,0);
 assert.equal(events(file).length,3);
}

// ---- transitions are delivered at the tick boundary, BEFORE any seal (a multi-step episode) ----
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,1);await E.openAdmission(env,{now:NOW});    // lower_gen 2
 sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('s-g2','${iso(T0)}','started','{}',2)`);
 await E.reportTick(env,{tickId:'s-g2',attemptGen:2,state:'stopped',finishedAt:iso(T0+60000),counts:{units:1,steps:1,errors:2,failedStatements:1,bySource:SOURCE},stop:'error',budget:{}});
 setRun(file,2,'lease-running');                         // the episode is still open and a run is live
 const stats=await E.deliverEpisodes(env,{nowMs:T0+HOUR});
 assert.equal(stats.delivered,2,'warning and error are delivered while the episode is still open');
 assert.deepEqual(events(file).map(e=>e.id),['ceep-2-sql_warning-1','ceep-2-enrichment_error-1']);
 assert.equal(episodes(file)[0].closed_through,null,'nothing sealed: a live run owns the interval');
}

// ---- a taken generation with no persisted observation is UNKNOWN, not empty ----
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});setRun(file,3);     // generations 1..3 taken, no tick stored at all
 assert.deepEqual(await E.sealEpisode(env,{now:NOW}),{sealed:true,lowerGen:1,closedThrough:3},'missing observations still close the episode');
 const row=episodes(file)[0];
 assert.deepEqual([row.units,row.film_steps,row.errors,row.failed_statements,row.by_source_json],[null,null,null,null,null],'every total is unknown, never zero');
 await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 const final=JSON.parse(events(file).find(e=>e.id==='ceep-1-final').details);
 assert.deepEqual(final.counts,{units:null,filmSteps:null,errors:null,failedStatements:null},'an unknown final is published');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1);tick(file,3,{counts:{errors:2}});setRun(file,3);   // generation 2 has no tick
 await E.sealEpisode(env,{now:NOW});
 const row=episodes(file)[0];
 assert.deepEqual([row.units,row.errors,row.by_source_json],[null,null,null],'one missing generation makes the totals unknown');
 assert.equal(row.first_error_gen,3,'a stored positive is still the first error');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{stop:'error',state:'stopped',counts:{units:5}});setRun(file,1);
 await E.sealEpisode(env,{now:NOW});
 assert.equal(episodes(file)[0].units,null,'a tick that stopped with `error` is not complete: unknown, not a partial sum');
}
// ---- a proven zero-work interval publishes nothing and keeps its history ----
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{counts:{units:0,steps:0}});tick(file,2,{counts:{units:0,steps:0}});setRun(file,2);
 assert.equal((await E.sealEpisode(env,{now:NOW})).sealed,true);
 const row=episodes(file)[0];
 assert.deepEqual([row.units,row.film_steps,row.errors,row.failed_statements],[0,0,0,0],'a complete interval with zero work');
 const stats=await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 assert.deepEqual([stats.taken,stats.delivered],[0,0],'no final is owed');
 assert.equal(events(file).length,0,'no Event is invented');
 assert.equal(episodes(file).length,2,'the closed row stays as history (and the successor is open)');
}
 // AIR-1108: steps without a written unit are not news: no hour Event, no final owed, never retried; the sealed row keeps the steps.
{
 const file=migratedEpisodeD1();const env=run(file);setRun(file,1);await E.openAdmission(env,{now:NOW});
 tick(file,2,{counts:{units:0,steps:3,errors:0,failedStatements:0},end:T0+2*60000});setRun(file,2);
 assert.equal((await E.closeHourlyEpisodeProgress(env,{nowMs:T0+3*HOUR})).taken,0,'a steps-only hour');
 assert.equal((await E.sealEpisode(env,{now:NOW})).sealed,true);
 const row=episodes(file)[0];assert.deepEqual([row.units,row.film_steps],[0,3]);
 for(const n of [6,7]){const stats=await E.deliverEpisodes(env,{nowMs:T0+n*HOUR});assert.deepEqual([stats.taken,stats.delivered],[0,0]);}
 assert.equal(events(file).length,0);
}

// ---- stop: an unused open row is removed at a confirmed stop; an observed one is sealed without a successor ----
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,2);await E.openAdmission(env,{now:NOW});     // lower_gen 3, no generation taken since
 control(file,'active');
 assert.deepEqual(await E.stopAdmission(env,{now:NOW}),{stopped:false,sealed:false},'an active control refuses to remove the row');
 assert.equal(episodes(file).length,1);
 control(file,'paused');
 assert.deepEqual(await E.stopAdmission(env,{now:NOW}),{stopped:true,sealed:false});
 assert.equal(episodes(file).length,0,'the truly unused open row is removed');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1);setRun(file,1);control(file,'active');
 assert.deepEqual(await E.stopAdmission(env,{now:NOW}),{stopped:false,reason:'moved'},'an active control: the seal refuses');
 control(file,'paused');
 assert.deepEqual(await E.stopAdmission(env,{now:NOW}),{stopped:true,sealed:true});
 assert.deepEqual(episodes(file).map(r=>[r.lower_gen,r.close_reason]),[[1,'stopped']],'no successor row');
 setRun(file,4);
 assert.deepEqual(await E.openAdmission(env,{now:NOW}),{opened:true,lowerGen:5},'restart opens at the current attempt_gen+1');
}
{
 const file=migratedEpisode();setRun(file,1);
 assert.deepEqual(await E.openAdmission(run(file),{now:NOW}),{opened:false,reason:'authority_not_d1'});
 assert.equal(episodes(file).length,0);
}

// ---- AIR-927: no tick owes a per-tick Event: covered, uncovered and legacy ticks alike publish nothing and are not counted as pending ----
{
 const file=migratedEpisodeD1();const env=run(file);
 sql(file,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json) VALUES ('legacy-null','2026-12-06T09:00:00.000Z','2026-12-06T09:00:01.000Z','finished','{}')");
 setRun(file,1);await E.openAdmission(env,{now:NOW});    // lower_gen 2
 for(let gen=2;gen<42;gen++){
  sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen,covered) VALUES ('c-g${gen}','2026-12-06T09:00:00.000Z','2026-12-06T09:00:02.000Z','finished','{}',${gen},1)`);
 }
 control(file,'active');
 assert.equal(S.deliverTicks,undefined);
 await W.reconcile(env,{clock:()=>iso(T0+9*HOUR)});
 assert.deepEqual(events(file).map(e=>e.id),[],'the uncovered legacy tick is not published per tick either');
 assert.equal(sql(file,"SELECT COUNT(*) AS n FROM catalog_enrichment_tick WHERE delivered_at IS NOT NULL")[0].n,0,'no delivered_at is simulated');
 assert.equal(sql(file,"SELECT COUNT(*) AS n FROM catalog_enrichment_tick")[0].n,41,'no tick row is deleted');
 assert.equal(sql(file,"SELECT COUNT(*) AS n FROM catalog_enrichment_tick WHERE covered=1")[0].n,40,'coverage is not rewritten');
 const facts=await S.readMonitorFacts(env,{now:iso(T0+10*HOUR)});
 assert.deepEqual([facts.delivery.pending,facts.delivery.retired],[null,true],'the Monitor reports a retired obligation');
}
// ---- publication: a lost reply is settled by the delivered marker; failure backs off per row ----
{
 const file=migratedEpisodeD1();const real=d1Standin(file);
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
 const file=migratedEpisodeD1();const real=d1Standin(file);
 await E.openAdmission({DB:real},{now:NOW});
 tick(file,1);tick(file,2,{counts:{units:1}});setRun(file,2);
 await E.sealEpisode({DB:real},{now:NOW});
 const broken=new Proxy(real,{get(target,key){if(key==='batch')return async()=>{throw new Error('d1 down');};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 const stats=await E.deliverEpisodes({DB:broken},{nowMs:T0+6*HOUR});
 assert.deepEqual([stats.delivered,stats.failed],[0,1]);
 assert.deepEqual([episodes(file)[0].attempts,episodes(file)[0].next_attempt_at],[1,T0+6*HOUR+HOUR],'per-row backoff');
 assert.deepEqual(await E.deliverEpisodes({DB:real},{nowMs:T0+6*HOUR+1000}),{taken:0,delivered:0,failed:0},'not due yet');
 assert.equal((await E.deliverEpisodes({DB:real},{nowMs:T0+8*HOUR})).delivered,1,'due again: delivered');
 assert.equal(events(file).length,1);
}
// an unreadable first tick is never replaced by the current time
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 sql(file,`UPDATE catalog_enrichment_episode SET first_error_gen=1 WHERE lower_gen=1`);
 // no tick of generation 1 exists
 const stats=await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 assert.deepEqual([stats.delivered,stats.failed],[0,1]);
 assert.equal(events(file).length,0,'nothing is published from a missing observation');
}

// ---- reconcile: seal only at a CONFIRMED stopped control or a retired (idle) instance; never while parked or live ----
{
 const file=migratedEpisodeD1();const env=run(file);
 control(file,'paused');
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{counts:{failedStatements:1}});setRun(file,1);
 const result=await W.reconcile(env,{clock:()=>iso(T0+6*HOUR)});
 assert.deepEqual(result,{reconciled:false,reason:'not_active'});
 assert.deepEqual(episodes(file).map(r=>[r.lower_gen,r.closed_through]),[[1,1],[2,null]],'sealed with a successor at the confirmed paused control');
 assert.deepEqual(events(file).map(e=>e.id).filter(id=>id.startsWith('ceep-')),['ceep-1-hour-20261206t10','ceep-1-sql_warning-1','ceep-1-final']);
 tick(file,2);setRun(file,2,'lease-live-2');
 await W.reconcile(env,{clock:()=>iso(T0+7*HOUR)});
 assert.equal(episodes(file)[1].closed_through,null,'a live lease: nothing sealed even at a paused control');
}
{
 // an ACTIVE control with nothing runnable: a PARKED instance (waiting on a retry) never seals; a retired one does
 const file=migratedEpisodeD1();const env=run(file);
 control(file,'active');
 await E.openAdmission(env,{now:NOW});
 tick(file,1);setRun(file,1);
 record(file,'parked');
 await W.reconcile(env,{clock:()=>iso(T0+6*HOUR)});
 assert.equal(episodes(file)[0].closed_through,null,'parked for a retry: the episode is not over');
 record(file,'running');
 await W.reconcile(env,{clock:()=>iso(T0+6*HOUR)});
 assert.equal(episodes(file)[0].closed_through,null,'a running instance: not over');
 record(file,'retired');
 await W.reconcile(env,{clock:()=>iso(T0+6*HOUR)});
 assert.equal(episodes(file)[0].closed_through,1,'a retired (idle) instance: sealed');
}

// ---- the episode capability probe; the report refuses on an invalid capability and never leaves a covered-generation tick terminal with covered NULL ----
{
 const file=migratedEpisodeD1();const real=d1Standin(file);let failProbe=false;
 const env={DB:{prepare:text=>{if(failProbe&&/pragma_table_info/.test(String(text)))throw new Error('probe down');return real.prepare(text);},batch:real.batch.bind(real)}};
 await E.openAdmission({DB:real},{now:NOW});
 sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,attempt_gen) VALUES ('p-g1','${iso(T0)}','started','{}',1)`);
 failProbe=true;
 assert.equal(await E.reportTick(env,{tickId:'p-g1',attemptGen:1,state:'finished',finishedAt:iso(T0+1000),counts:{units:1,steps:1,errors:0,failedStatements:0,bySource:SOURCE},stop:'idle',budget:{}}),false,'an invalid capability refuses the terminal report');
 failProbe=false;
 assert.deepEqual(sql(file,"SELECT state,finished_at,covered FROM catalog_enrichment_tick WHERE tick_id='p-g1'"),[{state:'started',finished_at:null,covered:null}],'an honest partial observation: no terminal write');
 await W.reconcile({DB:real},{clock:()=>iso(T0+HOUR)});
 assert.equal(events(file).length,0);
}
// ---- hourly progress (ADR 0268): completed hours with work, silence on empty, residual on the final ----
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,3);
 await E.openAdmission(env,{now:NOW});
 tick(file,4,{counts:{units:3,steps:1,errors:0,failedStatements:0},end:T0+2*60000});
 tick(file,5,{counts:{units:0,steps:0,errors:0,failedStatements:0},end:T0+HOUR+60000});
 setRun(file,5);
 const stats=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+2*HOUR});
 assert.deepEqual([stats.taken,stats.delivered,stats.failed],[1,1,0],'the idle hour is silent; only the hour with units publishes');
 assert.deepEqual(events(file).map(e=>e.id),['ceep-4-hour-20261206t10']);
 const body=JSON.parse(events(file)[0].details);
 assert.equal(body.report,'progress');
 assert.equal(body.hour,'20261206t10');
 assert.deepEqual(body.counts,{units:3,filmSteps:1,errors:0,failedStatements:0});
 assert.equal(events(file)[0].occurred_at,'2026-12-06T10:00:00.000Z');
 tick(file,6,{counts:{units:4,steps:1,errors:0,failedStatements:0},end:T0+HOUR+5*60000});
 setRun(file,6);
 const second=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+2*HOUR});
 assert.deepEqual([second.taken,second.delivered],[1,1],'hour 10 is already published and does not consume the cap; hour 11 is new');
 assert.deepEqual(events(file).map(e=>e.id),['ceep-4-hour-20261206t10','ceep-4-hour-20261206t11']);
 assert.deepEqual(JSON.parse(events(file)[1].details).counts,{units:4,filmSteps:1,errors:0,failedStatements:0});
 const replay=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+2*HOUR});
 assert.deepEqual([replay.taken,replay.delivered],[0,0],'a replay of only published hours takes nothing');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,1);
 await E.openAdmission(env,{now:NOW});
 for(let h=0;h<9;h++) tick(file,10+h,{counts:{units:h+1,steps:1,errors:0,failedStatements:0},end:T0+h*HOUR+2*60000});
 setRun(file,18);
 const first=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+8*HOUR});
 assert.deepEqual([first.taken,first.delivered,first.failed],[8,8,0],'the first eight completed hours mint; the ninth is still residual');
 assert.equal(events(file).length,8);
 const ninth=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+9*HOUR});
 assert.deepEqual([ninth.taken,ninth.delivered,ninth.failed],[1,1,0],'the 9th completed busy hour is owed; already-published hours do not consume EPISODE_DELIVERY_MAX');
 assert.equal(events(file).at(-1).id,'ceep-2-hour-20261206t18');
 assert.equal(JSON.parse(events(file).at(-1).details).counts.units,9);
}
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,1);
 await E.openAdmission(env,{now:NOW});
 for(let h=0;h<9;h++) tick(file,10+h,{counts:{units:1,steps:1,errors:0,failedStatements:0},end:T0+h*HOUR+2*60000});
 setRun(file,18);
 const burst=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+9*HOUR});
 assert.deepEqual([burst.taken,burst.delivered,burst.failed],[8,8,0],'catch-up of nine completed hours still bounds unpublished owed hours at EPISODE_DELIVERY_MAX');
 assert.equal(events(file).length,8);
 const rest=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+9*HOUR});
 assert.deepEqual([rest.taken,rest.delivered],[1,1],'the remaining owed hour publishes on the next invocation');
 assert.equal(events(file).length,9);
}
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:iso(T0)});
 tick(file,1,{counts:{units:5,steps:1,errors:0,failedStatements:0},end:T0+40*60000});
 setRun(file,1);
 const same=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+50*60000});
 assert.equal(same.taken,0,'the current incomplete hour is residual');
 await E.sealEpisode(env,{now:iso(T0+50*60000)});
 const after=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+50*60000});
 assert.equal(after.taken,0,'the close hour stays on the final');
 await E.deliverEpisodes(env,{nowMs:T0+50*60000});
 assert.deepEqual(events(file).map(e=>e.id),['ceep-1-final'],'a short episode keeps the full final and no hourly');
 assert.equal(JSON.parse(events(file)[0].details).report,'final');
 assert.equal(JSON.parse(events(file)[0].details).counts.units,5);
}
{
 assert.equal(E.hourKeyOf('2026-12-06T10:32:00.000Z'),'20261206t10');
 assert.equal(E.hourStartOf('20261206t10'),'2026-12-06T10:00:00.000Z');
 assert.equal(E.episodeHourEventId(4,'20261206t10'),'ceep-4-hour-20261206t10');
 assert.equal(E.ticksHaveProgress([{counts_json:JSON.stringify({units:0,steps:0,errors:0,failedStatements:0})}]),false);
 assert.equal(E.ticksHaveProgress([{counts_json:JSON.stringify({units:1})}]),true);
}
// A completed hour whose only useful tick stopped with `error` still publishes that tick's stored counters (not all-unknown).
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,1);await E.openAdmission(env,{now:NOW});
 tick(file,2,{counts:{units:3,steps:1,errors:1,failedStatements:0},stop:'error',state:'stopped',end:T0+2*60000});
 setRun(file,2);
 const stats=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+HOUR});
 assert.deepEqual([stats.taken,stats.delivered],[1,1]);
 assert.deepEqual(JSON.parse(events(file)[0].details).counts,{units:3,filmSteps:1,errors:1,failedStatements:0},'stop=error is not a missing hour total');
}
// GET presentation fills already-stored null transition/progress counts from the named ticks; it writes nothing.
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,1);await E.openAdmission(env,{now:NOW});
 tick(file,2,{counts:{units:7,steps:3,errors:1,failedStatements:4},stop:'error',state:'stopped',end:T0+2*60000});
 const warning={type:'catalog_enrichment',report:'transition',transition:'sql_warning',counts:{units:null,filmSteps:null,errors:null,failedStatements:null},observation:{failedStatements:4,generation:2},episode:{lowerGen:2}};
 const error={type:'catalog_enrichment',report:'transition',transition:'enrichment_error',counts:{units:null,filmSteps:null,errors:null,failedStatements:null},observation:{errors:1,generation:2},episode:{lowerGen:2}};
 const progress={type:'catalog_enrichment',report:'progress',hour:'20261206t10',from:'2026-12-06T10:00:00.000Z',until:'2026-12-06T11:00:00.000Z',episode:{lowerGen:2},counts:{units:null,filmSteps:null,errors:null,failedStatements:null}};
 const untouched={type:'catalog_enrichment',report:'final',counts:{units:10,filmSteps:2,errors:0,failedStatements:0}};
 await E.presentEpisodeEventCounts(env,[warning,error,progress,untouched]);
 assert.deepEqual(warning.counts,{units:7,filmSteps:3,errors:1,failedStatements:4});
 assert.deepEqual(error.counts,{units:7,filmSteps:3,errors:1,failedStatements:4});
 assert.deepEqual(progress.counts,{units:7,filmSteps:3,errors:1,failedStatements:4});
 assert.deepEqual(untouched.counts,{units:10,filmSteps:2,errors:0,failedStatements:0},'known counts are not rewritten');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0,'presentation writes no Event');
}
// ---- AIR-804 keep: owed work is the episode delivered marks, not absence of event_record (ADR 0240 decision 2) ----
{
 const src=fs.readFileSync('src/catalog-enrichment-episode-d1.js','utf8');
 const owed=src.split('const OWED_WHERE=')[1].split('export const OWED_EPISODES_QUERY')[0];
 const deliver=src.split('export async function deliverEpisodes')[1].split('// ---- hourly progress (ADR 0268)')[0];
 assert.ok(!/FROM\s+event_record/i.test(owed),'OWED_WHERE never anti-joins event_record');
 assert.ok(!/FROM\s+event_record/i.test(deliver),'deliverEpisodes never anti-joins event_record');
 assert.ok(owed.includes('warning_delivered_at IS NULL')&&owed.includes('error_delivered_at IS NULL')&&owed.includes('final_delivered_at IS NULL'),'owed is the NULL delivered marks');
 assert.ok(deliver.includes('attempts=attempts+1,next_attempt_at=?'),'a failed row still backs off on attempts and next_attempt_at');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{counts:{errors:1,units:2,steps:1,failedStatements:0}});setRun(file,1);
 await E.sealEpisode(env,{now:NOW});
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0);
 const pending=await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 assert.ok(pending.taken>=1&&pending.delivered>=1,'a NULL delivered mark without an Event is owed');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{counts:{errors:1,units:2,steps:1,failedStatements:0}});setRun(file,1);
 await E.sealEpisode(env,{now:NOW});
 sql(file,`UPDATE catalog_enrichment_episode SET error_delivered_at='${NOW}',final_delivered_at='${NOW}' WHERE lower_gen=1`);
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0,'no Event exists');
 const stats=await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 assert.deepEqual(stats,{taken:0,delivered:0,failed:0},'a delivered mark without an Event is not owed');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0);
}
{
 const file=migratedEpisodeD1();const env=run(file);
 await E.openAdmission(env,{now:NOW});
 tick(file,1,{counts:{units:0,steps:0,errors:0,failedStatements:0}});setRun(file,1);
 await E.sealEpisode(env,{now:NOW});
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0);
 const stats=await E.deliverEpisodes(env,{nowMs:T0+6*HOUR});
 assert.deepEqual(stats,{taken:0,delivered:0,failed:0},'a proven zero-work interval owes no final even with no Event');
}
// ---- AIR-946: a pass that left nothing owed is not repeated within the UTC hour ----
{
 const file=migratedEpisodeD1();const env=run(file);
 let aggregates=0;const prepare=env.DB.prepare.bind(env.DB);
 env.DB.prepare=text=>{if(text.includes('AS hour_key'))aggregates++;return prepare(text);};
 setRun(file,1);
 await E.openAdmission(env,{now:iso(T0)});
 tick(file,2,{counts:{units:1,steps:1,errors:0,failedStatements:0},end:T0+2*60000});
 setRun(file,2);
 const at=async ms=>{aggregates=0;const stats=await E.closeHourlyEpisodeProgress(env,{nowMs:ms});return [aggregates,stats.delivered];};
 assert.deepEqual(await at(T0+HOUR+60000),[1,1],'inside the settle window nothing is remembered');
 assert.deepEqual(await at(T0+HOUR+E.HOURLY_SETTLE_MS),[1,0]);
 assert.deepEqual(await at(T0+HOUR+30*60000),[0,0],'the same hour is not aggregated again');
 // the Workflow path wraps the binding anew on every invocation: the memo is keyed on the binding behind the wrapper
 const wrapped=async()=>{aggregates=0;await E.closeHourlyEpisodeProgress(countingEnv(env).env,{nowMs:T0+HOUR+31*60000});return aggregates;};
 assert.deepEqual([await wrapped(),await wrapped()],[0,0],'a fresh wrapper does not aggregate again');
 tick(file,3,{counts:{units:2,steps:1,errors:0,failedStatements:0},end:T0+HOUR+40*60000});
 setRun(file,3);
 assert.deepEqual(await at(T0+2*HOUR+5*60000),[1,1],'the next hour reads and publishes the completed one');
 await E.sealEpisode(env,{now:iso(T0+2*HOUR+10*60000)});
 assert.ok((await at(T0+2*HOUR+15*60000))[0]>=1,'a seal changes the episode rows: read again');
 assert.deepEqual(events(file).map(e=>e.id).filter(id=>id.includes('hour')),['ceep-2-hour-20261206t10','ceep-2-hour-20261206t11']);
}
// ---- AIR-946: the per-step pass in an isolate with no memo reads the newest completed hour from the Events and aggregates nothing ----
{
 const file=migratedEpisodeD1();
 let aggregates=0;
 const fresh=()=>{const env=run(file);const prepare=env.DB.prepare.bind(env.DB);env.DB.prepare=text=>{if(text.includes('AS hour_key'))aggregates++;return prepare(text);};return env;};
 const at=async(ms,frequent=true,env=fresh())=>{aggregates=0;const stats=await E.closeHourlyEpisodeProgress(env,{nowMs:ms,frequent});return [aggregates,stats.delivered,stats.failed];};
 const ids=()=>events(file).map(e=>e.id).filter(id=>id.includes('hour'));
 const units={units:1,steps:1,errors:0,failedStatements:0};
 setRun(file,1);
 await E.openAdmission(fresh(),{now:iso(T0)});
 tick(file,2,{counts:units,end:T0+2*60000});
 tick(file,3,{counts:units,end:T0+HOUR+2*60000});
 setRun(file,3);
 sql(file,"CREATE TRIGGER fail_hour BEFORE INSERT ON event_record WHEN NEW.id='ceep-2-hour-20261206t10' BEGIN SELECT RAISE(ABORT,'refused'); END");
 assert.deepEqual(await at(T0+2*HOUR+5*60000),[1,1,1],'a new completed hour is aggregated and published by the step pass');
 sql(file,'DROP TRIGGER fail_hour');
 const same=fresh();
 assert.deepEqual(await at(T0+2*HOUR+6*60000,true,same),[0,0,0],'the newest completed hour has its Event: no tick aggregate');
 // the full pass (reconcile, seal) is not stopped by that Event, nor by a memo left by the shortcut
 assert.deepEqual(await at(T0+2*HOUR+7*60000,false,same),[1,1,0]);
 assert.deepEqual(ids().sort(),['ceep-2-hour-20261206t10','ceep-2-hour-20261206t11']);
 // a silent newest hour has no Event: the step pass aggregates, and nothing is published
 assert.deepEqual(await at(T0+3*HOUR+5*60000),[1,0,0]);
}
// ---- AIR-805 bounded reads: long episode, already-delivered hours, last-hour gap still publishes; IN chunks; payload bound ----
{
 const src=fs.readFileSync('src/catalog-enrichment-episode-d1.js','utf8');
 const ticksQuery=src.split('const HOUR_TICKS_QUERY=')[1].split(';')[0];
 const hourly=src.split('// ---- hourly progress (ADR 0268)')[1];
 assert.ok(!/\bLIMIT\b/.test(ticksQuery),'HOUR_TICKS_QUERY has no LIMIT that would drop old unpublished hours');
 assert.ok(!/finished_at\s*>=/.test(ticksQuery),'HOUR_TICKS_QUERY has no finished_at window that would drop old unpublished hours');
 assert.ok(/GROUP BY/.test(ticksQuery),'HOUR_TICKS_QUERY is the cheap distinct-hour aggregate');
 assert.ok(!/NOT EXISTS\s*\(\s*SELECT[\s\S]*FROM\s+event_record/i.test(hourly),'hourly owed work is not an event_record anti-join');
 assert.ok(/id IN \(/.test(hourly),'existence is bind-limited id IN of derived hour ids');
 assert.equal(E.EPISODE_HOUR_ID_CHUNK,90);
 assert.ok(E.EPISODE_HOUR_ID_CHUNK<100,'chunk stays under the D1 bind budget');
}
{
 const file=migratedEpisodeD1();
 setRun(file,1);
 await E.openAdmission(run(file),{now:iso(T0)});
 const lower=2,completed=48,residual=1,perHour=79;
 const last=bulkBusyTicks(file,{lower,hours:completed+residual,perHour});
 setRun(file,last);
 for(let h=0;h<completed-1;h++) archiveHourWitness(file,lower,E.hourKeyOf(iso(T0+h*HOUR)),1000+h);
 const queries=[];
 const rowStats={read:0,written:0};
 const env={DB:d1Standin(file,{onQuery:text=>queries.push(text),rowStats,maxBinds:100})};
 const stats=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+completed*HOUR});
 assert.deepEqual([stats.taken,stats.delivered,stats.failed],[1,1,0],'the last-hour gap is reachable; already-published hours do not consume the cap');
 assert.equal(events(file).filter(e=>e.id.startsWith('ceep-2-hour-')).at(-1).id,'ceep-2-hour-20261208t09');
 const live=events(file).find(e=>e.id==='ceep-2-hour-20261208t09');
 assert.equal(JSON.parse(live.details).hour,'20261208t09');
 assert.equal(JSON.parse(live.details).counts.units,79*48,'body is the last unpublished hour, not a truncated recent window');
 const ins=queries.filter(text=>/FROM event_record WHERE id IN \(/.test(text));
 assert.equal(ins.length,1,'48 candidate hours are one bind-limited IN, not 48 sequential seeks');
 assert.equal((ins[0].match(/ceep-2-hour-/g)||[]).length,completed);
 const point=queries.filter(text=>/FROM event_record WHERE id=/.test(text)&&!/IN \(/.test(text));
 assert.equal(point.length,0,'the existence walk is not SELECT id=?');
 const agg=queries.filter(text=>/AS hour_key/.test(text));
 assert.equal(agg.length,1);
 assert.ok(!/\bLIMIT\b/.test(agg[0]));
 const body=queries.filter(text=>/FROM catalog_enrichment_tick/.test(text)&&/finished_at>=/.test(text)&&!/'person:'/.test(text));
 assert.equal(body.length,1,'full tick rows are fetched once, only for hours this invocation will mint');
 assert.equal((body[0].match(/finished_at>=/g)||[]).length,1);
 const tickRows=sql(file,"SELECT COUNT(*) AS n FROM catalog_enrichment_tick WHERE attempt_gen>=2")[0].n;
 assert.equal(tickRows,(completed+residual)*perHour);
 assert.ok(rowStats.read<tickRows,'the helper does not return every tick row of the open episode');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,1);await E.openAdmission(env,{now:iso(T0)});
 const lower=2;
 bulkBusyTicks(file,{lower,hours:10,perHour:2});
 setRun(file,2+10*2-1);
 for(let h=1;h<10;h++) archiveHourWitness(file,lower,E.hourKeyOf(iso(T0+h*HOUR)),2000+h);
 const start=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+10*HOUR});
 assert.deepEqual([start.taken,start.delivered],[1,1],'a gap at the start of the candidate list still publishes');
 assert.ok(events(file).some(e=>e.id==='ceep-2-hour-20261206t10'));
 assert.equal(JSON.parse(events(file).find(e=>e.id==='ceep-2-hour-20261206t10').details).hour,'20261206t10');
}
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,1);await E.openAdmission(env,{now:iso(T0)});
 const lower=2;
 bulkBusyTicks(file,{lower,hours:10,perHour:2});
 setRun(file,2+10*2-1);
 for(let h=0;h<10;h++){if(h===5)continue;archiveHourWitness(file,lower,E.hourKeyOf(iso(T0+h*HOUR)),3000+h);}
 const mid=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+10*HOUR});
 assert.deepEqual([mid.taken,mid.delivered],[1,1],'a gap in the middle of already-delivered hours still publishes');
 assert.ok(events(file).some(e=>e.id==='ceep-2-hour-20261206t15'));
 assert.equal(JSON.parse(events(file).find(e=>e.id==='ceep-2-hour-20261206t15').details).hour,'20261206t15');
}
{
 const file=migratedEpisodeD1();
 setRun(file,1);await E.openAdmission(run(file),{now:iso(T0)});
 const hours=E.EPISODE_HOUR_ID_CHUNK+1;
 bulkBusyTicks(file,{lower:2,hours,perHour:1});
 setRun(file,2+hours-1);
 const queries=[];
 const env={DB:d1Standin(file,{onQuery:text=>queries.push(text),maxBinds:100})};
 const burst=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+hours*HOUR});
 assert.deepEqual([burst.taken,burst.delivered,burst.failed],[8,8,0],'publication cap is still EPISODE_DELIVERY_MAX unpublished hours');
 assert.equal(events(file).filter(e=>e.id.startsWith('ceep-2-hour-')).length,8);
 assert.equal(events(file)[0].id,'ceep-2-hour-20261206t10');
 assert.equal(events(file).at(-1).id,'ceep-2-hour-20261206t17');
 const ins=queries.filter(text=>/FROM event_record WHERE id IN \(/.test(text));
 assert.equal(ins.length,Math.ceil(hours/E.EPISODE_HOUR_ID_CHUNK),'existence checks chunk at EPISODE_HOUR_ID_CHUNK');
 const rest=await E.closeHourlyEpisodeProgress(run(file),{nowMs:T0+hours*HOUR});
 assert.deepEqual([rest.taken,rest.delivered],[8,8],'the next invocation mints the next eight unpublished hours; old hours were not truncated');
 assert.equal(events(file).filter(e=>e.id.startsWith('ceep-2-hour-')).length,16);
}
// ---- AIR-981 U4 / ADR 0268 addendum: the Person section of the hourly body ----
{
 const film={units:0,steps:0,errors:0,failedStatements:0};
 const P=(over={})=>({personAttempted:3,personCommitted:2,personNamesWritten:1,personPortraitsWritten:1,personFailed:0,personDeferred:0,personProgressAt:iso(T0+60000),...over});
 // Film-only hour with no Person keys: body byte-identical to the pre-addendum shape (no `person` key at all).
 {
  const file=migratedEpisodeD1();const env=run(file);setRun(file,1);await E.openAdmission(env,{now:NOW});
  tick(file,2,{counts:{units:3,steps:1,errors:0,failedStatements:0},end:T0+2*60000});setRun(file,2);
  await E.closeHourlyEpisodeProgress(env,{nowMs:T0+2*HOUR});
  const body=JSON.parse(events(file)[0].details);
  assert.equal('person' in body,false);
  assert.deepEqual(Object.keys(body),['report','episode','hour','from','until','counts','bySource','stuck']);
 }
 // Person-only hour publishes with a Person section; mixed hour carries both in ONE body; replay mints nothing.
 {
  const file=migratedEpisodeD1();const env=run(file);setRun(file,1);await E.openAdmission(env,{now:NOW});
  tick(file,2,{counts:{...film,...P()},end:T0+2*60000});
  tick(file,3,{counts:{units:4,steps:2,errors:0,failedStatements:0,...P({personAttempted:1,personCommitted:1,personNamesWritten:1,personPortraitsWritten:0,personFailed:1})},end:T0+HOUR+2*60000});
  setRun(file,3);
  const stats=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+3*HOUR});
  assert.deepEqual([stats.taken,stats.delivered,stats.failed],[2,2,0]);
  const [a,b]=events(file).map(e=>JSON.parse(e.details));
  assert.deepEqual(a.person,{attempted:3,committed:2,namesWritten:1,portraitsWritten:1,failed:0,deferred:0});
  assert.deepEqual(a.counts,{units:0,filmSteps:0,errors:0,failedStatements:0});
  assert.deepEqual(b.person,{attempted:1,committed:1,namesWritten:1,portraitsWritten:0,failed:1,deferred:0});
  assert.equal(b.counts.units,4);
  assert.equal(events(file).length,2,'one body per hour');
  const before=events(file).map(e=>e.details);
  const replay=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+3*HOUR});
  assert.deepEqual([replay.taken,replay.delivered],[0,0]);
  assert.deepEqual(events(file).map(e=>e.details),before,'a replay never rewrites a body');
 }
 // Silence: Person keys present but zero commits (attempted only) and an all-zero Film hour publish nothing; lane-skipped tick (no keys) adds no Person line.
 {
  const file=migratedEpisodeD1();const env=run(file);setRun(file,1);await E.openAdmission(env,{now:NOW});
  tick(file,2,{counts:{...film,...P({personCommitted:0,personNamesWritten:0,personPortraitsWritten:0})},end:T0+2*60000});
  tick(file,3,{counts:{units:1,steps:1,errors:0,failedStatements:0},end:T0+HOUR+2*60000});
  tick(file,4,{counts:{...film},end:T0+2*HOUR+2*60000});
  setRun(file,4);
  await E.closeHourlyEpisodeProgress(env,{nowMs:T0+4*HOUR});
  assert.deepEqual(events(file).map(e=>e.id),['ceep-2-hour-20261206t11'],'attempt-only and idle hours are silent');
  assert.equal('person' in JSON.parse(events(file)[0].details),false,'a tick without Person keys is never a zero Person line');
 }
 // A malformed counter drops the whole section; a hour mixing a keyed and an unkeyed tick sums only the keyed one.
 {
  const file=migratedEpisodeD1();const env=run(file);setRun(file,1);await E.openAdmission(env,{now:NOW});
  tick(file,2,{counts:{units:1,steps:1,errors:0,failedStatements:0,...P({personFailed:'x'})},end:T0+2*60000});
  tick(file,3,{counts:{units:1,steps:1,errors:0,failedStatements:0,...P()},end:T0+HOUR+2*60000});
  tick(file,4,{counts:{units:1,steps:1,errors:0,failedStatements:0},end:T0+HOUR+3*60000});
  setRun(file,4);
  await E.closeHourlyEpisodeProgress(env,{nowMs:T0+3*HOUR});
  const [a,b]=events(file).map(e=>JSON.parse(e.details));
  assert.equal('person' in a,false);
  assert.equal(b.person.committed,2);
 }
 // Malformed / partial Person keys are not useful work: SQL and JS agree, no Film-zero hour is published.
 {
  const file=migratedEpisodeD1();const env=run(file);setRun(file,1);await E.openAdmission(env,{now:NOW});
  tick(file,2,{counts:{...film,...P({personCommitted:'x'})},end:T0+2*60000});
  const partial={...film,personCommitted:2,personNamesWritten:2};
  tick(file,3,{counts:partial,end:T0+HOUR+2*60000});
  setRun(file,3);
  const stats=await E.closeHourlyEpisodeProgress(env,{nowMs:T0+3*HOUR});
  assert.equal(stats.taken,0);
  assert.equal(events(file).length,0);
  assert.equal(E.ticksHaveProgress([{counts_json:JSON.stringify(partial)}]),false);
  assert.equal(E.ticksHaveProgress([{counts_json:JSON.stringify({...film,...P({personCommitted:'x'})})}]),false);
 }
 assert.equal(E.personSection(null),null);
 assert.equal(E.ticksHaveProgress([{counts_json:JSON.stringify({personCommitted:0,personAttempted:2})}]),false);
 assert.equal(E.ticksHaveProgress([{counts_json:JSON.stringify({personCommitted:1})}]),false,'partial keys are not proven work');
 assert.equal(E.ticksHaveProgress([{counts_json:JSON.stringify({personAttempted:1,personCommitted:1,personNamesWritten:1,personPortraitsWritten:0,personFailed:0,personDeferred:0})}]),true);
}
// ---- items not written after several retries: counted from the state rows, by the last attempt inside the period ----
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,3);
 await E.openAdmission(env,{now:NOW});
 tick(file,4,{counts:{units:3,steps:1,errors:0,failedStatements:0},end:T0+2*60000});
 setRun(file,4);
 const state=(film,part,{status='due',failures=0,streak=0,at=T0+3*60000,retry=at+HOUR,reason=null}={})=>sql(file,`INSERT OR IGNORE INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${film}',2,NULL,'O','${iso(T0)}');INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,failures,transport_streak,retry_at,due_since,updated_at) VALUES ('${film}','${part}','tmdb',0,'${status}',${reason?`'${reason}'`:'NULL'},${failures},${streak},'${iso(retry)}','${iso(T0)}','${iso(at)}')`);
 state('film:tmdb:1','core',{failures:3});
 state('film:tmdb:1','credits',{streak:4}); // the same Film counts once
 state('film:tmdb:2','core',{status:'deferred_repair',failures:7,retry:T0+24*HOUR});
 state('film:tmdb:3','core',{streak:2,failures:2}); // two of each is not three in a row
 state('film:tmdb:4','core',{failures:5,at:T0-HOUR}); // last attempted before the hour
 state('film:tmdb:5','core',{status:'complete',failures:5}); // written
 state('film:tmdb:6','core',{failures:5,reason:'owner_blocked'}); // waits for the owner, not a retry
 const window={from:iso(T0),until:iso(T0+HOUR)};
 assert.equal(await E.countStuck(d1Standin(file),window),2);
 for(const text of [E.STUCK_FILMS_SQL,E.STUCK_PERSONS_SQL]){
  const plan=(await env.DB.prepare('EXPLAIN QUERY PLAN '+text.replace(/\?/g,"'x'")).all()).results.map(row=>row.detail).join('\n');
  assert.doesNotMatch(plan,/SCAN s(?! USING)/,plan);
  assert.match(plan,/SEARCH s USING INDEX \w+_runnable \(cohort=\? AND <expr>>\? AND <expr><\?\)/,plan);
 }
 await E.closeHourlyEpisodeProgress(env,{nowMs:T0+HOUR});
 assert.equal(JSON.parse(events(file)[0].details).stuck,2);
 // the final names the same facts over its own interval, and the Person records committed in it
 tick(file,5,{counts:{units:0,steps:1,errors:1,failedStatements:0,personCommitted:2},end:T0+HOUR+60000});
 setRun(file,5);
 assert.equal((await E.sealEpisode(env,{now:iso(T0+2*HOUR)})).sealed,true);
 await E.deliverEpisodes(env,{nowMs:T0+2*HOUR});
 const final=events(file).map(e=>JSON.parse(e.details)).find(body=>body.report==='final');
 assert.deepEqual([final.stuck,final.person],[2,{committed:2}]);
}
// ---- which items are stuck: a bounded named list from the same rows (owner request 25 Dec 2026) ----
{
 const file=migratedEpisodeD1();const env=run(file);
 setRun(file,3);
 await E.openAdmission(env,{now:NOW});
 tick(file,4,{counts:{units:3,steps:1,errors:0,failedStatements:0},end:T0+2*60000});
 setRun(file,4);
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;");
 const at=T0+3*60000;
 const film=(id,original,ru)=>sql(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'${original}','${iso(T0)}')`+(ru?`;INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('${id}','localization','provisional','wikidata','v1','{"sources":["x"]}','${ru}',NULL,'${iso(T0)}')`:''));
 const part=(id,name,failures,streak=0)=>sql(file,`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failures,transport_streak,retry_at,due_since,updated_at) VALUES ('${id}','${name}','tmdb',0,'due',${failures},${streak},'${iso(at+HOUR)}','${iso(T0)}','${iso(at)}')`);
 film('film:tmdb:1','Heat','Схватка');part('film:tmdb:1','localization',3);part('film:tmdb:1','credits',1,5);
 film('film:tmdb:2','Nameless',null);part('film:tmdb:2','core',4);
 sql(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/al','actor/al',1,'${iso(T0)}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:actor/al','person:actor/al','letterboxd','${iso(T0)}','${iso(T0)}');INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('person:actor/al','person:actor/al','name','Al Pacino','test','original','${iso(T0)}');INSERT INTO person_enrichment_state (person_id,part,source,status,reason,cohort,failures,transport_streak,retry_at,due_since,updated_at) VALUES ('person:actor/al','name','ai','due','x','live',9,0,'${iso(at+HOUR)}','${iso(T0)}','${iso(at)}')`);
 const window={from:iso(T0),until:iso(T0+HOUR)};
 const facts=await E.stuckFacts(env,d1Standin(file),window);
 assert.deepEqual(facts,{stuck:3,stuckItems:[
  {kind:'person',id:'person:actor/al',name:'Al Pacino',parts:['name'],attempts:9},
  {kind:'film',id:'film:tmdb:1',name:'Схватка',parts:['credits','localization'],attempts:5},
  {kind:'film',id:'film:tmdb:2',name:'Nameless',titleLabel:'original_title',parts:['core'],attempts:4},
 ]});
 for(const text of [E.STUCK_FILM_ITEMS_SQL,E.STUCK_PERSON_ITEMS_SQL]){
  const plan=(await env.DB.prepare('EXPLAIN QUERY PLAN '+text.replace(/\?/g,"'x'")).all()).results.map(row=>row.detail).join('\n');
  assert.doesNotMatch(plan,/SCAN s(?! USING)/,plan);
  assert.match(plan,/SEARCH s USING INDEX \w+_runnable/,plan);
 }
 // bounded: the count stays whole, the list stops at the cap
 for(let n=10;n<40;n++){film(`film:tmdb:${n}`,'Many '+n,null);part(`film:tmdb:${n}`,'core',3);}
 const many=await E.stuckFacts(env,d1Standin(file),window);
 assert.equal(many.stuck,33);
 assert.equal(many.stuckItems.length,E.STUCK_LIST_MAX);
 assert.equal(many.stuckItems[0].name,'Al Pacino');
 // a failed name or list read never blocks publication
 sql(file,'ALTER TABLE owner_review_entry RENAME TO owner_review_entry_gone');
 const held=await E.stuckFacts(env,d1Standin(file),window);
 assert.equal(held.stuck,33);
 assert.equal(held.stuckItems.find(item=>item.id==='film:tmdb:1').name,'Heat');
 sql(file,'ALTER TABLE person_record_alias RENAME TO person_record_alias_gone');
 assert.equal((await E.stuckFacts(env,d1Standin(file),window)).stuck,33);
 await E.closeHourlyEpisodeProgress(env,{nowMs:T0+HOUR});
 const body=JSON.parse(events(file)[0].details);
 assert.deepEqual([body.stuck,body.stuckItems.length],[33,E.STUCK_LIST_MAX]);
}
console.log('catalog-enrichment-episode-d1: ok, AIR-804 keep, AIR-805 bounded reads');
