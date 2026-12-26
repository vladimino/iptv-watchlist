// AIR-1184: 0112, the trigger-maintained Person counts. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M112 = fs.readFileSync('migrations/0112_person_footer_counts.sql', 'utf8');
const STAGED = fs.readFileSync('migrations/staged/person-footer-counts.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.ok(M112.includes(STAGED.slice(STAGED.indexOf('CREATE VIEW person_footer_flags_now'))), 'the staged statements unchanged');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M112).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(110), 'version 110');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 112 already', 'UPDATE schema_contract SET version=112 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['name index missing', 'DROP INDEX person_search_term_by_person;'],
  ['name taken', 'CREATE TABLE person_footer_totals (x);'],
]) { const file = migrated(111); exec(file, statement); refuse(file, label); }

const full = migrated(111);
const before = objects(full);
exec(full, M112);
assert.equal(version(full), 112);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
const added = after.filter(o => !before.some(b => b.name === o.name));
assert.deepEqual(added.map(o => o.type).sort(), ['table', 'table', ...Array(13).fill('trigger'), 'view']);
assert.ok(added.every(o => o.name.startsWith('person_footer')));
assert.deepEqual(sql(full, 'SELECT ready, listed FROM person_footer_totals'), [{ready: 0, listed: 0}], 'nothing is backfilled');

refuse(full, 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=111 WHERE id=1;').status, 0);
assert.equal(version(migrated(112)), 112);

console.log('migration 0112 person footer counts: refusals, sixteen objects, no backfill, no downgrade');
