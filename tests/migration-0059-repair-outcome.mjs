// AIR-709 / ADR 0228 decision 17: inert migration 0059. Offline sqlite only. Nothing here is applied to production.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {sqliteSync} from './sqlite-session.mjs';
import {outcomeEvent, readOutcomeSchema} from '../src/canonical-producer-events.js';
import {d1Standin} from './d1-standin.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air709-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const M59=fs.readFileSync('migrations/0059_canonical_producer_repair_outcome.sql','utf8');
assert.equal(names.at(-1),'0059_canonical_producer_repair_outcome.sql');
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const trySql=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const chain=upTo=>names.filter(name=>name<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const AT='2026-11-25T08:00:00.000Z';
const H='a'.repeat(64);
const v57=path.join(root,'v57.sqlite');
sqlite(v57,chain('0057_event_publication.sql'));
assert.notEqual(trySql(v57,M59).status,0,'version 57 is refused');
assert.equal(rows(v57,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='canonical_producer_outcome_v59'")[0].n,0);

const base=path.join(root,'v58.sqlite');
sqlite(base,chain('0058_watchlist_discovery_handoff.sql'));
sqlite(base,`
UPDATE film_person_baseline SET state='loading', reference='t' WHERE id=1;
UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1;
UPDATE film_person_authority SET mode='d1', generation=2, cutover='open' WHERE id=1;
INSERT INTO canonical_producer_run (origin,run_key,source_generation,plan_version,fingerprint,unit_count,pass_state,marker_generation,created_at,updated_at)
VALUES ('epg','run-p:10','run-p:10',1,'${H}',1,'passing',2,'${AT}','${AT}');
INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,pass_no,unit_count,n_applied,n_noop,n_kept,n_failed,open_at_completion,run_created_at,state,attempts,next_attempt_at,created_at)
VALUES ('canonical_producer-runp-g10-passed','run-p',10,'passed',1,'${AT}',1,1,1,1,0,0,0,0,'${AT}','pending',0,'${AT}','${AT}');
INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,stopped_by,recovery_class,recovery,state,attempts,next_attempt_at,created_at)
VALUES ('canonical_producer-runp-e1-stopped','run-p',10,'stopped',1,'${AT}',0,'producer_identity_unresolved','fail_closed','owner','pending',0,'${AT}','${AT}');
UPDATE canonical_producer_outcome SET state='delivered', delivered_at='${AT}', attempts=1 WHERE id='canonical_producer-runp-e1-stopped';
INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at)
VALUES ('epg','run-p:10',1,'film_identity','src-1','${H}','${H}','open','unit','prerequisite_resolved',1,'${AT}','${AT}','${AT}');
UPDATE canonical_producer_unit_result SET state='settled', next_attempt_at=NULL, settled_by='repair', settled_at='${AT}', attempts=2, updated_at='${AT}'
WHERE unit_id='src-1';
INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at)
VALUES ('epg','run-p:10',1,'film_facts','src-2','${H}','${H}','open','unit','left_plan',1,'${AT}','${AT}','${AT}');
UPDATE canonical_producer_unit_result SET state='superseded', next_attempt_at=NULL, settled_by='rollover', settled_at='${AT}', attempts=2, updated_at='${AT}'
WHERE unit_id='src-2';
`);
const beforeOut=rows(base,'SELECT id,outcome,state,attempts,delivered_at,pub_mode FROM canonical_producer_outcome ORDER BY id');
const beforeUnit=rows(base,'SELECT unit_id,state,code,attempts FROM canonical_producer_unit_result ORDER BY unit_id');
sqlite(base,M59);
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,59);
assert.deepEqual(rows(base,'SELECT id,outcome,state,attempts,delivered_at,pub_mode FROM canonical_producer_outcome ORDER BY id'),beforeOut);
assert.deepEqual(rows(base,'SELECT n_recovered_sources,n_recovered_films,n_remaining_sources,n_remaining_child_blocked,n_coverage_open FROM canonical_producer_outcome'),[{n_recovered_sources:null,n_recovered_films:null,n_remaining_sources:null,n_remaining_child_blocked:null,n_coverage_open:null},{n_recovered_sources:null,n_recovered_films:null,n_remaining_sources:null,n_remaining_child_blocked:null,n_coverage_open:null}]);
assert.deepEqual(rows(base,'SELECT unit_id,state,code,attempts,resolved_target,repair_outcome_id FROM canonical_producer_unit_result ORDER BY unit_id'),beforeUnit.map(row=>({...row,resolved_target:null,repair_outcome_id:null})));
assert.equal(rows(base,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='canonical_producer_outcome_pending'")[0].n,1);
for(const name of ['canonical_producer_outcome_no_delete','canonical_producer_outcome_immutable','canonical_producer_outcome_delivery','pub_mode_frozen_producer_outcome','canonical_producer_unit_result_transition']){
 assert.equal(rows(base,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name='"+name+"'")[0].n,1,name);
}
assert.notEqual(trySql(base,M59).status,0,'a second apply is refused');
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,59);

const bad=trySql(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-runp-e4-repaired','run-p',10,'repaired',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"')");
assert.notEqual(bad.status,0,'repaired without the five counters is refused');
const stray=trySql(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources) VALUES ('canonical_producer-runp-g10-passed2','run-p',10,'passed',1,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',1)");
assert.notEqual(stray.status,0,'a non-repaired row cannot carry a counter');
sqlite(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources,n_recovered_films,n_remaining_sources,n_remaining_child_blocked,n_coverage_open) VALUES ('canonical_producer-runp-e4-repaired','run-p',10,'repaired',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',1,1,0,0,2)");
assert.match(trySql(base,"UPDATE canonical_producer_outcome SET n_recovered_sources=9 WHERE id='canonical_producer-runp-e4-repaired'").stderr,/canonical_producer_outcome_immutable/);
assert.match(trySql(base,"DELETE FROM canonical_producer_outcome").stderr,/canonical_producer_outcome_delete/);

const mark=(id)=>"UPDATE canonical_producer_unit_result SET repair_outcome_id='"+id+"' WHERE unit_id='src-1'";
assert.match(trySql(base,"UPDATE canonical_producer_unit_result SET attempts=attempts WHERE unit_id='src-1'").stderr,/canonical_producer_result_terminal/,'a terminal no-op stays forbidden');
assert.match(trySql(base,mark('canonical_producer-runp-g10-passed')).stderr,/canonical_producer_result_terminal/,'a passed outcome is not a repair marker');
sqlite(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources,n_recovered_films,n_remaining_sources,n_remaining_child_blocked,n_coverage_open) VALUES ('canonical_producer-other-e4-repaired','other',10,'repaired',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',1,1,0,0,0)");
assert.match(trySql(base,mark('canonical_producer-other-e4-repaired')).stderr,/canonical_producer_result_terminal/,'another run is refused');
assert.match(trySql(base,"UPDATE canonical_producer_unit_result SET repair_outcome_id='canonical_producer-runp-e4-repaired' WHERE unit_id='src-2'").stderr,/canonical_producer_result_terminal/,'a superseded row stays terminal');
const rolled=path.join(root,'rolled.sqlite');
fs.copyFileSync(base,rolled);
const batch=trySql(rolled,"BEGIN;\n"+mark('canonical_producer-runp-e4-repaired')+";\nINSERT INTO schema_contract (id,version,note) VALUES (0,0,'boom');\nCOMMIT;");
assert.notEqual(batch.status,0);
assert.equal(rows(rolled,"SELECT repair_outcome_id FROM canonical_producer_unit_result WHERE unit_id='src-1'")[0].repair_outcome_id,null,'a failed batch leaves the marker unset');
sqlite(base,mark('canonical_producer-runp-e4-repaired'));
assert.equal(rows(base,"SELECT repair_outcome_id FROM canonical_producer_unit_result WHERE unit_id='src-1'")[0].repair_outcome_id,'canonical_producer-runp-e4-repaired');
assert.match(trySql(base,mark('canonical_producer-runp-e4-repaired')).stderr,/canonical_producer_result_terminal/,'the marker is write-once');
assert.match(trySql(base,"UPDATE canonical_producer_unit_result SET resolved_target='film:1', repair_outcome_id='canonical_producer-runp-e4-repaired' WHERE unit_id='src-1'").stderr,/canonical_producer_result_terminal/);

const freshOld=path.join(root,'fresh57.sqlite');
sqlite(freshOld,chain('0057_event_publication.sql'));
sqlite(freshOld,"UPDATE film_person_baseline SET state='loading', reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1', generation=2, cutover='open' WHERE id=1;");
sqlite(freshOld,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-runp-g10-passed','run-p',10,'passed',1,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"')");
const legacy=rows(freshOld,'SELECT * FROM canonical_producer_outcome')[0];
const legacyEvent=outcomeEvent(legacy);
assert.equal(legacyEvent.outcome,'passed');
assert.equal(legacyEvent.recoveredSources,undefined);
const repaired=rows(base,"SELECT * FROM canonical_producer_outcome WHERE outcome='repaired' AND programme_run_id='run-p'")[0];
const repairedEvent=outcomeEvent(repaired);
assert.equal(repairedEvent.recoveredSources,1);
assert.equal(repairedEvent.coverageOpen,2);
assert.equal(await readOutcomeSchema({DB:d1Standin(freshOld)}),'active');
assert.equal(await readOutcomeSchema({DB:d1Standin(base)}),'active');
console.log('migration-0059-repair-outcome: historical rows survive, the new checks and the write-once marker hold, and the reader floor accepts both schemas');
