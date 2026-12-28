// Numbered 0118: the expression index of the original-alphabet name. Offline: scratch sqlite and the local D1 engine of workerd; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import {PERSON_ORIGINAL_SQL} from '../src/film-person-authority.js';

const M118 = fs.readFileSync('migrations/0118_person_alias_original_index.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M118).length, 3, 'guard, one index, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M118).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(116), 'version 116');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 118 already', 'UPDATE schema_contract SET version=118 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0117 index missing', 'DROP INDEX film_tmdb_collection_by_collection;'],
  ['person index missing', 'DROP INDEX person_record_alias_by_person;'],
  ['name taken', 'CREATE TABLE person_record_alias_original (x);'],
]) { const file = migrated(117); exec(file, statement); refuse(file, label); }

// Synthetic Persons with several name aliases each; every third one has two member records, so the order spans records.
const AT = '2026-12-28T00:00:00.000Z', PERSONS = 200, TYPES = ['variant', 'legacy', 'credit', 'original'];
const seed = [`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`];
const ids = [];
for (let n = 0; n < PERSONS; n += 1) {
  const holder = 'person:tmdb_actor/' + n, records = n % 3 ? [holder] : [holder, 'person:actor/p' + n];
  ids.push(holder);
  for (const record of records) {
    seed.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${record}','${record.slice(7)}',1,'${AT}');`);
    seed.push(`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${record}','${holder}','${record.includes('tmdb') ? 'tmdb' : 'letterboxd'}','${AT}','${AT}');`);
    for (let a = 0; a < 10; a += 1) {
      // Cyrillic only for some Persons, the types in a shifting order, so the winner differs from Person to Person.
      const value = (n % 4 === 0 && a % 3 === 0 ? 'Имя ' : 'Name ') + ((n + a * 7) % 10) + ' ' + a;
      const type = TYPES[n % 5 === 0 ? 0 : (n + a) % TYPES.length];
      seed.push(`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES ('${record}','${holder}','${a === 9 ? 'other' : 'name'}','${value}','s${a}',NULL,'${type}','${AT}',NULL);`);
    }
  }
}
const without = migrated(117), withIndex = migrated(117);
exec(without, seed.join('\n'));
exec(withIndex, seed.join('\n'));

const before = objects(withIndex);
exec(withIndex, M118);
assert.equal(version(withIndex), 118);
const after = objects(withIndex);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
assert.deepEqual(after.filter(o => !before.some(b => b.name === o.name)).map(o => [o.type, o.name, o.tbl_name]), [['index', 'person_record_alias_original', 'person_record_alias']]);
refuse(withIndex, 'second apply');
assert.notEqual(run(withIndex, 'UPDATE schema_contract SET version=117 WHERE id=1;').status, 0, 'no downgrade');

// The statement of the readers, unchanged, on D1's own engine: the same chosen original, the order of the index, fewer rows read.
const STATEMENT = 'SELECT k.value AS person_id,' + PERSON_ORIGINAL_SQL('k.value') + ' AS original FROM json_each(?) k';
const measure = async file => {
  const d1 = await workerdD1(file);
  try {
    const plan = (await d1.DB.prepare('EXPLAIN QUERY PLAN ' + STATEMENT).bind(JSON.stringify(ids)).all()).results.map(row => row.detail);
    d1.take();
    const rows = (await d1.DB.prepare(STATEMENT).bind(JSON.stringify(ids)).all()).results;
    return {plan, rows, rowsRead: d1.take().rowsRead};
  } finally { await d1.close(); }
};
const old = await measure(without), fresh = await measure(withIndex);
assert.equal(fresh.rows.length, PERSONS);
assert.ok(fresh.rows.every(row => row.original), 'every Person has a chosen original');
assert.deepEqual(fresh.rows, old.rows, 'the same original with and without the index');
assert.ok(!old.plan.some(line => line.includes('person_record_alias_original')));
assert.ok(fresh.plan.some(line => /SEARCH a USING INDEX person_record_alias_original \(record_id=\? AND kind=\?\)/.test(line)), fresh.plan.join(' | '));
assert.ok(fresh.rowsRead * 2 < old.rowsRead, `rows read ${old.rowsRead} -> ${fresh.rowsRead}`);

console.log(`migration 0118 original-name index: refusals, one index, same names, rows read ${old.rowsRead} -> ${fresh.rowsRead}`);
