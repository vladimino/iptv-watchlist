// AIR-1115: 0108, the Person name check storage of ADR 0296. Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M108 = fs.readFileSync('migrations/0108_person_name_check.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const fails = (file, text, label) => assert.notEqual(run(file, text).status, 0, label);
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const at107 = () => migrated(107);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M108).length, 4, 'guard, two tables, version step');

const refuse = (file, label) => { const before = dump(file); fails(file, M108, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(106), 'version 106');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 108 already', 'UPDATE schema_contract SET version=108 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0107 index missing', 'DROP INDEX enrichment_signal_pending;'],
  ['verdict name taken', 'CREATE TABLE person_name_check (x);'],
  ['dismissal name taken', 'CREATE TABLE person_duplicate_dismissal (x);'],
]) { const file = at107(); exec(file, statement); refuse(file, label); }

const full = at107();
const before = objects(full);
exec(full, M108);
assert.equal(version(full), 108);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
assert.deepEqual(after.filter(o => !before.some(b => b.name === o.name)).map(o => [o.type, o.name]), [['table', 'person_duplicate_dismissal'], ['table', 'person_name_check']]);
assert.equal(Number(sql(full, 'SELECT (SELECT COUNT(*) FROM person_name_check)+(SELECT COUNT(*) FROM person_duplicate_dismissal) n')[0].n), 0, 'schema only');

const at = "'2026-12-25T00:00:00.000Z'";
const row = (id, columns = '', values = '') => `INSERT INTO person_name_check (person_id, checked_name, prompt_version, updated_at${columns}) VALUES ('${id}', 'n', 'v', ${at}${values});`;
exec(full, row('person:pending', ', first_broken', ', 19'));
exec(full, row('person:ok', ', verdict, model', ", 'confirmed', 'm'"));
exec(full, row('person:doubt', ', verdict, proposal, first_done, first_proposal', ", 'doubt', 'p', 1, 'p'"));
for (const [label, columns, values] of [
  ['unknown verdict', ', verdict', ", 'different'"],
  ['proposal without a verdict', ', proposal', ", 'p'"],
  ['proposal on a confirmed name', ', verdict, proposal', ", 'confirmed', 'p'"],
  ['first proposal before the first voice finished', ', first_proposal', ", 'p'"],
  ['negative count', ', second_broken', ', -1'],
]) fails(full, row('person:bad', columns, values), label);
fails(full, row('person:ok'), 'one row per Person');
const pair = (low, high) => `INSERT INTO person_duplicate_dismissal VALUES ('${low}', '${high}', ${at});`;
exec(full, pair('person:a', 'person:b'));
fails(full, pair('person:a', 'person:b'), 'one row per pair');
fails(full, pair('person:b', 'person:a'), 'the pair is ordered');
fails(full, pair('person:a', 'person:a'), 'a pair is two People');

refuse(full, 'second apply');
fails(full, 'UPDATE schema_contract SET version=107 WHERE id=1;', 'no downgrade');
assert.equal(version(migrated(108)), 108);

console.log('migration 0108 person name check: refusals, two empty tables, constraints, no downgrade');
