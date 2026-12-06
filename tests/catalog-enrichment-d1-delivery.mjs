// AIR-737 slice (a) / ADR 0240 decisions 2 and 5: the per-tick Catalog Enrichment event on the D1 route. Offline: the REAL migrations on scratch sqlite, the REAL shared publisher
// (src/event-record-store.js), the REAL Events authority marker and the REAL deliverTicks / reconcile. No episode schema is involved (the per-tick path is independent of AIR-738).
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migratedD1,SWITCH_SQL} from './event-authority-lib.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as W from '../src/catalog-enrichment-workflow.js';

const HOUR=3600000;
const T0=Date.parse('2026-12-05T10:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const counts=over=>JSON.stringify({films:3,signals:3,units:12,steps:6,statements:420,failedStatements:1,committedLive:12,committedBackground:0,yields:0,deferred:1,errors:1,disagreements:0,stop:'idle',bySource:{tmdb:{requests:3,transport:0,failed:0,cooldownSkips:0}},...over});
const tick=(file,id,{end=T0+60000,attempts=0,state='finished',pub=null,delivered=null}={})=>sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts${pub?',pub_mode':''}${delivered?',delivered_at':''}) VALUES ('${id}','${iso(end-60000)}','${iso(end)}','${state}','${counts().replace(/'/g,"''")}',${attempts}${pub?','+pub:''}${delivered?",'"+delivered+"'":''})`);
const row=(file,id)=>sql(file,`SELECT delivery_attempts AS a,delivered_at IS NOT NULL AS d FROM catalog_enrichment_tick WHERE tick_id='${id}'`)[0];
const events=file=>sql(file,'SELECT id,type,occurred_at,details,origin FROM event_record ORDER BY seq');
const bucket=(hook=null)=>{const objects=new Map();return {objects,puts:0,async put(key,body){this.puts++;objects.set(key,body);if(hook)await hook(this.puts);}};};

// ---- the D1 route: no bucket, one batch, stable identity ----
{
 const file=migratedD1();
 tick(file,'ce-00000001-0');tick(file,'ce-00000002-0',{end:T0+120000,pub:2});tick(file,'ce-00000003-0',{state:'started'});
 const stats=await S.deliverTicks({DB:d1Standin(file),BUCKET:null},{nowMs:T0+HOUR});
 assert.deepEqual(stats,{taken:2,delivered:2,failed:0,conflicts:0},'D1 route: both terminal rows delivered without any R2 bucket');
 const stored=events(file);
 assert.deepEqual(stored.map(e=>[e.id,e.type,e.occurred_at,e.origin]),[['ce-00000001-0','catalog_enrichment',iso(T0+60000),'live'],['ce-00000002-0','catalog_enrichment',iso(T0+120000),'live']],'stable id and the frozen end time');
 const body=JSON.parse(stored[0].details);
 assert.equal(body.outcome,'finished');assert.equal(body.counts.units,12);assert.equal(body.pub,undefined,'the legacy transport marker is not part of the Event');
 assert.equal(body.id,undefined,'identity columns are not duplicated in details');
 assert.deepEqual([row(file,'ce-00000001-0'),row(file,'ce-00000002-0'),row(file,'ce-00000003-0')],[{a:1,d:1},{a:1,d:1},{a:0,d:0}],'delivered_at and the attempt counter moved with the Event; the started row is untouched');
 const again=await S.deliverTicks({DB:d1Standin(file)},{nowMs:T0+2*HOUR});
 assert.deepEqual(again,{taken:0,delivered:0,failed:0,conflicts:0});assert.equal(events(file).length,2,'no second Event');
}

// ---- a lost acknowledgement: the Event is visible, delivered_at is not -> an exact replay settles it, no new seq ----
{
 const file=migratedD1();
 tick(file,'ce-00000001-0');
 const env={DB:d1Standin(file)};
 // deliver once, then un-deliver the row (the ack was lost) and deliver again
 await S.deliverTicks(env,{nowMs:T0+HOUR});
 const seq=sql(file,'SELECT seq FROM event_record')[0].seq;
 sql(file,"UPDATE catalog_enrichment_tick SET delivered_at=NULL,delivery_attempts=0 WHERE tick_id='ce-00000001-0'");
 const stats=await S.deliverTicks(env,{nowMs:T0+HOUR});
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0});
 assert.deepEqual([events(file).length,sql(file,'SELECT seq FROM event_record')[0].seq],[1,seq],'exact replay: one row, the same seq');
 assert.deepEqual(row(file,'ce-00000001-0'),{a:1,d:1});
}

// ---- the ordinary lost reply of the ATOMIC batch: the publication batch commits and the reply is lost (the D1 binding throws after the commit) ----
{
 const file=migratedD1();
 tick(file,'ce-00000001-0');
 const real=d1Standin(file);let armed=true,batches=0;
 const lossy=new Proxy(real,{get(target,key){if(key==='batch')return async(...args)=>{const result=await target.batch(...args);if(args[0].some(item=>/UPDATE catalog_enrichment_tick SET delivered_at/.test(item.text))){batches++;if(armed){armed=false;throw new Error('reply lost after commit');}}return result;};const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 const stats=await S.deliverTicks({DB:lossy},{nowMs:T0+HOUR});
 assert.equal(batches,1,'one publication batch ran and committed');
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0},'the durable marker settles the ambiguous result: delivered, not failed');
 assert.equal(events(file).length,1,'one Event');const seq=sql(file,'SELECT seq FROM event_record')[0].seq;
 assert.deepEqual(row(file,'ce-00000001-0'),{a:1,d:1},'one attempt, marker set');
 const next=await S.deliverTicks({DB:lossy},{nowMs:T0+3*HOUR});
 assert.deepEqual(next,{taken:0,delivered:0,failed:0,conflicts:0},'the next pass finds the marker and does nothing');
 assert.equal(batches,1,'no second batch');assert.equal(sql(file,'SELECT seq FROM event_record')[0].seq,seq,'same seq, no rewrite');assert.equal(row(file,'ce-00000001-0').a,1,'attempts unchanged');
}

// ---- a different body under the same id is a conflict: nothing is overwritten, the row backs off ----
{
 const file=migratedD1();
 tick(file,'ce-00000001-0');
 const env={DB:d1Standin(file)};
 await S.deliverTicks(env,{nowMs:T0+HOUR});
 const before=events(file)[0].details;
 sql(file,"UPDATE catalog_enrichment_tick SET delivered_at=NULL,delivery_attempts=0,counts_json='"+counts({units:99}).replace(/'/g,"''")+"' WHERE tick_id='ce-00000001-0'");
 const stats=await S.deliverTicks(env,{nowMs:T0+HOUR});
 assert.deepEqual([stats.delivered,stats.failed],[0,1],'identity conflict is a failed delivery');
 assert.equal(events(file)[0].details,before,'the stored Event is untouched');
 assert.deepEqual(row(file,'ce-00000001-0'),{a:1,d:0},'one attempt, not delivered');
}

// ---- the authority decides the route; nothing is guessed ----
{
 // r2 (explicit): legacy R2 route; the D1 publisher is never used
 const file=migrated();
 tick(file,'ce-00000001-0');
 const r2=bucket();
 const stats=await S.deliverTicks({DB:d1Standin(file),BUCKET:r2},{nowMs:T0+HOUR});
 assert.deepEqual(stats,{taken:1,delivered:1,failed:0,conflicts:0});
 assert.deepEqual([r2.puts,events(file).length],[1,0],'r2 authority: an R2 object, no D1 Event');
 // r2 without a bucket: nothing is attempted
 tick(file,'ce-00000002-0',{end:T0+120000});
 assert.equal((await S.deliverTicks({DB:d1Standin(file),BUCKET:null},{nowMs:T0+HOUR})).skipped,'bucket_unavailable');
 // d1 with a bucket present: the bucket is not used
 const d1=migratedD1();
 tick(d1,'ce-00000001-0');
 const unused=bucket();
 await S.deliverTicks({DB:d1Standin(d1),BUCKET:unused},{nowMs:T0+HOUR});
 assert.deepEqual([unused.puts,events(d1).length],[0,1],'d1 authority: a D1 Event, no R2 put');
 // an unprovable marker fails closed on both routes
 const broken=migrated();
 tick(broken,'ce-00000001-0');
 sql(broken,'DROP TRIGGER event_authority_one_way');
 const refusedBucket=bucket();
 assert.equal((await S.deliverTicks({DB:d1Standin(broken),BUCKET:refusedBucket},{nowMs:T0+HOUR})).skipped,'authority_unavailable');
 assert.deepEqual([refusedBucket.puts,events(broken).length,row(broken,'ce-00000001-0')],[0,0,{a:0,d:0}],'unprovable authority: no write, no attempt');
 // the switch lands during a legacy pass: the next put is refused by the fresh precheck
 const mid=migrated();
 tick(mid,'ce-00000001-0');tick(mid,'ce-00000002-0',{end:T0+120000});
 const racing=bucket(async n=>{if(n===1)sql(mid,SWITCH_SQL.replace(/;$/,''));});
 const result=await S.deliverTicks({DB:d1Standin(mid),BUCKET:racing},{nowMs:T0+HOUR});
 assert.equal(result.skipped,'authority_d1');
 assert.deepEqual([racing.puts,row(mid,'ce-00000002-0')],[1,{a:0,d:0}],'no legacy R2 put after the switch is visible');
}

// ---- oldest DUE first: backed-off old rows cannot starve newer due rows ----
{
 const file=migratedD1();
 for(let i=0;i<40;i++)tick(file,'old-'+String(i).padStart(2,'0'),{end:T0+i*1000,attempts:5});
 tick(file,'new-due-b',{end:T0+HOUR,attempts:0});tick(file,'new-due-a',{end:T0+HOUR-5000,attempts:0});
 const now=T0+HOUR+1000;
 const stats=await S.deliverTicks({DB:d1Standin(file)},{nowMs:now,limit:2});
 assert.deepEqual(stats,{taken:2,delivered:2,failed:0,conflicts:0});
 assert.deepEqual(events(file).map(e=>e.id),['new-due-a','new-due-b'],'the two newer due rows are delivered, oldest due first, past 40 backed-off older rows');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_tick WHERE delivered_at IS NULL')[0].n,40,'backed-off rows keep waiting, none is deleted');
 // later the old rows become due, one hour per failed attempt, and are reached
 const later=await S.deliverTicks({DB:d1Standin(file)},{nowMs:T0+6*HOUR,limit:8});
 assert.equal(later.delivered,8);
}

// ---- the reconcile delivers an owed event while the control is not active, and starts nothing ----
{
 const file=migratedD1();
 tick(file,'ce-00000001-0');
 let created=0;
 const env={DB:d1Standin(file),CATALOG_ENRICHMENT_WORKFLOW:{create(){created++;return {};},get(){throw new Error('none');}}};
 const result=await W.reconcile(env,{clock:()=>iso(T0+HOUR)});
 assert.deepEqual([result.reconciled,result.reason],[false,'not_active']);
 assert.deepEqual([events(file).length,created],[1,0],'owed event delivered, no producer started');
}

// ---- absent schema is a no-op ----
{
 const file=migrated(46);
 const r2=bucket();
 assert.equal((await S.deliverTicks({DB:d1Standin(file),BUCKET:r2},{nowMs:T0+HOUR})).skipped,'schema_missing');
 assert.equal(r2.puts,0);
}

console.log('catalog enrichment d1 delivery: ok');
