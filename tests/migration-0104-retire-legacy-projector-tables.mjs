// AIR-1065: 0104, the retirement of projector_window, projection_state, projection_fence and the enrichment row of projection_run. Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M104 = fs.readFileSync('migrations/0104_retire_legacy_projector_tables.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, 'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name');
const at103 = () => migrated(103);
const NOW_MS = Date.now();
const FUTURE = '2999-01-01T00:00:00.000Z', PAST = '2000-01-01T00:00:00.000Z';
const lease = until => "INSERT INTO projection_run (projection,lease_id,lease_until) VALUES ('enrichment','x'," + until + ');';
const window_ = (state, expires) => "UPDATE projector_window SET state='" + state + "', owner='x', requested_at=" + (expires - 1000) + ', expires_at=' + expires + ' WHERE id=1;';

assert.equal(migrationStatements(M104).length, 6, 'guard, delete, three drops, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M104).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(102), 'version 102');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 104 already', 'UPDATE schema_contract SET version=104 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['window table missing', 'DROP TABLE projector_window;'],
  ['state table missing', 'DROP TABLE projection_state;'],
  ['fence table missing', 'DROP TABLE projection_fence;'],
  ['state column missing', 'ALTER TABLE projection_state DROP COLUMN change_key;'],
  ['window row missing', 'DELETE FROM projector_window;'],
  ['a held window', window_('held', NOW_MS + 100000)],
  ['a requested window', window_('requested', NOW_MS + 100000)],
  ['a fence row', 'INSERT INTO projection_fence (held) VALUES (1);'],
  ['a live enrichment lease', lease("'" + FUTURE + "'")],
  ['a lease without an end', lease('NULL')],
  ['a lease with an unreadable end', lease("'soon'")],
  ['an index on a dropped table', 'CREATE INDEX zz_index ON projection_state (projected_at);'],
  ['a trigger on a dropped table', 'CREATE TRIGGER zz_trigger AFTER INSERT ON projection_fence BEGIN SELECT 1; END;'],
  ['a view', 'CREATE VIEW zz_view AS SELECT id FROM projection_state;'],
  ['a mixed-case view', 'CREATE VIEW zz_view AS SELECT * FROM PROJECTOR_WINDOW;'],
  ['a trigger on another table', 'CREATE TRIGGER zz_trigger AFTER INSERT ON projection_run BEGIN SELECT 1 FROM Projection_Fence; END;'],
  ['a foreign key of another table', 'CREATE TABLE zz_ref (a INTEGER REFERENCES projector_window(id));'],
]) { const file = at103(); exec(file, statement); refuse(file, label); }

// Accepted: an expired held window, an expired enrichment lease, no enrichment row at all.
for (const statement of [window_('held', 5000), lease("'" + PAST + "'"), 'SELECT 1;']) {
  const file = at103();
  exec(file, statement);
  exec(file, M104);
  assert.equal(version(file), 104);
}

const full = at103();
exec(full, "INSERT INTO projection_run (projection,lease_id,lease_until,summary_json) VALUES ('catalog_enrichment','live','" + FUTURE + "','{}'),('catalog_enrichment_run',NULL,NULL,'{}'),('enrichment',NULL,NULL,'{}');" +
  "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<70000) INSERT INTO projection_state SELECT 'enrichment','film',i,'k','2026-10-01T00:00:00.000Z' FROM n;");
const before = objects(full);
const rows = () => sql(full, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_contract','projector_window','projection_state','projection_fence') AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .map(t => [t.name, sql(full, 'SELECT * FROM "' + t.name + '"' + (t.name === 'projection_run' ? " WHERE projection<>'enrichment' ORDER BY projection" : ''))]);
const kept = rows();
exec(full, M104);
assert.equal(version(full), 104);
const GONE = ['projector_window', 'projection_state', 'projection_fence'];
assert.deepEqual(objects(full), before.filter(o => !GONE.includes(o.tbl_name)), 'only the three tables and their indexes are gone');
assert.deepEqual(before.filter(o => GONE.includes(o.tbl_name)).map(o => o.name).sort(),
  ['projection_fence', 'projection_state', 'projector_window', 'sqlite_autoindex_projection_state_1']);
assert.deepEqual(rows(), kept, 'no other row changed');
assert.deepEqual(sql(full, "SELECT projection FROM projection_run WHERE projection='enrichment'"), []);
assert.deepEqual(sql(full, 'PRAGMA foreign_key_check'), []);

refuse(full, 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=103 WHERE id=1;').status, 0, 'no downgrade');
assert.equal(version(migrated(104)), 104);

console.log('migration 0104 retire legacy projector tables: refusals, three tables and one row removed, no downgrade');
