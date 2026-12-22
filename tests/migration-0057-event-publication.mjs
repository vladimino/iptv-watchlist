import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
const absentBroken=copyOf(v56);
exec(absentBroken,'ALTER TABLE letterboxd_slot RENAME TO letterboxd_slot_gone;');
await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(absentBroken)}),error=>error.code==='event_publication_schema_invalid');
const prePartial=copyOf(v56);
exec(prePartial,"CREATE TABLE event_publication (seq INTEGER, id TEXT);");
await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(prePartial)}),error=>error.code==='event_publication_schema_invalid');
for(const [label,statement] of [
 ['missing trigger','DROP TRIGGER event_publication_no_delete;'],
 ['same-name no-op trigger',"DROP TRIGGER event_publication_no_delete; CREATE TRIGGER event_publication_no_delete BEFORE DELETE ON letterboxd_slot BEGIN SELECT 1; END;"],
 ['index on the wrong keys','DROP INDEX event_publication_by_type; CREATE INDEX event_publication_by_type ON event_publication (id);'],
]){
 const file=copyOf(seeded);exec(file,statement);
 await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(file)}),error=>error.code==='event_publication_schema_invalid',label);
}
for(const [label,statement] of [
 ['a view under the table name',"CREATE VIEW event_publication AS SELECT 1 AS seq;"],
 ['the index name on another table',"CREATE INDEX event_publication_by_type ON letterboxd_slot (due_at);"],
]){
 const file=copyOf(v56);exec(file,statement);
 await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(file)}),error=>error.code==='event_publication_schema_invalid',label);
}
const weak=copyOf(seeded);
exec(weak,`DROP TABLE event_publication;
CREATE TABLE event_publication (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT NOT NULL,
 type TEXT NOT NULL,
 occurred_at TEXT NOT NULL CHECK (length(occurred_at) = 24),
 published_at TEXT NOT NULL CHECK (length(published_at) = 24),
 payload_key TEXT NOT NULL
) STRICT;
CREATE INDEX event_publication_by_type ON event_publication (type, seq);
CREATE TRIGGER event_publication_insert_conflict BEFORE INSERT ON event_publication FOR EACH ROW BEGIN SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_publication WHERE id = NEW.id); SELECT RAISE(ABORT, 'event_publication_seq_taken') WHERE NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM event_publication WHERE seq = NEW.seq); END;
CREATE TRIGGER event_publication_no_update BEFORE UPDATE ON event_publication BEGIN SELECT RAISE(ABORT, 'event_publication_immutable'); END;
CREATE TRIGGER event_publication_no_delete BEFORE DELETE ON event_publication BEGIN SELECT RAISE(ABORT, 'event_publication_no_delete'); END;`);
await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(weak)}),error=>error.code==='event_publication_schema_invalid','length-only checks are not the publication table');
const reshape=(file,table,clause)=>{
 const triggers=sql(file,"SELECT sql FROM sqlite_master WHERE type='trigger' AND tbl_name='"+table+"' AND sql IS NOT NULL");
 const ddl=sql(file,"SELECT sql FROM sqlite_master WHERE type='table' AND name='"+table+"'")[0].sql;
 const cols=sql(file,"SELECT name FROM pragma_table_info('"+table+"')").map(row=>row.name).join(',');
 exec(file,'PRAGMA foreign_keys=OFF;\n'
  +sql(file,"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='"+table+"'").map(row=>'DROP TRIGGER '+row.name+';').join('\n')
  +'\nALTER TABLE '+table+' RENAME TO '+table+'_kept;\n'
  +ddl.replace('pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2)',clause)+';\n'
  +'INSERT INTO '+table+' ('+cols+') SELECT '+cols+' FROM '+table+'_kept;\n'
  +'DROP TABLE '+table+'_kept;\n'
  +triggers.map(row=>row.sql+';').join('\n'));
};
const withDefault=copyOf(seeded);
reshape(withDefault,'letterboxd_slot','pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2) DEFAULT 2');
assert.equal(String(sql(withDefault,"SELECT dflt_value FROM pragma_table_info('letterboxd_slot') WHERE name='pub_mode'")[0].dflt_value),'2');
exec(withDefault,"INSERT INTO letterboxd_slot (slot_key,due_at,series,instance_id,epoch,status,phase,budget_consecutive,budget_total,updated_at,revision,write_id) VALUES ('2026-11-29T1900','2026-11-29T19:00:00.000Z',0,'inst',1,'claimed','starting',0,0,'"+AT+"',1,'w2')");
assert.equal(sql(withDefault,"SELECT pub_mode AS mode FROM letterboxd_slot WHERE slot_key='2026-11-29T1900'")[0].mode,2,'an omitted column would admit mode 2');
await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(withDefault)}),error=>error.code==='event_publication_schema_invalid','a DEFAULT 2 carrier is not active');
const wrongType=copyOf(seeded);
reshape(wrongType,'catalog_enrichment_tick',"pub_mode TEXT CHECK (pub_mode IS NULL OR pub_mode = '2')");
assert.equal(sql(wrongType,"SELECT type FROM pragma_table_info('catalog_enrichment_tick') WHERE name='pub_mode'")[0].type,'TEXT');
await assert.rejects(()=>Publication.readPublicationSchema({DB:d1Standin(wrongType)}),error=>error.code==='event_publication_schema_invalid','a TEXT pub_mode is not active');
await assert.rejects(()=>Publication.readPublicationSchema({DB:{prepare(){throw new Error('down');}}}),error=>error.code==='event_publication_schema_unreadable');
assert.equal(Publication.publicationSchemaVerdict({contract_rows:0,version_type:'integer',version:56,reserved:0}),'invalid','a missing contract is not absence');

const clock=sql(seeded,"SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS now")[0].now;
const first=await Publication.recordPublication(env,{id:'epg-1',type:'epg',occurredAt:'2026-11-29T12:26:58Z',payloadKey:'events/pub/epg-1.json'});
assert.equal(first.occurred_at,'2026-11-29T12:26:58.000Z','seconds-only event time is stored at millisecond precision');
assert.equal(first.published_at.length,24);
assert.ok(first.published_at>=clock.slice(0,19),'published_at is the database clock, not a caller bind');
const again=await Publication.recordPublication(env,{id:'epg-1',type:'epg',occurredAt:AT,payloadKey:'events/pub/epg-1.json'});
assert.deepEqual(again,first,'a repeat reads the first row');
const lostDb=d1Standin(seeded);
let lost=false;
const losing={DB:{prepare(text){const statement=lostDb.prepare(text);return {bind(...args){const bound=statement.bind(...args);return {run:()=>bound.run(),async first(){if(!lost&&text.startsWith('SELECT seq')){lost=true;throw new Error('reply lost');}return bound.first();}};}};}}};
await assert.rejects(()=>Publication.recordPublication(losing,{id:'epg-2',type:'epg',occurredAt:AT,payloadKey:'events/pub/epg-2.json'}));
const recovered=await Publication.recordPublication(env,{id:'epg-2',type:'epg',occurredAt:AT,payloadKey:'events/pub/epg-2.json'});
assert.equal(sql(seeded,"SELECT COUNT(*) AS n FROM event_publication WHERE id='epg-2'")[0].n,1);
assert.equal(recovered.seq,sql(seeded,"SELECT seq FROM event_publication WHERE id='epg-2'")[0].seq);
assert.ok(recovered.published_at>=first.published_at);
exec(seeded,"INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('head','epg','"+AT+"','2099-01-01T00:00:00.000Z','events/pub/head.json')");
const behind=await Publication.recordPublication(env,{id:'epg-3',type:'watchlist',occurredAt:AT,payloadKey:'events/pub/epg-3.json'});
assert.equal(behind.published_at,'2099-01-01T00:00:00.000Z','a statement clock behind the head does not sort earlier');
const tied=await Publication.recordPublication(env,{id:'epg-4',type:'watchlist',occurredAt:AT,payloadKey:'events/pub/epg-4.json'});
assert.equal(tied.published_at,behind.published_at);
assert.ok(tied.seq>behind.seq);
await assert.rejects(()=>Publication.recordPublication(env,{id:'bad-time',type:'epg',occurredAt:'not-a-time',payloadKey:'events/pub/bad-time.json'}),error=>error.code==='event_publication_not_read_back');
const plan=exec(seeded,"EXPLAIN QUERY PLAN SELECT seq FROM event_publication WHERE type='watchlist' ORDER BY seq DESC LIMIT 100;");
assert.match(plan,/event_publication_by_type/);
assert.notEqual(run(seeded,"UPDATE event_publication SET type='ratings' WHERE id='epg-1';").status,0);
assert.notEqual(run(seeded,"DELETE FROM event_publication;").status,0);
assert.notEqual(run(seeded,"UPDATE letterboxd_slot SET pub_mode=2 WHERE slot_key='2026-11-29T1800';").status,0,'legacy NULL stays NULL');
const beforeReplace=sql(seeded,"SELECT * FROM event_publication WHERE id='epg-1'")[0];
assert.equal(run(seeded,"PRAGMA recursive_triggers=OFF; INSERT OR REPLACE INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('epg-1','ratings','"+AT+"','2099-06-01T00:00:00.000Z','events/pub/epg-1.json');").status,0);
assert.deepEqual(sql(seeded,"SELECT * FROM event_publication WHERE id='epg-1'")[0],beforeReplace,'REPLACE by id keeps the original row');
assert.notEqual(run(seeded,"PRAGMA recursive_triggers=OFF; INSERT OR REPLACE INTO event_publication (seq,id,type,occurred_at,published_at,payload_key) VALUES ("+beforeReplace.seq+",'other','epg','"+AT+"','2099-06-01T00:00:00.000Z','events/pub/other.json');").status,0);
assert.deepEqual(sql(seeded,"SELECT * FROM event_publication WHERE seq="+beforeReplace.seq)[0],beforeReplace,'REPLACE by seq keeps the original row');

const atomic=copyOf(seeded);
const rolled=run(atomic,`BEGIN;
INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('gone','epg','${AT}','${AT}','events/pub/gone.json');
INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('bad','NOT A TYPE','${AT}','${AT}','events/pub/bad.json');
COMMIT;`);
assert.notEqual(rolled.status,0);
assert.equal(sql(atomic,"SELECT COUNT(*) AS n FROM event_publication WHERE id='gone'")[0].n,0,'a failed batch keeps no row');

assert.ok(fs.readFileSync('build.mjs','utf8').includes('event-publication.js'),'the reader and the probe are in the Worker bundle');
console.log('AIR-714 migration 0057: schema, probe absent/invalid/unreadable, monotone insert, legacy NULL');
