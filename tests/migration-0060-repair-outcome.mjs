import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-709 / ADR 0228 decision 17: inert migration 0060. Offline sqlite only. Nothing here is applied to production.
import {holdNames,holdRead} from './on-hold-chain.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {sqliteSync} from './sqlite-session.mjs';
import {outcomeEvent, readOutcomeSchema} from '../src/canonical-producer-events.js';
import {d1Standin} from './d1-standin.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air709-'));
const names=holdNames();
const M60=holdRead('0060_canonical_producer_repair_outcome.sql');
assert.equal(names[names.indexOf('0060_canonical_producer_repair_outcome.sql')-1],'0059_watchlist_discovery_ack.sql','0060 follows the acknowledgement migration, and is not assumed to be the last file');
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const trySql=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const chain=upTo=>names.filter(name=>name<=upTo).map(name=>holdRead(name)).join('\n');
const AT='2026-11-25T08:00:00.000Z';
const H='a'.repeat(64);
const v57=path.join(root,'v57.sqlite');
sqlite(v57,chain('0057_event_publication.sql'));
assert.notEqual(trySql(v57,M60).status,0,'version 57 is refused');
assert.equal(rows(v57,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='canonical_producer_outcome_v60'")[0].n,0);

const base=path.join(root,'v59.sqlite');
sqlite(base,chain('0059_watchlist_discovery_ack.sql'));
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,59);
assert.equal(rows(base,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='watchlist_discovery_ack'")[0].n,1);
sqlite(base,`
UPDATE film_person_baseline SET state='loading', reference='t' WHERE id=1;
UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1;
UPDATE film_person_authority SET mode='d1', generation=2, cutover='open' WHERE id=1;
INSERT INTO canonical_producer_run (origin,run_key,source_generation,plan_version,fingerprint,unit_count,pass_state,marker_generation,created_at,updated_at)
VALUES ('epg','epg:run-p:10','run-p:10',1,'${H}',1,'passing',2,'${AT}','${AT}');
INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,pass_no,unit_count,n_applied,n_noop,n_kept,n_failed,open_at_completion,run_created_at,state,attempts,next_attempt_at,created_at,pub_mode)
VALUES ('canonical_producer-runp-g10-passed','run-p',10,'passed',1,'${AT}',1,1,1,1,0,0,0,0,'${AT}','pending',0,'${AT}','${AT}',NULL);
INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,stopped_by,recovery_class,recovery,state,attempts,next_attempt_at,created_at,pub_mode)
VALUES ('canonical_producer-runp-e1-stopped','run-p',10,'stopped',1,'${AT}',0,'producer_identity_unresolved','fail_closed','owner','pending',0,'${AT}','${AT}',2);
UPDATE canonical_producer_outcome SET state='delivered', delivered_at='${AT}', attempts=1 WHERE id='canonical_producer-runp-e1-stopped';
INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at)
VALUES ('epg','epg:run-p:10',1,'film_identity','src-1','${H}','${H}','open','unit','producer_identity_unresolved',1,'${AT}','${AT}','${AT}');
UPDATE canonical_producer_unit_result SET state='settled', next_attempt_at=NULL, settled_by='prerequisite_resolved', settled_at='${AT}', attempts=2, updated_at='${AT}'
WHERE unit_id='src-1';
INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at)
VALUES ('epg','epg:run-p:10',1,'film_facts','src-2','${H}','${H}','open','unit','left_plan',1,'${AT}','${AT}','${AT}');
UPDATE canonical_producer_unit_result SET state='superseded', next_attempt_at=NULL, settled_by='rollover', settled_at='${AT}', attempts=2, updated_at='${AT}'
WHERE unit_id='src-2';
INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at)
VALUES ('epg','epg:run-p:10',1,'film_identity','src-3','${H}','${H}','open','unit','prerequisite_resolved',1,'${AT}','${AT}','${AT}');
UPDATE canonical_producer_unit_result SET state='settled', next_attempt_at=NULL, settled_by='applied', settled_at='${AT}', attempts=2, updated_at='${AT}'
WHERE unit_id='src-3';
`);
const dropNew=row=>{const copy={...row};delete copy.n_recovered_sources;delete copy.n_recovered_films;delete copy.n_remaining_sources;delete copy.n_remaining_child_blocked;delete copy.n_coverage_open;delete copy.resolved_target;delete copy.repair_outcome_id;return copy;};
const beforeOut=rows(base,'SELECT * FROM canonical_producer_outcome ORDER BY id').map(dropNew);
const beforeUnit=rows(base,'SELECT * FROM canonical_producer_unit_result ORDER BY unit_id').map(dropNew);
const injected=path.join(root,'injected.sqlite');
fs.copyFileSync(base,injected);
const broken=trySql(injected,'BEGIN;\n'+M60+"\nINSERT INTO schema_contract (id, version, note) VALUES (0, 0, 'boom');\nCOMMIT;");
assert.notEqual(broken.status,0,'an injected failure aborts the migration batch');
assert.equal(rows(injected,'SELECT version FROM schema_contract WHERE id=1')[0].version,59,'the failed migration batch leaves schema 59');
assert.equal(rows(injected,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='watchlist_discovery_ack'")[0].n,1,'the failed batch leaves the predecessor acknowledgement');
assert.equal(rows(injected,"SELECT COUNT(*) AS n FROM pragma_table_info('canonical_producer_unit_result') WHERE name='repair_outcome_id'")[0].n,0,'the failed batch adds no column');
sqlite(base,M60);
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,60);
assert.equal(rows(base,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack")[0].n,0,'the acknowledgement stays empty');
assert.equal(rows(base,"SELECT COUNT(*) AS n FROM watchlist_discovery_watermark")[0].n,0,'the watermark stays empty');
assert.deepEqual(rows(base,'SELECT * FROM canonical_producer_outcome ORDER BY id').map(dropNew),beforeOut,'every historical outcome column, including pub_mode and delivery, is unchanged');
assert.ok(rows(base,'SELECT * FROM canonical_producer_outcome').every(row=>row.n_recovered_sources===null&&row.n_recovered_films===null&&row.n_remaining_sources===null&&row.n_remaining_child_blocked===null&&row.n_coverage_open===null));
assert.equal(rows(base,"SELECT pub_mode FROM canonical_producer_outcome WHERE id='canonical_producer-runp-e1-stopped'")[0].pub_mode,2);
assert.deepEqual(rows(base,'SELECT * FROM canonical_producer_unit_result ORDER BY unit_id').map(dropNew),beforeUnit);
assert.ok(rows(base,'SELECT resolved_target, repair_outcome_id FROM canonical_producer_unit_result').every(row=>row.resolved_target===null&&row.repair_outcome_id===null));
assert.equal(rows(base,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='canonical_producer_outcome_pending'")[0].n,1);
for(const name of ['canonical_producer_outcome_no_delete','canonical_producer_outcome_immutable','canonical_producer_outcome_delivery','pub_mode_frozen_producer_outcome','canonical_producer_unit_result_transition','canonical_producer_unit_result_repair_insert','canonical_producer_unit_result_repair_live']){
 assert.equal(rows(base,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name='"+name+"'")[0].n,1,name);
}
assert.notEqual(trySql(base,M60).status,0,'a second apply is refused');
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,60);

const bad=trySql(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-runp-e4-repaired','run-p',10,'repaired',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"')");
assert.notEqual(bad.status,0,'repaired without the five counters is refused');
const stray=trySql(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources) VALUES ('canonical_producer-runp-g10-passed2','run-p',10,'passed',1,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',1)");
assert.notEqual(stray.status,0,'a non-repaired row cannot carry a counter');
sqlite(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources,n_recovered_films,n_remaining_sources,n_remaining_child_blocked,n_coverage_open) VALUES ('canonical_producer-runp-e4-repaired','run-p',10,'repaired',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',1,1,0,0,2)");
assert.match(trySql(base,"UPDATE canonical_producer_outcome SET n_recovered_sources=9 WHERE id='canonical_producer-runp-e4-repaired'").stderr,/canonical_producer_outcome_immutable/);
assert.match(trySql(base,"DELETE FROM canonical_producer_outcome").stderr,/canonical_producer_outcome_delete/);

const mark=(id,unit='src-1')=>"UPDATE canonical_producer_unit_result SET repair_outcome_id='"+id+"' WHERE unit_id='"+unit+"'";
assert.match(trySql(base,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at,repair_outcome_id) VALUES ('epg','epg:run-p:10',1,'film_identity','src-born','"+H+"','"+H+"','open','unit','producer_identity_unresolved',1,'"+AT+"','"+AT+"','"+AT+"','canonical_producer-runp-e4-repaired')").stderr,/canonical_producer_result_repair/,'a row cannot be born marked');
sqlite(base,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,next_attempt_at,created_at,updated_at) VALUES ('epg','epg:run-p:10',1,'film_identity','src-live','"+H+"','"+H+"','open','unit','producer_identity_unresolved',1,'"+AT+"','"+AT+"','"+AT+"')");
assert.match(trySql(base,"UPDATE canonical_producer_unit_result SET repair_outcome_id='canonical_producer-runp-e4-repaired' WHERE unit_id='src-live'").stderr,/canonical_producer_result_repair/,'a live row cannot be marked');
assert.match(trySql(base,"UPDATE canonical_producer_unit_result SET attempts=attempts WHERE unit_id='src-1'").stderr,/canonical_producer_result_terminal/,'a terminal no-op stays forbidden');
assert.match(trySql(base,mark('canonical_producer-runp-g10-passed')).stderr,/canonical_producer_result_terminal/,'a passed outcome is not a repair marker');
assert.match(trySql(base,mark('canonical_producer-runp-e4-repaired','src-3')).stderr,/canonical_producer_result_terminal/,'settled_by applied is not the repair settlement, even when the code says prerequisite_resolved');
sqlite(base,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources,n_recovered_films,n_remaining_sources,n_remaining_child_blocked,n_coverage_open) VALUES ('canonical_producer-other-e4-repaired','other',10,'repaired',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',1,1,0,0,0),('canonical_producer-runp-e9-repaired','run-p',9,'repaired',4,'"+AT+"',0,'pending',0,'"+AT+"','"+AT+"',1,1,0,0,0)");
assert.match(trySql(base,mark('canonical_producer-other-e4-repaired')).stderr,/canonical_producer_result_terminal/,'another programme is refused');
assert.match(trySql(base,mark('canonical_producer-runp-e9-repaired')).stderr,/canonical_producer_result_terminal/,'another generation is refused');
assert.match(trySql(base,"UPDATE canonical_producer_unit_result SET repair_outcome_id='canonical_producer-runp-e4-repaired' WHERE unit_id='src-2'").stderr,/canonical_producer_result_terminal/,'a superseded row stays terminal');
const rolled=path.join(root,'rolled.sqlite');
fs.copyFileSync(base,rolled);
const markerBatch=trySql(rolled,"BEGIN;\n"+mark('canonical_producer-runp-e4-repaired')+";\nINSERT INTO schema_contract (id,version,note) VALUES (0,0,'boom');\nCOMMIT;");
assert.notEqual(markerBatch.status,0,'a failed marker batch aborts');
assert.equal(rows(rolled,"SELECT repair_outcome_id FROM canonical_producer_unit_result WHERE unit_id='src-1'")[0].repair_outcome_id,null,'the failed marker batch leaves the marker unset');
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
console.log('migration-0060-repair-outcome: historical rows survive, the new checks and the write-once marker hold, and the reader floor accepts both schemas');
