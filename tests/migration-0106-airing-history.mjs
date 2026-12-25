// AIR-1132: 0106, the airing history table (ADR 0298). Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M106 = fs.readFileSync('migrations/0106_airing_history.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const at105 = () => migrated(105);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M106).length, 5, 'guard, one table, two indexes, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M106).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(104), 'version 104');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 106 already', 'UPDATE schema_contract SET version=106 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0105 table missing', 'DROP TABLE person_subscription;'],
  ['table already', 'CREATE TABLE airing_history (x);'],
  ['index name taken', 'CREATE TABLE other (a); CREATE INDEX airing_history_by_start ON other (a);'],
]) { const file = at105(); exec(file, statement); refuse(file, label); }

const full = at105();
const before = objects(full);
exec(full, M106);
assert.equal(version(full), 106);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
assert.deepEqual(after.filter(o => !before.some(b => b.name === o.name)).map(o => [o.type, o.name]), [['table', 'airing_history'], ['index', 'airing_history_by_film'], ['index', 'airing_history_by_start']]);
assert.match(after.find(o => o.name === 'airing_history').sql, /\) STRICT, WITHOUT ROWID$/);
assert.doesNotMatch(after.find(o => o.name === 'airing_history').sql, /CHECK|REFERENCES/);
assert.equal(Number(sql(full, 'SELECT COUNT(*) n FROM airing_history')[0].n), 0, 'starts empty');

const add = "INSERT INTO airing_history (channel_id, start_ms, film_id) VALUES ('c', 1, 'f');";
exec(full, add);
assert.notEqual(run(full, add).status, 0, 'one row per slot');

refuse(full, 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=105 WHERE id=1;').status, 0);
assert.equal(version(migrated(106)), 106);

console.log('migration 0106 airing history: refusals, one empty table and two indexes, no downgrade');
