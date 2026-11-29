// AIR-714: migration 0057 (additive event_publication, nullable pub_mode, inert probe). Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Publication from '../src/event-publication.js';

const M57=fs.readFileSync('migrations/0057_event_publication.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names=file=>sql(file,"SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map(row=>row.name);
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};

const v56=migrated(56);
assert.equal(version(v56),56);
assert.ok(!names(v56).includes('event_publication'));

const refuse=(file,label)=>{
 const before=dump(file),result=run(file,M57);
 assert.notEqual(result.status,0,label+' aborts');
 assert.equal(dump(file),before,label+' leaves the database unchanged');
};
refuse(copyOf(migrated(55)),'version 55');
for(const [label,statement] of [
 ['missing contract','DELETE FROM schema_contract;'],
 ['missing witness',"DROP TABLE identity_evidence_commit_witness;"],
 ['missing carrier',"DROP TABLE catalog_enrichment_tick;"],
 ['pub_mode already present','ALTER TABLE letterboxd_slot ADD COLUMN pub_mode INTEGER;'],
 ['name taken',"CREATE TABLE event_publication (x INTEGER);"],
 ['version 57 already','UPDATE schema_contract SET version=57 WHERE id=1;'],
]){const file=copyOf(v56);exec(file,statement);refuse(file,label);}

const AT='2026-11-29T12:26:58.000Z';
const seeded=copyOf(v56);
exec(seeded,`
INSERT INTO letterboxd_slot (slot_key,due_at,series,instance_id,epoch,status,phase,budget_consecutive,budget_total,updated_at,revision,write_id)
VALUES ('2026-11-29T1800','2026-11-29T18:00:00.000Z',0,'inst',1,'claimed','starting',0,0,'${AT}',1,'w');
INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('tick-1','${AT}','started','{}');
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;
UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;
UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at)
VALUES ('canonical_producer-abc-e1-stopped','run-p',10,'stopped',1,'${AT}',0,'pending',0,'${AT}','${AT}');
`);
const beforeRows={
 letterboxd_slot:sql(seeded,"SELECT * FROM letterboxd_slot")[0],
 catalog_enrichment_tick:sql(seeded,"SELECT * FROM catalog_enrichment_tick")[0],
 canonical_producer_outcome:sql(seeded,"SELECT * FROM canonical_producer_outcome")[0],
};
exec(seeded,M57);
assert.equal(version(seeded),57);
for(const [table,before] of Object.entries(beforeRows)){
 const after=sql(seeded,'SELECT * FROM '+table)[0];
 assert.equal(after.pub_mode,null,table+' legacy NULL');
 delete after.pub_mode;
 assert.deepEqual(after,before,table+' other columns unchanged');
}
assert.notEqual(run(seeded,"UPDATE schema_contract SET version=56 WHERE id=1;").status,0,'no downgrade');
refuse(copyOf(seeded),'second apply');

const env={DB:d1Standin(seeded)};
assert.equal(await Publication.readPublicationSchema(env),'active');
assert.equal(await Publication.readPublicationSchema({DB:d1Standin(v56)}),'absent');
const partial=copyOf(seeded);
exec(partial,'DROP TRIGGER event_publication_no_delete;');
await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(partial)}),error=>error.code==='event_publication_schema_invalid');
await assert.rejects(()=>Publication.readPublicationSchema({DB:{prepare(){throw new Error('down');}}}),error=>error.code==='event_publication_schema_unreadable');

const first=await Publication.recordPublication(env,{id:'epg-1',type:'epg',occurredAt:AT,statementAt:'2026-11-29T13:00:33.000Z',payloadKey:'events/pub/epg-1.json'});
const again=await Publication.recordPublication(env,{id:'epg-1',type:'epg',occurredAt:AT,statementAt:'2026-11-29T14:00:00.000Z',payloadKey:'events/pub/epg-1.json'});
assert.deepEqual(again,first,'lost reply and repeat read the first row');
assert.equal(sql(seeded,'SELECT COUNT(*) AS n FROM event_publication')[0].n,1);
const later=await Publication.recordPublication(env,{id:'epg-2',type:'epg',occurredAt:AT,statementAt:'2026-11-29T12:00:00.000Z',payloadKey:'events/pub/epg-2.json'});
assert.ok(later.seq>first.seq);
assert.equal(later.published_at,first.published_at,'a regressed statement clock does not sort behind');
const third=await Publication.recordPublication(env,{id:'watch-1',type:'watchlist',occurredAt:AT,statementAt:'2026-11-29T13:05:00.000Z',payloadKey:'events/pub/watch-1.json'});
assert.ok(third.published_at>=later.published_at);
const plan=exec(seeded,"EXPLAIN QUERY PLAN SELECT seq FROM event_publication WHERE type='watchlist' ORDER BY seq DESC LIMIT 100;");
assert.match(plan,/event_publication_by_type/);
assert.notEqual(run(seeded,"UPDATE event_publication SET type='ratings' WHERE id='epg-1';").status,0);
assert.notEqual(run(seeded,"DELETE FROM event_publication;").status,0);
assert.equal(sql(seeded,'SELECT COUNT(*) AS n FROM event_publication')[0].n,3);
assert.notEqual(run(seeded,"UPDATE letterboxd_slot SET pub_mode=2 WHERE slot_key='2026-11-29T1800';").status,0,'legacy NULL stays NULL');

const atomic=copyOf(seeded);
const rolled=run(atomic,`BEGIN;
INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('gone','epg','${AT}','${AT}','events/pub/gone.json');
INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('bad','NOT A TYPE','${AT}','${AT}','events/pub/bad.json');
COMMIT;`);
assert.notEqual(rolled.status,0);
assert.equal(sql(atomic,"SELECT COUNT(*) AS n FROM event_publication WHERE id='gone'")[0].n,0,'a failed batch keeps no row');

assert.ok(!fs.readFileSync('build.mjs','utf8').includes('event-publication.js'),'the probe is not in the Worker bundle');
console.log('AIR-714 migration 0057: schema, probe absent/invalid/unreadable, monotone insert, legacy NULL');
