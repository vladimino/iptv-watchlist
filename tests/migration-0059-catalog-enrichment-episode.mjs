// AIR-735: migration 0059 (inert episode carriers, frozen emission, read-only probe). Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {acquireLease,renewLease} from '../src/catalog-enrichment-store.js';
import * as Episode from '../src/catalog-enrichment-episode.js';

const M59=fs.readFileSync('migrations/0059_catalog_enrichment_episode.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names=file=>sql(file,"SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map(row=>row.name);
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};
const AT='2026-11-30T01:00:00.000Z';

const v58=migrated(58);
assert.equal(version(v58),58);
assert.ok(!names(v58).includes('catalog_enrichment_episode_note'));

const refuse=(file,label)=>{
 const before=dump(file),result=run(file,M59);
 assert.notEqual(result.status,0,label+' aborts');
 assert.equal(dump(file),before,label+' leaves the database unchanged');
};
refuse(copyOf(migrated(57)),'version 57');
for(const [label,statement] of [
 ['missing contract','DELETE FROM schema_contract;'],
 ['missing predecessor',"DROP TABLE watchlist_discovery_wake;"],
 ['column already present','ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER;'],
 ['name taken',"CREATE TABLE catalog_enrichment_episode_note (x INTEGER);"],
 ['version 59 already','UPDATE schema_contract SET version=59 WHERE id=1;'],
]){const file=copyOf(v58);exec(file,statement);refuse(file,label);}

const seeded=copyOf(v58);
exec(seeded,`
INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"parked"}');
INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('other','lease-other','${AT}','${AT}');
INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('tick-old','${AT}','started','{}');
`);
const beforeTick=sql(seeded,"SELECT * FROM catalog_enrichment_tick")[0];
const beforeRun=sql(seeded,"SELECT * FROM projection_run WHERE projection='catalog_enrichment_run'")[0];
exec(seeded,M59);
assert.equal(version(seeded),59);
const afterTick=sql(seeded,'SELECT * FROM catalog_enrichment_tick')[0];
assert.equal(afterTick.emission,null);
delete afterTick.emission;
assert.deepEqual(afterTick,beforeTick,'tick columns survive');
const afterRun=sql(seeded,"SELECT projection,lease_id,lease_until,started_at,finished_at,outcome,summary_json FROM projection_run WHERE projection='catalog_enrichment_run'")[0];
assert.deepEqual(afterRun,beforeRun,'run record survives');
assert.equal(sql(seeded,"SELECT attempt_gen,reporting_baseline_gen,last_closed_gen,boundary_through FROM projection_run WHERE projection='other'")[0].attempt_gen,null);
assert.notEqual(run(seeded,"UPDATE schema_contract SET version=58 WHERE id=1;").status,0,'no downgrade');
refuse(copyOf(seeded),'second apply');

const env={DB:d1Standin(seeded)};
assert.deepEqual(await Episode.readEpisodeSchema(env),{verdict:'ready',gateActive:false});
assert.deepEqual(await Episode.readEpisodeSchema({DB:d1Standin(v58)}),{verdict:'absent',gateActive:false});
const partial=copyOf(v58);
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

exec(seeded,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='catalog_enrichment';");
assert.equal(run(seeded,"UPDATE projection_run SET lease_id='lease-2', lease_until='"+AT+"', started_at='"+AT+"', attempt_gen=COALESCE(attempt_gen,0)+1 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen IS NOT NULL AND (lease_id IS NULL OR lease_until<='"+AT+"') RETURNING attempt_gen;").status,0);
assert.equal(sql(seeded,"SELECT lease_id,attempt_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].lease_id,null,'gate off takes no lease and no generation');

exec(seeded,"UPDATE projection_run SET reporting_baseline_gen=0, last_closed_gen=0 WHERE projection='catalog_enrichment';");
assert.deepEqual(await Episode.readEpisodeSchema(env),{verdict:'ready',gateActive:true});
assert.notEqual(run(seeded,"UPDATE projection_run SET reporting_baseline_gen=8 WHERE projection='catalog_enrichment';").status,0,'baseline is write-once');
const held='2026-11-30T01:10:00.000Z';
const returned=sql(seeded,"UPDATE projection_run SET lease_id='lease-3', lease_until='"+held+"', started_at='"+AT+"', attempt_gen=COALESCE(attempt_gen,0)+1 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen IS NOT NULL AND (lease_id IS NULL OR lease_until<='"+AT+"') RETURNING attempt_gen");
assert.equal(returned[0].attempt_gen,1);
assert.equal(Episode.episodeObservedGeneration(null),null,'a lost reply does not invent the returned generation');
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_note")[0].n,0);
const again=sql(seeded,"UPDATE projection_run SET lease_id='lease-3', lease_until='"+held+"', started_at='"+AT+"', attempt_gen=COALESCE(attempt_gen,0)+1 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen IS NOT NULL AND (lease_id IS NULL OR lease_until<='"+AT+"') RETURNING attempt_gen");
assert.equal(again.length,0,'a reused lease id does not allocate another generation');
assert.equal(sql(seeded,"SELECT attempt_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].attempt_gen,1);
assert.notEqual(run(seeded,"UPDATE projection_run SET attempt_gen=3 WHERE projection='catalog_enrichment';").status,0,'generation moves by one');

exec(seeded,"UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection='catalog_enrichment';");
assert.equal(sql(seeded,"UPDATE projection_run SET lease_id='lease-4', lease_until='"+AT+"', started_at='"+AT+"', attempt_gen=COALESCE(attempt_gen,0)+1 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen IS NOT NULL AND (lease_id IS NULL OR lease_until<='"+AT+"') RETURNING attempt_gen")[0].attempt_gen,2);
assert.equal(Episode.episodeId(Episode.episodeLower(0)),'ceep-1','the open lower bound does not follow attempt_gen');
exec(seeded,Episode.EPISODE_NOTE_INSERT.replace('?, ?, ?, ?, ?, ?, ?, ?','2, 0, 4, 4, 0, 352, NULL, \''+AT+'\''));
assert.equal(sql(seeded,"SELECT units,failed_statements FROM catalog_enrichment_episode_note WHERE attempt_gen=2")[0].failed_statements,352);
exec(seeded,Episode.EPISODE_NOTE_INSERT.replace('?, ?, ?, ?, ?, ?, ?, ?','2, 1, 9, 9, 1, 0, NULL, \''+AT+'\''));
assert.equal(sql(seeded,"SELECT partial,units FROM catalog_enrichment_episode_note WHERE attempt_gen=2")[0].units,4,'a second note does not replace the first');
assert.notEqual(run(seeded,"UPDATE catalog_enrichment_episode_note SET units=1 WHERE attempt_gen=2;").status,0);
assert.notEqual(run(seeded,"DELETE FROM catalog_enrichment_episode_note;").status,0);

const lower=1,through=2;
const seal=run(seeded,`BEGIN;
UPDATE projection_run SET last_closed_gen=${through} WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen=${lower-1} AND ${through}>=last_closed_gen+1;
INSERT INTO catalog_enrichment_episode_report (id, lower_gen, closed_through, kind, transition, pub_mode, occurred_at, counts_json)
SELECT '${Episode.episodeFinalId(lower)}', ${lower}, ${through}, 'final', NULL, 2, '${AT}', '{"units":4}' WHERE changes()=1;
COMMIT;`);
assert.equal(seal.status,0,seal.stderr);
assert.equal(sql(seeded,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,2);
assert.equal(sql(seeded,"SELECT pub_mode,closed_through FROM catalog_enrichment_episode_report")[0].pub_mode,2);
const late=run(seeded,`BEGIN;
UPDATE projection_run SET last_closed_gen=2 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen=0 AND 2>=last_closed_gen+1;
INSERT INTO catalog_enrichment_episode_report (id, lower_gen, closed_through, kind, transition, pub_mode, occurred_at, counts_json)
SELECT 'ceep-1-final', 1, 2, 'final', NULL, 2, '${AT}', '{"units":0}' WHERE changes()=1;
COMMIT;`);
assert.equal(late.status,0);
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_report")[0].n,1,'a lost close reply does not insert a second final');
exec(seeded,"INSERT INTO catalog_enrichment_episode_note (attempt_gen,partial,written_at) VALUES (2,0,'"+AT+"');");
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM catalog_enrichment_episode_note")[0].n,1,'a note after the close is ignored');
assert.notEqual(run(seeded,"UPDATE catalog_enrichment_episode_report SET pub_mode=NULL;").status,0,'pub_mode is frozen with the row');

const rolled=copyOf(seeded);
const bad=run(rolled,`BEGIN;
UPDATE projection_run SET last_closed_gen=3 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen=2 AND 3>=last_closed_gen+1;
INSERT INTO catalog_enrichment_episode_report (id, lower_gen, closed_through, kind, transition, pub_mode, occurred_at, counts_json)
SELECT 'ceep-13-final', 13, 12, 'final', NULL, 2, '${AT}', '{}' WHERE changes()=1;
COMMIT;`);
assert.notEqual(bad.status,0);
assert.equal(sql(rolled,"SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'")[0].last_closed_gen,2,'a failed seal rolls the cursor back');
assert.equal(sql(seeded,"SELECT boundary_through FROM projection_run WHERE projection='catalog_enrichment_run'")[0].boundary_through,null);
exec(seeded,"UPDATE projection_run SET boundary_through=12 WHERE projection='catalog_enrichment_run';");
assert.notEqual(run(seeded,"UPDATE projection_run SET boundary_through=11 WHERE projection='catalog_enrichment_run';").status,0,'a cutoff does not move backward');
exec(seeded,"UPDATE projection_run SET boundary_through=13 WHERE projection='catalog_enrichment_run';");

console.log('AIR-735 migration 0059: inert schema, probe, frozen emission, generation, note, seal');
