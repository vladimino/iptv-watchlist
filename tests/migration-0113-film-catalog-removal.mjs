// AIR-1195: 0113, the owner decisions that remove a Film from the catalogue (ADR 0311). Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M113 = fs.readFileSync('migrations/0113_film_catalog_removal.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, text, label) => { const before = dump(file); assert.notEqual(run(file, text).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

refuse(migrated(111), M113, 'version 111');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 113 already', 'UPDATE schema_contract SET version=113 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['table name taken', 'CREATE TABLE film_catalog_removal_decision (x);'],
  ['view name taken', 'CREATE TABLE film_removed (x);'],
]) { const file = migrated(112); exec(file, statement); refuse(file, M113, label); }

const full = migrated(112);
const before = objects(full);
exec(full, M113);
assert.equal(version(full), 113);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
const added = after.filter(o => !before.some(b => b.name === o.name));
assert.deepEqual(added.map(o => o.type).sort(), ['index', 'table', ...Array(5).fill('trigger'), 'view']);
assert.deepEqual(sql(full, 'SELECT * FROM film_removed'), [], 'starts empty');
refuse(full, M113, 'second apply');
refuse(full, 'UPDATE schema_contract SET version=112 WHERE id=1;', 'downgrade');

const insert = (request, film, kind, supersedes = 'NULL', verb = 'INSERT', seq = 'NULL') =>
  `${verb} INTO film_catalog_removal_decision (seq,request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES (${seq},'${request}','${film}','${kind}',${supersedes},'site','2026-12-26T00:00:00.000Z');`;
const removed = () => sql(full, 'SELECT film_id FROM film_removed ORDER BY film_id').map(row => row.film_id);

exec(full, insert('a', 'film:x', 'remove'));
assert.deepEqual(removed(), ['film:x']);
refuse(full, insert('b', 'film:x', 'remove'), 'a second open remove');
refuse(full, insert('c', 'film:y', 'restore', 1), 'a restore of another Film');
refuse(full, insert('d', 'film:x', 'restore'), 'a restore that supersedes nothing');
refuse(full, insert('z', 'film:y', 'remove', 'NULL', 'INSERT OR REPLACE', 1), 'a replace');
refuse(full, 'UPDATE film_catalog_removal_decision SET film_id=\'film:q\';', 'an update');
refuse(full, 'DELETE FROM film_catalog_removal_decision;', 'a delete');
exec(full, insert('e', 'film:x', 'restore', 1));
assert.deepEqual(removed(), []);
exec(full, insert('f', 'film:x', 'remove'));
assert.deepEqual(removed(), ['film:x']);
refuse(full, insert('g', 'film:x', 'restore', 1), 'a restore of a superseded remove');
assert.equal(version(migrated(113)), 113);

console.log('migration 0113 film catalog removal: refusals, eight objects, append only, one open remove, no downgrade');
