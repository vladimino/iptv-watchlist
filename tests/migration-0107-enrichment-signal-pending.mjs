// AIR-946: 0107, the partial index of pending enrichment signals. Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M107 = fs.readFileSync('migrations/0107_enrichment_signal_pending.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const at106 = () => migrated(106);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M107).length, 3, 'guard, one index, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M107).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(105), 'version 105');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 107 already', 'UPDATE schema_contract SET version=107 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0106 table missing', 'DROP TABLE airing_history;'],
  ['name taken', 'CREATE TABLE enrichment_signal_pending (x);'],
]) { const file = at106(); exec(file, statement); refuse(file, label); }

const full = at106();
const before = objects(full);
exec(full, M107);
assert.equal(version(full), 107);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
assert.deepEqual(after.filter(o => !before.some(b => b.name === o.name)).map(o => [o.type, o.name, o.tbl_name]), [['index', 'enrichment_signal_pending', 'enrichment_signal']]);

// the later read shape: the Film-lane kinds are searched among pending rows only
const explain = run(full, "EXPLAIN QUERY PLAN SELECT s.subject FROM enrichment_signal s INDEXED BY enrichment_signal_pending WHERE s.kind IN ('anchor_changed','source_changed','protection_released') AND s.state='pending' AND s.acked_version<s.version;");
assert.equal(explain.status, 0, String(explain.stderr));
const plan = String(explain.stdout);
assert.match(plan, /SEARCH s USING INDEX enrichment_signal_pending \(kind=\?\)/, plan);

refuse(full, 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=106 WHERE id=1;').status, 0);
assert.equal(version(migrated(107)), 107);

console.log('migration 0107 pending signal index: refusals, one partial index, no downgrade');
