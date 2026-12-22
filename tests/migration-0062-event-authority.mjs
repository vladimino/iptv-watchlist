import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-796 (ADR 0240 decision 8, H2 steps 6 and 10): migration 0062, the inert Events authority marker. Offline scratch sqlite only: refusals, an additive and inert apply,
// the closed mode and generation constraints, the one-way trigger chain, the write-only fence sink, the refusal of a replacement and the full discovered chain.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {EVENT_AUTHORITY_CANONICAL, normalizeSql} from '../src/event-authority.js';

const M62 = fs.readFileSync('migrations/0062_event_authority.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

// ---- Refusals and an additive, inert apply ---------------------------------------------------------------------------------
const v61 = migrated(61);
assert.equal(version(v61), 61);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M62).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(60)), 'version 60');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing 0059 table', 'DROP TABLE event_record;'],
  ['missing 0057 table', 'DROP TABLE event_publication;'],
  ['missing 0060 table', 'DROP TABLE film_search_sort;'],
  ['missing 0061 lookup guard', 'DROP TRIGGER film_identity_evidence_lookup_open;'],
  ['old 0061 ledger shape', "DROP TRIGGER film_identity_evidence_lookup_open; ALTER TABLE film_identity_evidence RENAME COLUMN answer_class TO answer_kind;"],
  ['0061 temporary table left', 'CREATE TABLE film_identity_evidence_v61 (x INTEGER);'],
  ['marker name taken', 'CREATE TABLE event_authority (x INTEGER);'],
  ['fence name taken', 'CREATE TABLE event_authority_assert (x INTEGER);'],
  ['no_replace trigger name taken', 'CREATE TRIGGER event_authority_no_replace BEFORE DELETE ON film BEGIN SELECT 1; END;'],
  ['a trigger name taken', 'CREATE TRIGGER event_authority_keep BEFORE DELETE ON film BEGIN SELECT 1; END;'],
  ['version 62 already', 'UPDATE schema_contract SET version=62 WHERE id=1;'],
]) { const file = copyOf(v61); exec(file, statement); refuse(file, label); }

const before = names(v61);
const full = copyOf(v61);
const rowsBefore = {
  record: sql(full, 'SELECT COUNT(*) AS n FROM event_record'),
  publication: sql(full, 'SELECT COUNT(*) AS n FROM event_publication'),
};
exec(full, M62);
assert.equal(version(full), 62);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['event_authority', 'event_authority_assert', 'event_authority_assert_insert', 'event_authority_chain', 'event_authority_keep', 'event_authority_no_replace', 'event_authority_one_way']);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(sql(full, 'SELECT COUNT(*) AS n FROM event_record'), rowsBefore.record, 'existing Event rows are untouched');
assert.deepEqual(sql(full, 'SELECT COUNT(*) AS n FROM event_publication'), rowsBefore.publication, 'the 0057 index is untouched');
assert.deepEqual(sql(full, 'SELECT id, mode, generation, switched_at FROM event_authority'), [{id: 1, mode: 'r2', generation: 0, switched_at: null}], 'the marker is inserted as r2, generation 0: nothing is switched');
assert.deepEqual(Object.fromEntries(sql(full, "SELECT name, sql FROM sqlite_master WHERE name LIKE 'event_authority%' ORDER BY name").map(r => [r.name, normalizeSql(r.sql)])), Object.fromEntries(Object.entries(EVENT_AUTHORITY_CANONICAL).sort()), 'the pinned contract in src equals the stored definition of every object');
assert.equal(count(full, 'event_authority_assert'), 0, 'the fence sink is write-only and empty');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=61 WHERE id=1;').status, 0, 'no downgrade');
refuse(copyOf(full), 'second apply');
{
  const terminal = Math.max(...fs.readdirSync('migrations').filter(n => /^\d{4}_.*\.sql$/.test(n)).map(n => Number(n.slice(0, 4))));
  assert.ok(terminal >= 62);
  const chain = migrated();
  assert.equal(version(chain), terminal, 'the full discovered chain ends at the discovered terminal version');
  assert.ok(['event_authority', 'event_authority_assert'].every(n => names(chain).includes(n)), 'the objects of 0062 are in every later chain');
}

// ---- Constraints ----------------------------------------------------------------------------------------------------------
const bad = (file, statement, label) => { assert.notEqual(run(copyOf(file), statement).status, 0, label); };
const ok = (file, statement, label) => { const r = run(copyOf(file), statement); assert.equal(r.status, 0, label + ': ' + r.stderr); };
const SWITCH = "UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-05T20:00:00.000Z' WHERE id=1;";
{
  const sink = copyOf(full); exec(sink, 'DROP TRIGGER event_authority_assert_insert;');
  assert.notEqual(run(sink, 'INSERT INTO event_authority_assert (ok) VALUES (0);').status, 0, 'a false assertion is refused by the CHECK without the trigger');
  assert.notEqual(run(sink, 'INSERT INTO event_authority_assert (ok) VALUES (NULL);').status, 0, 'a NULL assertion is refused too');
}
bad(full, "INSERT INTO event_authority VALUES (2,'r2',0,NULL)", 'a second marker row (id = 1 only)');
bad(full, "UPDATE event_authority SET mode='closed' WHERE id=1", 'unknown mode (no closed state)');
bad(full, "UPDATE event_authority SET mode='held' WHERE id=1", 'unknown mode (no universal hold)');
bad(full, "UPDATE event_authority SET switched_at='2026-12-05T20:00:00.000Z' WHERE id=1", 'a switch time at r2');
bad(full, "UPDATE event_authority SET mode='d1', generation=1 WHERE id=1", 'd1 without a switch time');
bad(full, "UPDATE event_authority SET mode='d1', generation=0, switched_at='2026-12-05T20:00:00.000Z' WHERE id=1", 'd1 at generation 0 (the chain raises the generation)');
bad(full, "UPDATE event_authority SET mode='d1', generation=2, switched_at='2026-12-05T20:00:00.000Z' WHERE id=1", 'd1 at generation 2 (one transition, generation 1)');
bad(full, "UPDATE event_authority SET mode='d1', generation=1, switched_at='yesterday' WHERE id=1", 'a malformed switch time');
bad(full, "UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-05T20:00:00.000Z; DROP' WHERE id=1", 'a switch time outside the alphabet');
bad(full, "UPDATE event_authority SET generation=1 WHERE id=1", 'r2 may not move its generation');
bad(full, 'UPDATE event_authority SET generation=-1 WHERE id=1', 'a negative generation');
bad(full, 'DELETE FROM event_authority', 'the marker row is never deleted');
// The fence sink: a true assertion stores nothing, anything else aborts the batch with the named code, a missing marker row is a false assertion.
ok(full, 'INSERT INTO event_authority_assert (ok) SELECT 1;', 'a true assertion');
for (const value of ['0', 'NULL', '2']) bad(full, `INSERT INTO event_authority_assert (ok) SELECT ${value};`, 'a non-true assertion (' + value + ') aborts');
{
  const probe = copyOf(full);
  exec(probe, 'INSERT INTO event_authority_assert (ok) SELECT 1; INSERT INTO event_authority_assert (ok) SELECT 1;');
  assert.equal(count(probe, 'event_authority_assert'), 0, 'nothing is ever stored in the sink');
  const failure = run(copyOf(full), 'INSERT INTO event_authority_assert (ok) SELECT 0;');
  assert.match(String(failure.stderr), /event_authority_fence/, 'the abort names its code (the publisher maps it to event_authority_stale)');
  // A missing marker row is a FALSE assertion (an INSERT always evaluates; there is no singleton fence row whose absence makes it a no-op).
  const gone = copyOf(full);
  exec(gone, 'DROP TRIGGER event_authority_keep; DELETE FROM event_authority;');
  assert.notEqual(run(gone, "INSERT INTO event_authority_assert (ok) SELECT coalesce((EXISTS (SELECT 1 FROM event_authority WHERE id=1 AND mode='r2' AND generation=0)),0);").status, 0, 'a missing marker row aborts the batch');
}
// The marker is created once, as r2: a second insert, INSERT OR REPLACE and REPLACE INTO included, is refused (replacement bypasses the DELETE trigger when recursive triggers are off).
bad(full, "INSERT OR REPLACE INTO event_authority VALUES (1,'r2',0,NULL)", 'INSERT OR REPLACE at r2');
bad(full, "REPLACE INTO event_authority VALUES (1,'r2',0,NULL)", 'REPLACE INTO at r2');
bad(full, "INSERT OR IGNORE INTO event_authority VALUES (1,'r2',0,NULL); UPDATE event_authority SET generation=5", 'the marker cannot be re-created');
bad(full, "DELETE FROM event_authority", 'a delete');
ok(full, SWITCH, 'the one transition r2 -> d1');

// ---- The chain is enforced by the database: d1 is terminal ---------------------------------------------------------------
const switched = copyOf(full);
exec(switched, SWITCH);
assert.deepEqual(sql(switched, 'SELECT mode, generation FROM event_authority'), [{mode: 'd1', generation: 1}]);
bad(switched, "UPDATE event_authority SET mode='r2', generation=2, switched_at=NULL WHERE id=1", 'd1 -> r2 (a return would fork the journal)');
bad(switched, "UPDATE event_authority SET mode='r2', generation=0, switched_at=NULL WHERE id=1", 'd1 -> r2 with a lower generation');
bad(switched, 'UPDATE event_authority SET generation=0 WHERE id=1', 'a lower generation');
bad(switched, 'UPDATE event_authority SET generation=2 WHERE id=1', 'd1 may not move its generation');
bad(switched, "UPDATE event_authority SET switched_at='2026-12-06T20:00:00.000Z' WHERE id=1", 'the switch time moves only with a transition');
bad(switched, 'DELETE FROM event_authority', 'the row is kept at d1 too');
ok(switched, "UPDATE event_authority SET switched_at=switched_at WHERE id=1", 'a no-op update is harmless');
bad(switched, 'INSERT INTO event_authority_assert (ok) SELECT 0;', 'the fence holds at d1');
bad(switched, "INSERT OR REPLACE INTO event_authority VALUES (1,'r2',0,NULL)", 'a replacement after d1 (the regression of the review)');
bad(switched, "REPLACE INTO event_authority VALUES (1,'r2',0,NULL)", 'REPLACE INTO after d1');
bad(switched, "INSERT OR REPLACE INTO event_authority VALUES (1,'d1',1,'2026-12-06T00:00:00.000Z')", 'even a replacement by an identical-mode row');
assert.deepEqual(sql(switched, 'SELECT mode, generation FROM event_authority'), [{mode: 'd1', generation: 1}]);

console.log('migration 0062 event authority ok');
