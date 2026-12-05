// AIR-796 (ADR 0240 decision 8, H2 steps 6 and 10): migration 0061, the inert Events authority marker. Offline scratch sqlite only: refusals, an additive and inert apply,
// the closed mode and generation constraints, the one-way trigger chain, the fence table and the full discovered chain.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M61 = fs.readFileSync('migrations/0061_event_authority.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

// ---- Refusals and an additive, inert apply ---------------------------------------------------------------------------------
const v60 = migrated(60);
assert.equal(version(v60), 60);
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M61).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(59)), 'version 59');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing 0059 table', 'DROP TABLE event_record;'],
  ['missing 0057 table', 'DROP TABLE event_publication;'],
  ['missing 0060 table', 'DROP TABLE film_search_sort;'],
  ['marker name taken', 'CREATE TABLE event_authority (x INTEGER);'],
  ['fence name taken', 'CREATE TABLE event_authority_cas (x INTEGER);'],
  ['a trigger name taken', 'CREATE TRIGGER event_authority_keep BEFORE DELETE ON film BEGIN SELECT 1; END;'],
  ['version 61 already', 'UPDATE schema_contract SET version=61 WHERE id=1;'],
]) { const file = copyOf(v60); exec(file, statement); refuse(file, label); }

const before = names(v60);
const full = copyOf(v60);
const rowsBefore = {
  record: sql(full, 'SELECT COUNT(*) AS n FROM event_record'),
  publication: sql(full, 'SELECT COUNT(*) AS n FROM event_publication'),
};
exec(full, M61);
assert.equal(version(full), 61);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['event_authority', 'event_authority_cas', 'event_authority_chain', 'event_authority_keep', 'event_authority_one_way']);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(sql(full, 'SELECT COUNT(*) AS n FROM event_record'), rowsBefore.record, 'existing Event rows are untouched');
assert.deepEqual(sql(full, 'SELECT COUNT(*) AS n FROM event_publication'), rowsBefore.publication, 'the 0057 index is untouched');
assert.deepEqual(sql(full, 'SELECT id, mode, generation, switched_at FROM event_authority'), [{id: 1, mode: 'r2', generation: 0, switched_at: null}], 'the marker is inserted as r2, generation 0: nothing is switched');
assert.deepEqual(sql(full, 'SELECT id, ok FROM event_authority_cas'), [{id: 1, ok: 1}]);
assert.notEqual(run(full, 'UPDATE schema_contract SET version=60 WHERE id=1;').status, 0, 'no downgrade');
refuse(copyOf(full), 'second apply');
{
  const terminal = Math.max(...fs.readdirSync('migrations').filter(n => /^\d{4}_.*\.sql$/.test(n)).map(n => Number(n.slice(0, 4))));
  assert.ok(terminal >= 61);
  const chain = migrated();
  assert.equal(version(chain), terminal, 'the full discovered chain ends at the discovered terminal version');
  assert.ok(['event_authority', 'event_authority_cas'].every(n => names(chain).includes(n)), 'the objects of 0061 are in every later chain');
}

// ---- Constraints ----------------------------------------------------------------------------------------------------------
const bad = (file, statement, label) => { assert.notEqual(run(copyOf(file), statement).status, 0, label); };
const ok = (file, statement, label) => { const r = run(copyOf(file), statement); assert.equal(r.status, 0, label + ': ' + r.stderr); };
const SWITCH = "UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-05T20:00:00.000Z' WHERE id=1;";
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
bad(full, "INSERT INTO event_authority_cas VALUES (2,1)", 'a second fence row');
bad(full, 'UPDATE event_authority_cas SET ok=0 WHERE id=1', 'a false fence value violates the named CHECK');
const fenceFailure = run(copyOf(full), 'UPDATE event_authority_cas SET ok=0 WHERE id=1;');
assert.match(String(fenceFailure.stderr), /event_authority_fence/, 'the fence violation names its constraint (the publisher maps it to event_authority_stale)');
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
// The fence value holds at d1 as well.
bad(switched, 'UPDATE event_authority_cas SET ok=0 WHERE id=1', 'the fence CHECK holds at d1');

console.log('migration 0061 event authority ok');
