// AIR-764: non-functional profile of the staged rank index. Not a core delivery check and not a production row count.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {CREDIT_SELECTION_SQL} from '../src/film-person-authority.js';
import {DDL} from '../scripts/film-person-credit-rank-candidate.mjs';

const T = '2026-12-15T10:00:00.000Z';
const FILM = 'film:tmdb:1';
const PERSON = 'person:tmdb_actor/62';
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const steps = (file) => { const r = sqliteSync([file], {input: '.stats vmstep\n' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',11,'${FILM}',11`) + ';\n', encoding: 'utf8', maxBuffer: 1 << 28}); const m = /VM-steps: (\d+)/.exec(String(r.stdout)); assert.ok(m); return Number(m[1]); };

{
  const file = migrated();
  exec(file, `UPDATE film_person_baseline SET state='loading', reference='t', updated_at='${T}' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1', generation=2 WHERE id=1;`);
  exec(file, `INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('${FILM}', 1, 'tmdb:1', 'Alpha', '${T}');`);
  exec(file, `INSERT INTO person (id, role_id, contract_version, updated_at) VALUES ('${PERSON}', 'tmdb_actor/62', 1, '${T}');`);
  exec(file, `INSERT INTO person_record (record_id, person_id, source, created_at, updated_at) VALUES ('${PERSON}', '${PERSON}', 'tmdb', '${T}', '${T}');`);
  exec(file, `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4999) INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT '${FILM}','${PERSON}','${PERSON}','actor',CASE WHEN i%2=0 THEN 'legacy' ELSE 'tmdb' END,i,NULL,NULL,'${T}' FROM n;`);
  exec(file, 'DROP INDEX IF EXISTS film_person_credit_record_by_rank;');
  const before = Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
  const started = Date.now();
  const built = sqliteSync([file], {input: '.stats vmstep\n' + DDL + '\n', encoding: 'utf8', maxBuffer: 1 << 28});
  const buildSteps = Number((/VM-steps: (\d+)/.exec(String(built.stdout)) || [])[1]);
  assert.ok(buildSteps > 0 && buildSteps < 5_000_000, `index build on 5000 credits: ${buildSteps} VM steps, ${Date.now() - started} ms`);
  assert.equal(Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version), before);
  exec(file, "UPDATE canonical_person_authority SET mode='canonical', generation=generation+1 WHERE id=1;");
  const dense = rows => {
    const copy = file + '-' + rows + '.sqlite';
    fs.copyFileSync(file, copy);
    exec(copy, 'DELETE FROM film_person_credit_record;');
    exec(copy, 'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<' + (rows - 1) + `) INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT '${FILM}','${PERSON}','${PERSON}','actor',CASE WHEN i%2=0 THEN 'legacy' ELSE 'tmdb' END,i,NULL,NULL,'${T}' FROM n;`);
    return copy;
  };
  const small = dense(200), large = dense(20000);
  const a = steps(small), b = steps(large);
  assert.ok(b <= a * 1.2 + 500, `dense cast does not grow with both ranks filled (${a} VM steps at 200, ${b} at 20000)`);
  fs.rmSync(file, {force: true}); fs.rmSync(small, {force: true}); fs.rmSync(large, {force: true});
  console.log(`film person credit rank profile: 5000-row build ${buildSteps} VM steps, dense ${a} at 200 and ${b} at 20000: ok`);
}
