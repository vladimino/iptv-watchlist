import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-794 (ADR 0240 decision 8, H1): the ACTUAL numbered migration migrations/0070_event_history_import.sql
// (predecessor v69 — 0069, AIR-850, applied first; number assigned in the shared schema queue and
// re-verified before admission). The AIR-793 staged carrier moved into this file: its structural
// guard and DDL statements are carried verbatim (the numbered header replaced the staged header
// comments), wrapped by the predecessor guard and the version bump. Nothing here applies to
// production, imports history or switches the Events authority: scratch SQLite only.
// Proves over the real predecessor chain (0001..0069, built to the predecessor explicitly so a later
// unrelated numbered migration cannot break this fixed worked example) with populated rows:
// wrong-predecessor, duplicate, partial-presence, taken-name, missing-table/contract and mid-file
// failures refuse atomically and leave the logical snapshot (`.dump`) unchanged; a clean apply bumps
// the version exactly once, adds exactly the four tables / four indexes / eight triggers (all empty,
// every new trigger on a new table only), leaves every pre-existing object definition and row
// byte-identical and the authority marker at r2/0, and old-table writes behave as before on the
// candidate schema. Scope: schema-level compatibility of the apply itself; reader/writer behaviour
// before and after a switch is owned by the AIR-793 suites and AIR-720, not re-proven here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const NUMBERED = fs.readFileSync('migrations/0070_event_history_import.sql', 'utf8');
// Pinned bytes of the numbered file (blob b68370f0083dd19eaf559aedeb1521509fe9dcd2 at package
// preparation; the guard/DDL body is the reviewed AIR-793 staged blob 16b4162d verbatim). A change
// here invalidates the operator pins together; re-prove and re-pin.
const NUMBERED_SHA256 = 'b370b067653c1c5be15b7a5a59066850a8f6b10904e084d33ae69a405e3849fe';
assert.equal(crypto.createHash('sha256').update(NUMBERED).digest('hex'), NUMBERED_SHA256, 'numbered bytes are the pinned package bytes');
assert.equal(fs.existsSync('migrations/staged/event-history-import.sql'), false, 'the staged copy moved into the numbered migration');
const PREDECESSOR = 69;
const CANDIDATE_VERSION = 70;
const candidateSql = () => NUMBERED;
// The predecessor guard and bump wrap the verbatim carrier: the operator validator in
// tests/d1-migration-window-v69.mjs pins the guard/bump shape and the statement count.
assert.ok(NUMBERED.includes("AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 69)"), 'predecessor guard pins v69');
assert.ok(NUMBERED.includes("WHERE id = 1 AND version = 69;"), 'version bump is gated on the predecessor');
assert.ok(NUMBERED.includes("(SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('film', 'event_record', 'event_ref', 'event_source', 'event_legacy_key', 'event_assert', 'event_authority', 'event_authority_assert', 'event_publication', 'film_prediction_pointer')) = 10"), 'the structural guard is carried verbatim');

const runText = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const execText = (file, text) => { const r = runText(file, text); if (r.status !== 0) throw new Error(String(r.stderr)); };
// One transaction mirrors the D1 batch atomicity the production operator relies on: a refused or
// failed file rolls back whole, exactly as the single atomic batch does.
const candidateOutcome = (file, text = candidateSql()) => runText(file, 'BEGIN IMMEDIATE;\n' + text + '\nCOMMIT;\n');
const applyCandidate = (file, text = candidateSql()) => { const r = candidateOutcome(file, text); if (r.status !== 0) throw new Error(String(r.stderr)); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(String(r.stderr)); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name");
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const NEW_TABLES = ['event_import_disposition', 'event_import_exception', 'event_import_manifest', 'event_import_pass'];
const NEW_INDEXES = ['event_import_exception_open', 'event_import_manifest_by_event', 'event_import_manifest_by_pass', 'event_import_manifest_open'];
const NEW_TRIGGERS = ['event_import_disposition_no_delete', 'event_import_disposition_no_update', 'event_import_exception_guard', 'event_import_exception_no_delete', 'event_import_manifest_guard', 'event_import_manifest_no_delete', 'event_import_pass_guard', 'event_import_pass_no_delete'];
const refuseCandidate = (file, label, text) => { const before = dump(file); assert.notEqual(candidateOutcome(file, text).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

const AT = '2026-12-01T10:00:00.000Z';
const GEN = 'a'.repeat(64);
const seedPopulated = file => execText(file, `
INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES
 ('film:seed-1', 1, 'tmdb:11', 'Seed One', '${AT}'),
 ('film:seed-2', 1, 'tmdb:12', 'Seed Two', '${AT}');
INSERT INTO event_publication (id, type, occurred_at, published_at, payload_key) VALUES
 ('legacy-1', 'watchlist', '${AT}', '${AT}', 'events/pub/legacy-1.json'),
 ('legacy-2', 'ratings', '${AT}', '${AT}', 'events/pub/legacy-2.json');
INSERT INTO event_record (seq, id, type, origin, origin_rank, occurred_at, published_at, sort_key, gen, rev, rev_digest, details)
VALUES (1, 'arch-seed-1', 'discovery', 'archive', 0, '${AT}', '${AT}',
 (SELECT printf('%013d', 9999999999999 - (CAST(strftime('%s', substr('${AT}', 1, 19)) AS INTEGER) * 1000 + CAST(substr('${AT}', 21, 3) AS INTEGER))) || '1' || 'arch-seed-1'),
 '${GEN}', 0, '${GEN}', '{}');`);

const base = migrated(PREDECESSOR);
assert.equal(version(base), PREDECESSOR, 'scratch chain built to the predecessor v69; the numbered file is not yet in it');
assert.deepEqual(sql(base, 'SELECT mode, generation FROM event_authority WHERE id=1'), [{mode: 'r2', generation: 0}], 'predecessor authority is r2/0');
assert.deepEqual(objects(base).filter(o => NEW_TABLES.includes(o.name) || NEW_INDEXES.includes(o.name) || NEW_TRIGGERS.includes(o.name)), [], 'the predecessor chain has none of the manifest objects');

// ---- A. Wrong predecessor, duplicate, partial presence, taken names and missing facts refuse atomically ----
const v68 = migrated(68);
assert.equal(version(v68), 68);
refuseCandidate(copyOf(v68), 'wrong predecessor (v68)');
const noContract = copyOf(base); execText(noContract, 'DELETE FROM schema_contract;');
refuseCandidate(noContract, 'missing contract row');
const tableMissing = copyOf(base); execText(tableMissing, 'DROP TABLE event_record;');
refuseCandidate(tableMissing, 'missing required Event table');
const markerMissing = copyOf(base); execText(markerMissing, 'DROP TABLE event_authority_assert;');
refuseCandidate(markerMissing, 'missing authority fence');
const partial = copyOf(base); execText(partial, 'CREATE TABLE event_import_pass (x INTEGER);');
refuseCandidate(partial, 'partial presence (one new table pre-created)');
const indexTaken = copyOf(base); execText(indexTaken, 'CREATE INDEX event_import_manifest_open ON film (updated_at);');
refuseCandidate(indexTaken, 'taken index name');
const triggerTaken = copyOf(base); execText(triggerTaken, 'CREATE TRIGGER event_import_pass_guard BEFORE DELETE ON film BEGIN SELECT 1; END;');
refuseCandidate(triggerTaken, 'taken trigger name');

// A failure after the DDL inside the same transaction rolls the whole file back (batch atomicity).
const atomic = copyOf(base); seedPopulated(atomic);
refuseCandidate(atomic, 'mid-file failure', candidateSql() + '\nINSERT INTO table_that_does_not_exist VALUES (1);\n');
assert.equal(version(atomic), PREDECESSOR, 'the rolled-back apply does not move the version');
assert.deepEqual(objects(atomic).filter(o => NEW_TABLES.includes(o.name)), [], 'the rolled-back apply leaves no new table');

// ---- B. A clean apply over populated rows: preservation, exact new objects, authority untouched ----
const populated = copyOf(base); seedPopulated(populated);
const objectsBefore = objects(populated);
const filmsBefore = sql(populated, 'SELECT * FROM film ORDER BY id');
const legacyBefore = sql(populated, 'SELECT * FROM event_publication ORDER BY id');
const recordsBefore = sql(populated, 'SELECT * FROM event_record ORDER BY seq');
const authorityBefore = sql(populated, 'SELECT * FROM event_authority WHERE id=1');
applyCandidate(populated);
assert.equal(version(populated), CANDIDATE_VERSION, 'the candidate bumps the version exactly once');
const objectsAfter = objects(populated);
const added = objectsAfter.filter(o => !objectsBefore.some(b => b.type === o.type && b.name === o.name));
const removed = objectsBefore.filter(b => !objectsAfter.some(o => o.type === o.type && o.name === b.name));
const changed = objectsBefore.filter(b => { const o = objectsAfter.find(x => x.type === b.type && x.name === b.name); return !o || o.sql !== b.sql || o.tbl_name !== b.tbl_name; });
assert.deepEqual(removed, [], 'nothing removed');
assert.deepEqual(changed, [], 'every pre-existing object definition is byte-identical');
assert.deepEqual(added.filter(o => o.type === 'table').map(o => o.name).sort(), [...NEW_TABLES].sort(), 'exactly the four manifest tables are added');
assert.deepEqual(added.filter(o => o.type === 'index' && !o.sql.includes('autoindex')).map(o => o.name).sort(), [...NEW_INDEXES].sort(), 'exactly the four manifest indexes are added');
assert.deepEqual(added.filter(o => o.type === 'trigger').map(o => o.name).sort(), [...NEW_TRIGGERS].sort(), 'exactly the eight manifest guards are added');
assert.ok(added.filter(o => o.type === 'trigger').every(o => NEW_TABLES.includes(o.tbl_name)), 'every new guard sits on a new table, none on a pre-existing table');
assert.ok(added.filter(o => o.type === 'table').every(o => o.sql.includes('STRICT')), 'the four new tables are STRICT');
for (const table of NEW_TABLES) assert.equal(count(populated, table), 0, table + ' is empty after apply');
assert.deepEqual(sql(populated, 'SELECT * FROM film ORDER BY id'), filmsBefore, 'film rows preserved');
assert.deepEqual(sql(populated, 'SELECT * FROM event_publication ORDER BY id'), legacyBefore, 'legacy publication rows preserved');
assert.deepEqual(sql(populated, 'SELECT * FROM event_record ORDER BY seq'), recordsBefore, 'archive rows preserved');
assert.deepEqual(sql(populated, 'SELECT * FROM event_authority WHERE id=1'), authorityBefore, 'the authority marker row is untouched');
assert.deepEqual(sql(populated, 'SELECT mode, generation FROM event_authority WHERE id=1'), [{mode: 'r2', generation: 0}], 'authority stays r2/0: no activation, no switch');
assert.deepEqual(sql(populated, 'PRAGMA foreign_key_check'), [], 'foreign keys check clean after apply');
refuseCandidate(copyOf(populated), 'duplicate apply on the candidate version');

// Old-code tables behave as before on the candidate schema (schema-level compatibility of the apply).
execText(populated, `
INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:after', 1, 'tmdb:13', 'After', '${AT}');
INSERT INTO event_publication (id, type, occurred_at, published_at, payload_key) VALUES ('legacy-3', 'epg', '${AT}', '${AT}', 'events/pub/legacy-3.json');`);
assert.equal(count(populated, 'film'), 3, 'pre-existing tables still accept writes after the apply');
assert.equal(count(populated, 'event_publication'), 3, 'the legacy journal table still accepts writes after the apply');
console.log('event history import manifest candidate ok');
