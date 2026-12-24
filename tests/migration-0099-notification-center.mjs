// AIR-1068: numbered 0099, the five stage 1 Notification Center tables of ADR 0291.
// Offline scratch sqlite only. Number 0099 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
// 0098 belongs to another stream and is not in this chain yet: its only effect assumed here is the contract step 97 -> 98,
// made by hand on the scratch database. When 0098 is on main, replace at98() with migrated(98).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M99 = fs.readFileSync('migrations/0099_notification_center.sql', 'utf8');
const TABLES = ['film_show_episode', 'notification', 'notification_pass', 'notification_reason', 'notification_setting'];
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const at98 = () => { const file = migrated(97); exec(file, 'UPDATE schema_contract SET version=98 WHERE id=1;'); return file; };
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M99).length, 9, 'guard, five tables, two indexes, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M99).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(97), 'version 97 (0098 missing)');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 99 already', 'UPDATE schema_contract SET version=99 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['table already', 'CREATE TABLE notification_pass (id INTEGER);'],
  ['index name taken', 'CREATE TABLE other (a); CREATE INDEX notification_feed ON other (a);'],
]) { const file = at98(); exec(file, statement); refuse(file, label); }

const full = at98();
const before = objects(full);
exec(full, M99);
assert.equal(version(full), 99);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
const added = after.filter(o => !before.some(b => b.name === o.name));
assert.deepEqual(added.filter(o => o.type === 'table').map(o => o.name), TABLES);
assert.deepEqual(added.filter(o => o.type === 'index').map(o => o.name), ['notification_feed', 'notification_unread']);
assert.equal(added.length, 7);
assert.ok(added.filter(o => o.type === 'table').every(o => /\) STRICT$/.test(o.sql)));
for (const table of TABLES) assert.equal(Number(sql(full, 'SELECT COUNT(*) n FROM ' + table)[0].n), 0, table + ' starts empty');
for (const table of TABLES) assert.deepEqual(sql(full, "SELECT \"table\" AS t FROM pragma_foreign_key_list('" + table + "')").map(r => r.t), table === 'notification_reason' ? ['notification', ] : [], table + ': no foreign key to film or person');
assert.ok(!objects(full).some(o => o.name === 'person_subscription'), 'stage 2 table is absent');

const T = "'2026-12-24T10:00:00.000Z'";
const ok = text => assert.equal(run(full, text).status, 0, text);
const no = text => assert.notEqual(run(full, text).status, 0, text);
ok(`INSERT INTO film_show_episode VALUES ('f1',${T},1,1798106400000,NULL);`);
no(`INSERT INTO film_show_episode VALUES ('f1',${T},0,1,NULL);`);
no(`INSERT INTO film_show_episode VALUES ('f2',${T},2,1,NULL);`);
no(`INSERT INTO film_show_episode VALUES ('f2','2026-12-24',0,1,NULL);`);
no(`INSERT INTO film_show_episode VALUES ('f2',${T},0,1,'not json');`);
ok(`INSERT INTO notification (film_id,episode_at,created_at) VALUES ('f1',${T},${T});`);
no(`INSERT INTO notification (film_id,episode_at,created_at) VALUES ('f1',${T},${T});`);
ok(`INSERT INTO notification_reason VALUES (1,'anticipated','',${T},'{}');`);
ok(`INSERT INTO notification_reason VALUES (1,'person','p1',${T},'{}');`);
ok(`INSERT INTO notification_reason VALUES (1,'person','p2',${T},'{}');`);
no(`INSERT INTO notification_reason VALUES (1,'person','p2',${T},'{}');`);
no(`INSERT INTO notification_reason VALUES (2,'find','',${T},'{}');`);
no(`INSERT INTO notification_reason VALUES (1,'find','',${T},'x');`);
ok(`INSERT INTO notification_setting VALUES ('find',0,NULL);`);
no(`INSERT INTO notification_setting VALUES ('find',1,${T});`);
ok(`INSERT INTO notification_pass VALUES (1,${T},${T});`);
no(`INSERT INTO notification_pass VALUES (2,${T},${T});`);

refuse(full, 'second apply');
no('UPDATE schema_contract SET version=98 WHERE id=1;');

console.log('migration 0099 notification center: refusals, five tables and two indexes only, constraints, no person table, no downgrade');
