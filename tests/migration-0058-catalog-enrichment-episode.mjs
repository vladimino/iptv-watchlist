// AIR-735 / AIR-770: migration 0058 (inert episode carriers, frozen emission, read-only probe). Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {acquireLease,renewLease} from '../src/catalog-enrichment-store.js';
import * as Episode from '../src/catalog-enrichment-episode.js';
import {readPublicationSchema} from '../src/event-publication.js';
// The Worker bundle concatenates src modules into one scope; unbundled, the same function is the global the episode probe resolves.
globalThis.readPublicationSchema=readPublicationSchema;

const M58=fs.readFileSync('migrations/0058_catalog_enrichment_episode.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names=file=>sql(file,"SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map(row=>row.name);
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};
const AT='2026-11-30T01:00:00.000Z';

const v60=migrated(57);
assert.equal(version(v60),57);
assert.ok(String(sql(v60,"SELECT sql FROM sqlite_master WHERE name='canonical_producer_outcome'")[0].sql).includes('pub_mode'));
// AIR-770: the active chain has no Watchlist handoff, ack or repair-outcome object, and 0058 does not need one.
for(const name of ['watchlist_discovery_wake','watchlist_discovery_ack','watchlist_discovery_watermark'])assert.ok(!names(v60).includes(name),name+' is on hold');
assert.ok(!String(sql(v60,"SELECT sql FROM sqlite_master WHERE name='canonical_producer_outcome'")[0].sql).includes('n_recovered_sources'));
assert.ok(!names(v60).includes('catalog_enrichment_episode_note'));

const refuse=(file,label)=>{
 const before=dump(file),result=run(file,M58);
 assert.notEqual(result.status,0,label+' aborts');
 assert.equal(dump(file),before,label+' leaves the database unchanged');
};
refuse(copyOf(migrated(56)),'version 56');
for(const [label,statement] of [
 ['missing contract','DELETE FROM schema_contract;'],
 ['column already present','ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER;'],
 ['name taken',"CREATE TABLE catalog_enrichment_episode_note (x INTEGER);"],
 ['version 58 already','UPDATE schema_contract SET version=58 WHERE id=1;'],
]){const file=copyOf(v60);exec(file,statement);refuse(file,label);}

const seeded=copyOf(v60);
exec(seeded,`
INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"parked"}');
INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('other','lease-other','${AT}','${AT}');
INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('tick-old','${AT}','started','{}');
`);
const beforeTick=sql(seeded,"SELECT * FROM catalog_enrichment_tick")[0];
const beforeRun=sql(seeded,"SELECT * FROM projection_run WHERE projection='catalog_enrichment_run'")[0];
exec(seeded,M58);
assert.equal(version(seeded),58);
const afterTick=sql(seeded,'SELECT * FROM catalog_enrichment_tick')[0];
assert.equal(afterTick.emission,null);
delete afterTick.emission;
assert.deepEqual(afterTick,beforeTick,'tick columns survive');
const afterRun=sql(seeded,"SELECT projection,lease_id,lease_until,started_at,finished_at,outcome,summary_json FROM projection_run WHERE projection='catalog_enrichment_run'")[0];
assert.deepEqual(afterRun,beforeRun,'run record survives');
assert.equal(sql(seeded,"SELECT attempt_gen,reporting_baseline_gen,last_closed_gen,boundary_through FROM projection_run WHERE projection='other'")[0].attempt_gen,null);
assert.notEqual(run(seeded,"UPDATE schema_contract SET version=57 WHERE id=1;").status,0,'no downgrade');
refuse(copyOf(seeded),'second apply');

const env={DB:d1Standin(seeded)};
assert.deepEqual(await Episode.readEpisodeSchema(env),{verdict:'ready',gateActive:false});
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(v60)}),{verdict:'absent',gateActive:false});
// AIR-770: v56 is the deployed predecessor and a valid legacy state: no episode, no event_publication, no pub_mode. v57 is the same legacy path with publication.
const v56=migrated(56);
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(v56)}),{verdict:'absent',gateActive:false},'complete legacy v56');
assert.equal(sql(v56,"SELECT COUNT(*) n FROM sqlite_master WHERE name='event_publication'")[0].n,0);
const mixed=copyOf(v56);
exec(mixed,"CREATE TABLE event_publication (seq INTEGER PRIMARY KEY);");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(mixed)}),{verdict:'invalid',gateActive:false},'publication without its pub_mode columns is partial');
const halfPub=copyOf(v60);
exec(halfPub,"DROP TABLE event_publication;");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(halfPub)}),{verdict:'invalid',gateActive:false},'pub_mode columns without event_publication is partial');
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(migrated(55))}),{verdict:'absent',gateActive:false},'an older complete legacy shape stays absent');
const noPub=copyOf(seeded);
exec(noPub,"DROP TABLE event_publication;");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(noPub)}),{verdict:'invalid',gateActive:false},'v58 without its publication predecessor is not ready');
const viewPub=copyOf(v56);
exec(viewPub,"CREATE VIEW event_publication AS SELECT 1 AS seq;");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(viewPub)}),{verdict:'invalid',gateActive:false},'a same-name view is not proof of publication absence');
const v57NoPub=copyOf(v60);
exec(v57NoPub,"DROP TABLE event_publication;");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(v57NoPub)}),{verdict:'invalid',gateActive:false},'v57 without publication is invalid');
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(v60)}),{verdict:'absent',gateActive:false},'complete v57 stays absent');
// Real-schema regressions of the publication capability evidence: a present table with a missing index or frozen trigger is not absence and not ready.
for(const [label,base,drop] of [['v57',v60,"DROP INDEX event_publication_by_type;"],['v58',seeded,"DROP INDEX event_publication_by_type;"]]){
 const broken=copyOf(base);exec(broken,drop);
 assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(broken)}),{verdict:'invalid',gateActive:false},label+' without the publication index');
 const noTrigger=copyOf(base);
 const triggerName=sql(noTrigger,"SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'event_publication%' LIMIT 1")[0].name;
 exec(noTrigger,'DROP TRIGGER '+triggerName+';');
 assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(noTrigger)}),{verdict:'invalid',gateActive:false},label+' without a frozen publication trigger');
}
const strayPubMode=copyOf(v56);
exec(strayPubMode,"ALTER TABLE catalog_enrichment_tick ADD COLUMN pub_mode TEXT;");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(strayPubMode)}),{verdict:'invalid',gateActive:false},'v56 with a stray pub_mode column and no publication table');
// Malformed catalogue results are not proof of absence.
for(const answer of [{},{results:null},undefined]){
 const db={prepare:()=>({first:async()=>({}),all:async()=>answer,bind(){return this;}})};
 assert.notEqual((await Episode.readEpisodeSchema({DB:db})).verdict,'absent','a malformed probe result is never absence');
}
const higher=copyOf(seeded);
exec(higher,"UPDATE schema_contract SET version=59 WHERE id=1;");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(higher)}),{verdict:'ready',gateActive:false},'a higher version without the on-hold objects does not change the episode verdict');
const partial=copyOf(v60);
exec(partial,"CREATE TABLE catalog_enrichment_episode_note (x INTEGER);");
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(partial)}),{verdict:'invalid',gateActive:false});
assert.deepEqual(await Episode.readEpisodeSchema({DB:{prepare(){return {async first(){throw new Error('down');}}}}}),{verdict:'unreadable',gateActive:false});
assert.equal(fs.readFileSync('src/catalog-enrichment-drain.js','utf8').includes('catalog-enrichment-episode'),false);
assert.ok(fs.readFileSync('build.mjs','utf8').includes('catalog-enrichment-episode.js'));

const legacy=await acquireLease(env,{leaseId:'lease-0001',now:AT});
assert.equal(legacy.acquired,true);
assert.equal(sql(seeded,"SELECT attempt_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].attempt_gen,null,'legacy acquire does not allocate a generation');
assert.equal(await renewLease(env,{leaseId:'lease-0001',now:'2026-11-30T01:01:00.000Z'}),true);
exec(seeded,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('tick-new','"+AT+"','finished','{}');");
assert.equal(sql(seeded,"SELECT emission FROM catalog_enrichment_tick WHERE tick_id='tick-new'")[0].emission,null);
assert.notEqual(run(seeded,"UPDATE catalog_enrichment_tick SET emission='member' WHERE tick_id='tick-old';").status,0,'emission is frozen');
exec(seeded,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json,emission) VALUES ('tick-member','"+AT+"','finished','{}','member');");
assert.notEqual(run(seeded,"UPDATE catalog_enrichment_tick SET emission=NULL WHERE tick_id='tick-member';").status,0);

assert.equal(Episode.episodeSchemaVerdict({contract_rows:1,version_type:'integer',version:58,reserved:0,lease_sql:null,tick_sql:null}),'invalid','a missing predecessor is not absence');
assert.equal(Episode.episodeGateActive({reporting_baseline_gen:0,last_closed_gen:0,attempt_gen:null}),true,'a zero baseline before any generation is the initial gate');
assert.equal(Episode.episodeGateActive({reporting_baseline_gen:0,last_closed_gen:2,attempt_gen:1}),false,'a close ahead of the taken generations is not an active gate');

const bind=statements=>env.DB.batch(statements.map(([text,params])=>env.DB.prepare(text).bind(...params)));
const acquired=async(leaseId,until,now)=>{
 const out=await bind(Episode.episodeAcquireBatch(leaseId,until,now));
 const row=out[1].results[0];
 return {changed:Number(row.changed),attempt:row.attempt_gen==null?null:Number(row.attempt_gen)};
};
assert.deepEqual(await acquired('lease-0002',AT,AT),{changed:0,attempt:null},'gate off allocates nothing');

exec(seeded,"UPDATE projection_run SET reporting_baseline_gen=0, last_closed_gen=0 WHERE projection='catalog_enrichment';");
assert.deepEqual(await Episode.readEpisodeSchema(env),{verdict:'ready',gateActive:true});
assert.notEqual(run(seeded,"UPDATE projection_run SET reporting_baseline_gen=8 WHERE projection='catalog_enrichment';").status,0,'baseline is write-once');

exec(seeded,"UPDATE projection_run SET lease_id='lease-same', lease_until='2026-11-30T00:00:00.000Z', started_at='2026-11-30T00:00:00.000Z' WHERE projection='catalog_enrichment';");
assert.deepEqual(await acquired('lease-same','2026-11-30T01:10:00.000Z',AT),{changed:1,attempt:1},'an expired lease with the same id is a new generation');
assert.equal(Episode.episodeObservedGeneration(null),null,'a lost reply does not invent the returned generation');
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_note")[0].n,0);
assert.deepEqual(await acquired('lease-same','2026-11-30T01:20:00.000Z','2026-11-30T01:05:00.000Z'),{changed:0,attempt:1},'the same id before expiry allocates nothing');
assert.notEqual(run(seeded,"UPDATE projection_run SET attempt_gen=attempt_gen+1, started_at='2026-11-30T01:05:00.000Z' WHERE projection='catalog_enrichment';").status,0,'a live same-id increment is refused');

exec(seeded,"UPDATE projection_run SET lease_id=NULL, lease_until=NULL WHERE projection='catalog_enrichment';");
assert.deepEqual(await acquired('lease-0004','2026-11-30T01:20:00.000Z','2026-11-30T01:06:00.000Z'),{changed:1,attempt:2},'a released lease allocates the next generation');
exec(seeded,"UPDATE projection_run SET lease_id='lease-live', lease_until='2026-11-30T02:00:00.000Z' WHERE projection='catalog_enrichment';");
assert.deepEqual(await acquired('lease-other','2026-11-30T02:10:00.000Z','2026-11-30T01:07:00.000Z'),{changed:0,attempt:2},'a live competing lease allocates nothing');

assert.equal(Episode.episodeId(Episode.episodeLower(0)),'ceep-1');
const note=(gen,partial,units)=>bind([[Episode.EPISODE_NOTE_INSERT,[gen,partial,units,units,0,partial?0:352,null,AT]]]);
await note(2,0,4);
assert.equal(sql(seeded,"SELECT failed_statements FROM catalog_enrichment_episode_note WHERE attempt_gen=2")[0].failed_statements,352);
await note(2,1,9);
assert.equal(sql(seeded,"SELECT units FROM catalog_enrichment_episode_note WHERE attempt_gen=2")[0].units,4,'a second note does not replace the first');
await note(99,0,1);
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_note")[0].n,1,'a note beyond the taken generation is ignored');
assert.notEqual(run(seeded,"UPDATE catalog_enrichment_episode_note SET units=1 WHERE attempt_gen=2;").status,0);
assert.notEqual(run(seeded,"DELETE FROM catalog_enrichment_episode_note;").status,0);
assert.notEqual(run(seeded,"INSERT INTO catalog_enrichment_episode_report (id,lower_gen,kind,transition,occurred_at,counts_json) VALUES ('ceep-1-sql_warning-1',1,'transition',NULL,'"+AT+"','{}');").status,0,'a transition without its class is refused');
assert.notEqual(run(seeded,"INSERT INTO catalog_enrichment_episode_report (id,lower_gen,kind,occurred_at,counts_json) VALUES ('ceep-1-final',1,'final','"+AT+"','{}');").status,0,'a final without a cutoff is refused');

exec(seeded,"UPDATE projection_run SET lease_id=NULL, lease_until=NULL WHERE projection='catalog_enrichment';");
const prepared=copyOf(seeded);
assert.deepEqual(await acquired('lease-0013','2026-11-30T01:30:00.000Z','2026-11-30T01:08:00.000Z'),{changed:1,attempt:3});
const counts='{"units":4}';
const noWitness=await bind(Episode.episodeQuiescenceBatch({previousClosed:0,cutoff:2,revision:1,pubMode:2,at:AT,countsJson:counts}));
assert.equal(sql(seeded,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,0,'no stored cutoff closes nothing');
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_report")[0].n,0);
const ahead=copyOf(seeded);
exec(ahead,"UPDATE projection_run SET boundary_through=12, boundary_revision=1 WHERE projection='catalog_enrichment_run';");
const aheadEnv={DB:d1Standin(ahead)};
await aheadEnv.DB.batch(Episode.episodeQuiescenceBatch({previousClosed:0,cutoff:12,revision:1,pubMode:2,at:AT,countsJson:counts}).map(([text,params])=>aheadEnv.DB.prepare(text).bind(...params)));
assert.equal(sql(ahead,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,0,'a cutoff beyond the taken generations closes nothing');
exec(seeded,"UPDATE projection_run SET boundary_through=2, boundary_revision=1 WHERE projection='catalog_enrichment_run';");
const stale=await bind(Episode.episodeQuiescenceBatch({previousClosed:0,cutoff:2,revision:9,pubMode:2,at:AT,countsJson:counts}));
assert.equal(sql(seeded,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,0,'a stale revision closes nothing');
await bind(Episode.episodeQuiescenceBatch({previousClosed:0,cutoff:2,revision:1,pubMode:2,at:AT,countsJson:counts}));
assert.equal(sql(seeded,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,2,'generation 3 stays open after a cutoff of 2');
assert.equal(sql(seeded,"SELECT id,closed_through,pub_mode FROM catalog_enrichment_episode_report")[0].id,'ceep-1-final');
await bind(Episode.episodeQuiescenceBatch({previousClosed:0,cutoff:2,revision:1,pubMode:2,at:AT,countsJson:counts}));
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_report")[0].n,1,'a replayed witness inserts no second final');
await note(3,0,1);
assert.equal(sql(seeded,"SELECT units FROM catalog_enrichment_episode_note WHERE attempt_gen=3")[0].units,1,'the generation after the cutoff still takes a note');
assert.notEqual(run(seeded,"UPDATE catalog_enrichment_episode_report SET pub_mode=NULL;").status,0);

const rolled=copyOf(seeded);
exec(rolled,"UPDATE projection_run SET boundary_through=3, boundary_revision=3 WHERE projection='catalog_enrichment_run';");
const rolledEnv={DB:d1Standin(rolled)};
await assert.rejects(()=>rolledEnv.DB.batch(Episode.episodeQuiescenceBatch({previousClosed:2,cutoff:3,revision:3,pubMode:1,at:AT,countsJson:counts}).map(([text,params])=>rolledEnv.DB.prepare(text).bind(...params))));
assert.equal(sql(rolled,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,2,'a failed final rolls the close back');

exec(seeded,"INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'paused',1,1,'"+AT+"','air-735');");
exec(seeded,"UPDATE projection_run SET lease_id='lease-live', lease_until='2026-11-30T02:00:00.000Z' WHERE projection='catalog_enrichment';");
await bind(Episode.episodeStoppedBatch({previousClosed:2,closedThrough:3,now:'2026-11-30T01:09:00.000Z',pubMode:null,at:AT,countsJson:counts}));
assert.equal(sql(seeded,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,2,'a live lease blocks the stopped close');
exec(seeded,"UPDATE projection_run SET lease_id=NULL, lease_until=NULL WHERE projection='catalog_enrichment';");
await bind(Episode.episodeStoppedBatch({previousClosed:2,closedThrough:3,now:AT,pubMode:null,at:AT,countsJson:counts}));
assert.equal(sql(seeded,"SELECT id,closed_through FROM catalog_enrichment_episode_report WHERE id='ceep-3-final'")[0].closed_through,3,'a stopped control closes the pinned generation');

exec(prepared,"INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'paused',1,1,'"+AT+"','air-735');");
const preparedEnv={DB:d1Standin(prepared)};
await preparedEnv.DB.batch(Episode.episodeAcquireBatch('lease-moved','2026-11-30T01:30:00.000Z','2026-11-30T01:08:00.000Z').map(([text,params])=>preparedEnv.DB.prepare(text).bind(...params)));
exec(prepared,"UPDATE projection_run SET lease_id=NULL, lease_until=NULL WHERE projection='catalog_enrichment';");
const reportsBefore=sql(prepared,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_report")[0].n;
await preparedEnv.DB.batch(Episode.episodeStoppedBatch({previousClosed:0,closedThrough:2,now:AT,pubMode:null,at:AT,countsJson:counts}).map(([text,params])=>preparedEnv.DB.prepare(text).bind(...params)));
assert.equal(sql(prepared,"SELECT last_closed_gen,attempt_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,0,'a stopped seal prepared through an earlier generation writes no cursor');
assert.equal(sql(prepared,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_report")[0].n,reportsBefore,'and it writes no final');
await preparedEnv.DB.batch(Episode.episodeStoppedBatch({previousClosed:0,closedThrough:3,now:AT,pubMode:null,at:AT,countsJson:counts}).map(([text,params])=>preparedEnv.DB.prepare(text).bind(...params)));
assert.equal(sql(prepared,"SELECT id,closed_through FROM catalog_enrichment_episode_report WHERE kind='final'")[0].closed_through,3,'a fresh stopped seal uses the generation still held');

console.log('AIR-735 migration 0058: inert schema, probe, frozen emission, generation, note, seal');
