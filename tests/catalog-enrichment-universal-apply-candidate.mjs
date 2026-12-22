import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-813 (ADR 0244 decisions 4, 8 and 9; D5c numbered package, provisional): the ACTUAL numbered
// migration migrations/0071_catalog_enrichment_universal.sql (predecessor v70; provisional number
// pending schema delivery Controller admission and the exact owner L3 GO; runbook
// docs/runbooks/catalog-enrichment-universal-apply.md). The staged AIR-811 carrier has moved into
// this numbered file: its 13 DDL statements are carried verbatim, with ONE predecessor adaptation
// the card requires — the rebuilt inbox kind CHECK is the union with the two Person kinds 0065
// added (`person_admitted`, `person_changed`), which the staged file predated. Nothing here applies
// to production or enables the universal consumer: scratch SQLite only, the flag stays off and the
// catch-up table stays empty. Admission to main and the apply remain gated; if the predecessor
// moves, guard, bump and pins are recomputed and re-reviewed.
// Proves over the real predecessor chain (0001..0069, built to the predecessor explicitly so a later
// unrelated numbered migration cannot break this fixed worked example) with populated Film and
// Person fixtures: wrong-predecessor, duplicate and taken-shape failures refuse atomically and
// leave the logical snapshot (`.dump`) unchanged; a clean apply preserves every inbox row (both
// Film and Person kinds), scope/member/state rows and the control row, changes exactly the three
// expected object definitions and adds exactly the four expected objects; after it the Film-insert
// carrier, the Person emitters and a Film emitter all write into the rebuilt inbox, the flag reads
// off, the replaced scope-disabled trigger follows the flag, and `readUniversal` sees the applied
// schema as present-but-off. The measured rebuild cost at volume is recorded (log line, no time
// assertion); no write-count ceiling is derived from it (Workers Paid baseline).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as S from '../src/catalog-enrichment-store.js';

const NUMBERED = fs.readFileSync('migrations/0071_catalog_enrichment_universal.sql', 'utf8');
// Pinned bytes of the provisional numbered file (8063 bytes at package preparation). A change here
// invalidates the operator pins together; re-prove and re-pin.
const NUMBERED_SHA256 = '44cf15968ffcf71a6f40ea11ac2fd96cc75ffdf7afe0b06505ecceddf5fe96d1';
assert.equal(crypto.createHash('sha256').update(NUMBERED).digest('hex'), NUMBERED_SHA256, 'numbered bytes are the pinned package bytes');
assert.equal(fs.existsSync('migrations/staged/catalog-enrichment-universal.sql'), false, 'the staged carrier moved into the numbered migration');
const PREDECESSOR = 70;
const CANDIDATE_VERSION = 71;
const candidateSql = () => NUMBERED;
// The DDL is the reviewed AIR-811 carrier verbatim except the predecessor-mandated kind union.
assert.match(NUMBERED, /kind IN \('admitted', 'anchor_changed', 'source_changed', 'protection_released', 'person_admitted', 'person_changed', 'present'\)/, 'the rebuilt inbox CHECK is the union of the 0065 Person kinds and present');
assert.match(NUMBERED, /version = 70/, 'candidate predecessor is the actual v70 at package preparation');
assert.match(NUMBERED, /SET version = 71/, 'candidate bumps exactly to v71');

const runText = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const execText = (file, text) => { const r = runText(file, text); if (r.status !== 0) throw new Error(String(r.stderr)); };
const candidateOutcome = (file, text = candidateSql()) => runText(file, 'BEGIN IMMEDIATE;\n' + text + '\nCOMMIT;\n');
const applyCandidate = (file, text = candidateSql()) => { const r = candidateOutcome(file, text); if (r.status !== 0) throw new Error(String(r.stderr)); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(String(r.stderr)); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const inventory = file => new Map(sql(file, "SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").map(row => [row.name, row]));
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const refuseCandidate = (file, label, text) => { const before = dump(file); assert.notEqual(candidateOutcome(file, text).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

const T = '2026-12-05T10:00:00.000Z';
const FUTURE = '2027-03-01T00:00:00.000Z';
const SIGNAL_COLUMNS = 'kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at';
// A populated predecessor: two Films, one Person, an activated rated scope and the person scope,
// a held-out inbox row of EVERY kind the predecessor admits (Film kinds, both Person kinds, three
// states), member/state rows and an active control row at generation 3.
const seedPopulated = file => execText(file, `
INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES
 ('film:tmdb:501',2,NULL,'Five O One','${T}'), ('film:lid:abc',2,NULL,'Abc','${T}');
INSERT INTO person (id, role_id, contract_version, updated_at) VALUES ('person:actor/mira','actor/mira',1,'${T}');
INSERT INTO catalog_enrichment_scope (scope, activated, enabled, cutoff_at, bootstrap_state, bootstrap_cursor, revision, updated_at) VALUES
 ('rated',1,1,NULL,'none',NULL,1,'${T}'), ('person',1,1,NULL,'none',NULL,1,'${T}');
INSERT INTO catalog_enrichment_control (id, state, generation, revision, updated_at, updated_by) VALUES (1,'active',3,2,'${T}','owner');
INSERT INTO catalog_enrichment_member (film_id, scope, admitted_at, signal_key) VALUES ('film:tmdb:501','rated','${T}','k1');
INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, reason, cohort, held, due_since, retry_at, updated_at, plan_epoch, film_json) VALUES
 ('film:tmdb:501','film','*',0,'active','check_anchors','live',0,'${T}',NULL,'${T}',0,NULL),
 ('film:tmdb:501','core','tmdb',0,'due',NULL,'live',0,'${T}',NULL,'${T}',0,NULL);
INSERT INTO person_enrichment_state (person_id, part, source, status, cohort, due_since, updated_at) VALUES
 ('person:actor/mira','name','tmdb','due','live','${T}','${T}');
DELETE FROM enrichment_signal;
INSERT INTO enrichment_signal (${SIGNAL_COLUMNS}) VALUES
 ('admitted','tmdb:501','rated','',3,1,'pending',NULL,'x','${T}',2,'e','${FUTURE}'),
 ('anchor_changed','film:tmdb:501','','',1,1,'consumed',NULL,'film_external_id','${T}',0,NULL,NULL),
 ('source_changed','film:tmdb:501','tmdb','core',2,0,'pending',NULL,'film_external_id','${T}',1,NULL,NULL),
 ('protection_released','film:tmdb:501','','metadata',1,0,'staged',NULL,'film_metadata','${T}',0,NULL,NULL),
 ('person_admitted','person:actor/mira','','',2,0,'pending',NULL,'person','${T}',3,'boom','${FUTURE}'),
 ('person_changed','person:actor/mira','','',4,4,'consumed',NULL,'person_merge','${T}',0,NULL,NULL);`);

const base = migrated(PREDECESSOR);
assert.equal(version(base), PREDECESSOR, 'scratch chain built to the predecessor v70; the staged file is not in the active chain');

// ---- A. Wrong predecessor, duplicate and taken shapes refuse atomically ----
const v69 = migrated(69);
assert.equal(version(v69), 69);
refuseCandidate(copyOf(v69), 'wrong predecessor (v69)');
const noContract = copyOf(base); execText(noContract, 'DELETE FROM schema_contract;');
refuseCandidate(noContract, 'missing contract row');
const columnTaken = copyOf(base); execText(columnTaken, 'ALTER TABLE catalog_enrichment_control ADD COLUMN universal_enabled INTEGER NOT NULL DEFAULT 0;');
refuseCandidate(columnTaken, 'taken universal_enabled column');
const catchupTaken = copyOf(base); execText(catchupTaken, 'CREATE TABLE catalog_enrichment_catchup (id INTEGER PRIMARY KEY);');
refuseCandidate(catchupTaken, 'taken catch-up table name');
const triggerTaken = copyOf(base); execText(triggerTaken, 'CREATE TRIGGER catalog_enrichment_film_present AFTER INSERT ON film BEGIN SELECT 1; END;');
refuseCandidate(triggerTaken, 'taken film-present trigger name');
const tableMissing = copyOf(base); execText(tableMissing, 'DROP TABLE person_enrichment_state;');
refuseCandidate(tableMissing, 'missing Person state table (the 0065 union predecessor)');
const triggerMissing = copyOf(base); execText(triggerMissing, 'DROP TRIGGER catalog_enrichment_scope_disabled;');
refuseCandidate(triggerMissing, 'missing scope-disabled trigger');

// A failure after the DDL inside the same transaction rolls the whole file back (batch atomicity).
const atomic = copyOf(base); seedPopulated(atomic);
refuseCandidate(atomic, 'mid-file failure', candidateSql() + "\nINSERT INTO table_that_does_not_exist VALUES (1);\n");
assert.equal(version(atomic), PREDECESSOR, 'the rolled-back apply does not move the version');
assert.equal(sql(atomic, "SELECT COUNT(*) AS n FROM pragma_table_info('catalog_enrichment_control') WHERE name='universal_enabled'")[0].n, 0, 'the rolled-back apply leaves no column');

// ---- B. A clean apply over populated Film+Person rows: exact object delta, full preservation ----
const populated = copyOf(base); seedPopulated(populated);
const signalsBefore = sql(populated, `SELECT ${SIGNAL_COLUMNS} FROM enrichment_signal ORDER BY kind, subject, source, part`);
const scopeBefore = sql(populated, 'SELECT * FROM catalog_enrichment_scope ORDER BY scope');
const memberBefore = sql(populated, 'SELECT * FROM catalog_enrichment_member ORDER BY film_id, scope');
const stateBefore = sql(populated, 'SELECT * FROM catalog_enrichment_state ORDER BY film_id, part, source');
const personStateBefore = sql(populated, 'SELECT * FROM person_enrichment_state ORDER BY person_id, part, source');
const controlBefore = sql(populated, 'SELECT id, state, generation, revision, updated_at, updated_by FROM catalog_enrichment_control');
const objectsBefore = inventory(populated);
applyCandidate(populated);
assert.equal(version(populated), CANDIDATE_VERSION, 'the candidate bumps the version exactly once');
assert.equal(sql(populated, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1, 'still one contract row');
const objectsAfter = inventory(populated);
const added = [...objectsAfter.keys()].filter(name => !objectsBefore.has(name)).sort();
const removed = [...objectsBefore.keys()].filter(name => !objectsAfter.has(name)).sort();
const changed = [...objectsAfter.keys()].filter(name => objectsBefore.has(name) && objectsBefore.get(name).sql !== objectsAfter.get(name).sql).sort();
assert.deepEqual(added, ['catalog_enrichment_catchup', 'catalog_enrichment_catchup_no_delete', 'catalog_enrichment_catchup_transition', 'catalog_enrichment_film_present'], 'only the catch-up control and the two carriers are new objects');
assert.deepEqual(removed, [], 'nothing was removed (the scratch copy never lands)');
assert.deepEqual(changed, ['catalog_enrichment_control', 'catalog_enrichment_scope_disabled', 'enrichment_signal'], 'only the control column, the inbox CHECK and the scope-disabled trigger changed definition');
assert.equal(objectsAfter.get('catalog_enrichment_film_present').tbl, 'film', 'the carrier trigger sits on film');
assert.equal(objectsAfter.get('catalog_enrichment_catchup_no_delete').tbl, 'catalog_enrichment_catchup', 'the catch-up guards sit on the catch-up table');
assert.deepEqual(sql(populated, `SELECT ${SIGNAL_COLUMNS} FROM enrichment_signal ORDER BY kind, subject, source, part`), signalsBefore, 'every inbox row survives the rebuild unchanged, Person kinds included');
assert.deepEqual(sql(populated, 'SELECT * FROM catalog_enrichment_scope ORDER BY scope'), scopeBefore, 'scope rows preserved (person scope included)');
assert.deepEqual(sql(populated, 'SELECT * FROM catalog_enrichment_member ORDER BY film_id, scope'), memberBefore, 'member rows preserved');
assert.deepEqual(sql(populated, 'SELECT * FROM catalog_enrichment_state ORDER BY film_id, part, source'), stateBefore, 'state rows preserved');
assert.deepEqual(sql(populated, 'SELECT * FROM person_enrichment_state ORDER BY person_id, part, source'), personStateBefore, 'Person state rows preserved');
assert.deepEqual(sql(populated, 'SELECT id, state, generation, revision, updated_at, updated_by FROM catalog_enrichment_control'), controlBefore, 'the control row is untouched by the column add');
assert.deepEqual(sql(populated, 'SELECT universal_enabled FROM catalog_enrichment_control'), [{universal_enabled: 0}], 'the flag defaults off on the existing control row');
assert.equal(sql(populated, 'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup')[0].n, 0, 'the catch-up table is created empty (its row is D6)');
assert.equal(sql(populated, "SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='present'")[0].n, 0, 'no present rows appear retroactively');
refuseCandidate(copyOf(populated), 'second apply');

// The rebuilt CHECK admits exactly the union: a bogus kind refuses, each union kind inserts.
execText(populated, `INSERT INTO enrichment_signal (kind, subject, source, part, version, state, armed_at) VALUES ('present','film:lid:abc','','',1,'pending','${T}'),('person_changed','person:actor/mira','tmdb','name',9,'pending','${T}');`);
assert.equal(sql(populated, "SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind IN ('present','person_changed') AND subject='person:actor/mira'")[0].n, 2, 'present and Person kinds both insert (the consumed person_changed row plus the new part row)');
const bogus = runText(populated, `INSERT INTO enrichment_signal (kind, subject, source, part, version, state, armed_at) VALUES ('bogus','x','','',1,'pending','${T}');`);
assert.notEqual(bogus.status, 0, 'a bogus kind is refused by the rebuilt CHECK');

// ---- C. After the apply: carrier, Person emitters and a Film emitter write into the rebuilt inbox ----
execText(populated, `INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb:777',2,NULL,'Seven','${T}');`);
assert.deepEqual(sql(populated, "SELECT kind, subject, source, part, version, acked_version, state, cause_ref FROM enrichment_signal WHERE kind='present' AND subject='film:tmdb:777'"),
  [{kind: 'present', subject: 'film:tmdb:777', source: '', part: '', version: 1, acked_version: 0, state: 'pending', cause_ref: 'film_insert'}], 'a Film inserted after the apply emits its pending present row in the same transaction');
execText(populated, `INSERT INTO person (id, role_id, contract_version, updated_at) VALUES ('person:director/nia','director/nia',1,'${T}');`);
assert.equal(sql(populated, "SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted' AND subject='person:director/nia' AND state='pending'")[0].n, 1, 'the 0065 Person-admitted emitter fires on the rebuilt inbox while the person scope is activated');
execText(populated, `INSERT INTO person_external_id (person_id, scheme, value, trusted, conflicting) VALUES ('person:actor/mira','tmdb','999',1,0);`);
assert.equal(sql(populated, "SELECT version, state FROM enrichment_signal WHERE kind='person_changed' AND subject='person:actor/mira' AND source='' AND part=''")[0].version, 5, 'the Person external-id emitter re-arms the coalesced person_changed row inside the rebuilt CHECK');
execText(populated, `INSERT INTO film_external_id VALUES ('film:tmdb:501','letterboxd','lbx-501',1,0,NULL);`);
assert.deepEqual(sql(populated, "SELECT version, state, cause_ref FROM enrichment_signal WHERE kind='anchor_changed' AND subject='film:tmdb:501'"),
  [{version: 2, state: 'pending', cause_ref: 'film_external_id'}], 'a pre-existing Film emitter still fires and re-arms on the rebuilt inbox');

// ---- D. The replaced scope-disabled trigger follows the flag; the capability reads present-but-off ----
const heldOf = () => Number(sql(populated, "SELECT MAX(held) AS h FROM catalog_enrichment_state WHERE film_id='film:tmdb:501'")[0].h);
execText(populated, "UPDATE catalog_enrichment_scope SET enabled=0, revision=revision+1 WHERE scope='rated';");
assert.equal(heldOf(), 1, 'flag off: disabling the last enabled scope holds the Film (legacy behaviour unchanged)');
execText(populated, "UPDATE catalog_enrichment_state SET held=0 WHERE film_id='film:tmdb:501';UPDATE catalog_enrichment_scope SET enabled=1, revision=revision+1 WHERE scope='rated';UPDATE catalog_enrichment_control SET universal_enabled=1, generation=generation+1, revision=revision+1;");
execText(populated, "UPDATE catalog_enrichment_scope SET enabled=0, revision=revision+1 WHERE scope='rated';");
assert.equal(heldOf(), 0, 'flag on: disabling the last enabled scope no longer holds the Film out of the universal due indexes');
assert.deepEqual(await S.readUniversal({DB: d1Standin(populated)}), {schema: 'present', enabled: true, state: 'active'}, 'the consumer capability reads the applied schema with the flag on');
execText(populated, 'UPDATE catalog_enrichment_control SET universal_enabled=0, generation=generation+1, revision=revision+1;');
assert.deepEqual(await S.readUniversal({DB: d1Standin(populated)}), {schema: 'present', enabled: false, state: 'active'}, 'flag off after the apply: present schema, legacy scoped behaviour');
const beforeUnapplied = copyOf(base); seedPopulated(beforeUnapplied);
assert.deepEqual(await S.readUniversal({DB: d1Standin(beforeUnapplied)}), {schema: 'absent', enabled: false}, 'the same populated predecessor without the file is the proven inert state');

// ---- E. Rebuild cost at volume: measured and logged, never asserted on a clock ----
const VOLUME_ROWS = 20000;
const volume = migrated(PREDECESSOR);
execText(volume, `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${VOLUME_ROWS})
INSERT INTO enrichment_signal (kind, subject, source, part, version, state, armed_at)
SELECT 'admitted','vol:'||n,'rated','',1,'pending','${T}' FROM seq;`);
const volumeStarted = Date.now();
applyCandidate(volume);
const volumeMs = Date.now() - volumeStarted;
assert.equal(version(volume), CANDIDATE_VERSION);
assert.equal(Number(sql(volume, 'SELECT COUNT(*) AS n FROM enrichment_signal')[0].n), VOLUME_ROWS, 'every volume inbox row is preserved through the rebuild');
console.log(JSON.stringify({air813CandidateCost: {inboxRows: VOLUME_ROWS, wholeCandidateMs: volumeMs}}));

console.log('catalog enrichment universal apply candidate (AIR-813): predecessor/duplicate/atomic refusals, populated Film+Person preservation, exact object delta, post-apply carrier and emitter behaviour, flag-following scope trigger, bounded readback, measured rebuild cost');
