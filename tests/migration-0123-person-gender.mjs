// AIR-1291: numbered 0123, the Person source gender table. Offline scratch sqlite over the real chain and the local D1 engine; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M123 = fs.readFileSync('migrations/0123_person_gender_source.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M123).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };

refuse(migrated(121), 'version 121');
for (const [label, statement] of [
  ['version 123 already', 'UPDATE schema_contract SET version=123 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['table name taken', 'CREATE TABLE Person_Gender_Source (x);'],
]) { const file = migrated(122); exec(file, statement); refuse(file, label); }

{
  const file = migrated(122);
  const before = objects(file);
  exec(file, M123);
  assert.equal(version(file), 123);
  assert.deepEqual(objects(file).filter(o => o.name !== 'person_gender_source'), before, 'no existing object changed');
  assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM person_gender_source')[0].n, 0, 'starts empty');
  refuse(file, 'a second apply');
  assert.notEqual(run(file, "INSERT INTO person_gender_source VALUES ('person:none','tmdb','female','2026-12-30T00:00:00.000Z');").status, 0, 'a row needs its record');
}
{
  const d1 = await workerdD1(migrated(122));
  try {
    await d1.DB.batch(migrationStatements(M123).map(text => d1.DB.prepare(text).bind()));
    assert.equal((await d1.DB.prepare('SELECT version FROM schema_contract WHERE id=1').first()).version, 123);
  } finally { await d1.close(); }
}
console.log('migration 0123 person gender source: refusals, existing objects unchanged, D1 engine');
