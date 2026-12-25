// AIR-1134: 0105, the storage of person subscriptions (ADR 0291 stage 2). Offline scratch sqlite. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M105 = fs.readFileSync('migrations/0105_person_subscription.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const at104 = () => migrated(104);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M105).length, 3, 'guard, one table, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M105).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(103), 'version 103');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 105 already', 'UPDATE schema_contract SET version=105 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0099 table missing', 'DROP TABLE notification_setting;'],
  ['a table retired by 0104 is back', 'CREATE TABLE projector_window (id INTEGER);'],
  ['table already', 'CREATE TABLE person_subscription (person_id TEXT);'],
  ['name taken by an index', 'CREATE TABLE other (a); CREATE INDEX person_subscription ON other (a);'],
]) { const file = at104(); exec(file, statement); refuse(file, label); }

const full = at104();
const before = objects(full);
exec(full, M105);
assert.equal(version(full), 105);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
const added = after.filter(o => !before.some(b => b.name === o.name));
assert.deepEqual(added.map(o => [o.type, o.name]), [['table', 'person_subscription']]);
assert.match(added[0].sql, /\) STRICT$/);
assert.deepEqual(sql(full, "SELECT * FROM pragma_foreign_key_list('person_subscription')"), [], 'no foreign key');
assert.equal(Number(sql(full, 'SELECT COUNT(*) n FROM person_subscription')[0].n), 0, 'starts empty');

const ok = text => assert.equal(run(full, text).status, 0, text);
const no = text => assert.notEqual(run(full, text).status, 0, text);
const T = '2026-12-24T10:00:00.000Z';
const add = (id, at = T) => `INSERT INTO person_subscription (person_id, subscribed_at) VALUES ('${id}', '${at}');`;
ok(add('person:a'));
no(add('person:a'));
no(add(''));
no(add('person:b', '2026-12-24T10:00:00Z'));
no("INSERT INTO person_subscription (person_id) VALUES ('person:b');");
no("INSERT INTO person_subscription (subscribed_at) VALUES ('" + T + "');");

refuse(full, 'second apply');
no('UPDATE schema_contract SET version=104 WHERE id=1;');
assert.equal(version(migrated(105)), 105);

console.log('migration 0105 person subscription: refusals, one empty table, constraints, no downgrade');
