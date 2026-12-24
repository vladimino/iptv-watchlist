// AIR-1096: 0102, the storage of the owner favourite channels (ADR 0294). Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M102 = fs.readFileSync('migrations/0102_channel_favourite.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const at101 = () => migrated(101);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M102).length, 3, 'guard, one table, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M102).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(100), 'version 100');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 102 already', 'UPDATE schema_contract SET version=102 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0101 index missing', 'DROP INDEX letterboxd_import_film_pending;'],
  ['0101 table missing', 'DROP TABLE letterboxd_film_code;'],
  ['table already', 'CREATE TABLE channel_favourite (channel_id TEXT);'],
  ['name taken by an index', 'CREATE TABLE other (a); CREATE INDEX channel_favourite ON other (a);'],
]) { const file = at101(); exec(file, statement); refuse(file, label); }

const full = at101();
const before = objects(full);
exec(full, M102);
assert.equal(version(full), 102);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
const added = after.filter(o => !before.some(b => b.name === o.name));
assert.deepEqual(added.map(o => [o.type, o.name]), [['table', 'channel_favourite']]);
assert.match(added[0].sql, /\) STRICT$/);
assert.deepEqual(sql(full, "SELECT * FROM pragma_foreign_key_list('channel_favourite')"), [], 'no foreign key');
assert.equal(Number(sql(full, 'SELECT COUNT(*) n FROM channel_favourite')[0].n), 0, 'starts empty');

const ok = text => assert.equal(run(full, text).status, 0, text);
const no = text => assert.notEqual(run(full, text).status, 0, text);
const T = '2026-12-24T10:00:00.000Z';
const add = (id, at = T) => `INSERT INTO channel_favourite (channel_id, added_at) VALUES ('${id}', '${at}');`;
ok(add('a'));
ok(add('x'.repeat(100)));
no(add('a'));
no(add(''));
no(add('x'.repeat(101)));
no(add('b', '2026-12-24T10:00:00Z'));
no("INSERT INTO channel_favourite (channel_id) VALUES ('b');");
no("INSERT INTO channel_favourite (added_at) VALUES ('" + T + "');");

refuse(full, 'second apply');
no('UPDATE schema_contract SET version=101 WHERE id=1;');
assert.equal(version(migrated(102)), 102);

console.log('migration 0102 channel favourite: refusals, one empty table, constraints, no downgrade');
