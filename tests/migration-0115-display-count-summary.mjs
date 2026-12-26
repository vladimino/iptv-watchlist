// ADR 0315: 0115, the stored summary of display counts. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M115 = fs.readFileSync('migrations/0115_display_count_summary.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, text, label) => { const before = dump(file); assert.notEqual(run(file, text).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

refuse(migrated(113), M115, 'version 113');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 115 already', 'UPDATE schema_contract SET version=115 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0114 table missing', 'DROP TABLE owner_setting;'],
  ['name taken', 'CREATE TABLE display_count_summary (x);'],
]) { const file = migrated(114); exec(file, statement); refuse(file, M115, label); }

const full = migrated(114);
const before = objects(full);
exec(full, M115);
assert.equal(version(full), 115);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
assert.deepEqual(after.filter(o => !before.some(b => b.name === o.name)).map(o => o.type + ' ' + o.name), ['table display_count_summary']);
assert.deepEqual(sql(full, 'SELECT * FROM display_count_summary'), [], 'starts empty');
refuse(full, M115, 'second apply');
refuse(full, 'UPDATE schema_contract SET version=114 WHERE id=1;', 'downgrade');

const insert = (group, at = '2026-12-26T00:00:00.000Z', json = '{}') => `INSERT INTO display_count_summary VALUES ('${group}','${at}',NULL,'${json}');`;
exec(full, insert('catalogue') + insert('queue'));
refuse(full, insert('other'), 'an unknown group');
refuse(full, "DELETE FROM display_count_summary;" + insert('queue', 'soon'), 'a malformed time');
refuse(full, "DELETE FROM display_count_summary;" + insert('queue', undefined, 'x'), 'counts that are not JSON');
assert.equal(version(migrated(115)), 115);

console.log('migration 0115 display count summary: refusals, one table, two groups, no downgrade');
