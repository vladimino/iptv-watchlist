import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-764: 0080 is the admitted film_person_credit_record_by_rank carrier. The builder still follows the live chain head.
// Offline sqlite only. Applying 0080 to production is a separate owner GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {CREDIT_SELECTION_SQL} from '../src/film-person-authority.js';
import {COLUMNS, DDL, INDEX, TABLE, buildCandidate, carrierBody, chainHead, numberedCarrier, statementsOf} from '../scripts/film-person-credit-rank-candidate.mjs';

const run = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); assert.equal(r.status, 0, String(r.stderr)); return r; };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => new Set(sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map(row => row.name));
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const headInfo = chainHead();
const numbered = numberedCarrier();
assert.equal(numbered.file, '0080_film_person_credit_record_rank.sql');
assert.equal(numbered.version, 80);
assert.ok(headInfo.version >= 80, 'the chain head may grow past 0080; the admitted carrier stays 0080');
assert.deepEqual(statementsOf(numbered.text), buildCandidate({predecessor: 79}).statements);
const body = carrierBody();
assert.equal(body, DDL);
assert.equal(statementsOf(body).length, 1);
assert.equal(COLUMNS.length, 5);
const growth = buildCandidate({predecessor: headInfo.version});
assert.equal(growth.next, headInfo.version + 1, 'a later head gets its own successor; 0080 stays the admitted rank file');

const T = '2026-12-15T10:00:00.000Z';
const FILM = 'film:tmdb:1';
const PERSON = 'person:tmdb_actor/62';
const PREDECESSOR = 79;
const head = migrated(PREDECESSOR);
assert.equal(version(head), PREDECESSOR);
const candidate = buildCandidate({predecessor: PREDECESSOR});
assert.equal(candidate.next, 80);
assert.equal(candidate.statements.length, 3);
assert.equal(candidate.statements[0].startsWith('INSERT INTO schema_contract'), true);
assert.equal(candidate.statements[1] + ';', DDL);
assert.equal(candidate.statements.at(-1).startsWith('UPDATE schema_contract'), true);
assert.equal(/\?/.test(candidate.statements.join('\n')), false);

const openMarker = file => run(file, `UPDATE film_person_baseline SET state='loading', reference='t', updated_at='${T}' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1', generation=2 WHERE id=1;`);
const seed = file => {
  openMarker(file);
  run(file, `INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('${FILM}', 2, 'tmdb:1', 'Alpha', '${T}');`);
  run(file, `INSERT INTO person (id, role_id, contract_version, updated_at) VALUES ('${PERSON}', 'tmdb_actor/62', 1, '${T}');`);
  run(file, `INSERT INTO person_record (record_id, person_id, source, created_at, updated_at) VALUES ('${PERSON}', '${PERSON}', 'tmdb', '${T}', '${T}');`);
  run(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${PERSON}','${PERSON}','actor','legacy',0,NULL,NULL,'${T}'),('${FILM}','${PERSON}','${PERSON}','actor','tmdb',1,'Имя',NULL,'${T}');`);
};
seed(head);
const credits = file => sql(file, `SELECT COUNT(*) AS n, MIN(source_ordinal) AS lo, MAX(source) AS hi FROM ${TABLE}`);
const beforeCredits = credits(head);
const beforeAuthority = sql(head, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1');
const beforeContract = sql(head, 'SELECT id, version FROM schema_contract');
assert.equal(beforeCredits[0].n, 2);
assert.equal(names(head).has(INDEX), false);

async function applyBatch(file, statements) {
  const db = d1Standin(file);
  await db.batch(statements.map(text => db.prepare(text).bind()));
}

const applied = copyOf(head);
await applyBatch(applied, candidate.statements);
assert.equal(version(applied), 80);
assert.equal(sql(applied, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);
assert.equal(sql(applied, `SELECT sql FROM sqlite_master WHERE type='index' AND name='${INDEX}'`)[0].sql + ';', DDL);
assert.deepEqual(credits(applied), beforeCredits, 'the credit count and bounds are unchanged');
assert.deepEqual(sql(applied, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1'), beforeAuthority);
assert.equal(sql(applied, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
const plan = sqliteSync([applied], {input: 'EXPLAIN QUERY PLAN ' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',11,'${FILM}',11`) + ';', encoding: 'utf8'}).stdout;
assert.equal((plan.match(/SEARCH film_person_credit_record USING (COVERING )?INDEX film_person_credit_record_by_rank \(film_id=\? AND role=\? AND <expr>=\?\)/g) || []).length, 4, 'each rank probe seeks its rank\n' + plan);

const again = copyOf(applied);
await assert.rejects(applyBatch(again, candidate.statements));
assert.equal(version(again), 80);
assert.deepEqual(credits(again), beforeCredits);
assert.equal(sql(again, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);

const wrong = copyOf(head);
run(wrong, 'DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version = ' + (PREDECESSOR - 1) + ' WHERE id = 1;');
run(wrong, "CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version < OLD.version BEGIN SELECT RAISE(ABORT, 'schema_contract_downgrade'); END;");
const wrongAttempt = copyOf(wrong);
await assert.rejects(applyBatch(wrongAttempt, candidate.statements));
assert.equal(version(wrongAttempt), PREDECESSOR - 1);
assert.equal(names(wrongAttempt).has(INDEX), false);
assert.deepEqual(credits(wrongAttempt), beforeCredits);
assert.deepEqual(sql(wrongAttempt, 'SELECT id, version FROM schema_contract'), [{id: 1, version: PREDECESSOR - 1}]);

const collided = copyOf(head);
run(collided, `CREATE TABLE ${INDEX} (id INTEGER);`);
const collidedAttempt = copyOf(collided);
await assert.rejects(applyBatch(collidedAttempt, candidate.statements));
assert.equal(version(collidedAttempt), PREDECESSOR);
assert.equal(sql(collidedAttempt, `SELECT type FROM sqlite_master WHERE name='${INDEX}'`)[0].type, 'table', 'a non-index object of the same name is left in place');
assert.deepEqual(credits(collidedAttempt), beforeCredits);
assert.deepEqual(sql(collidedAttempt, 'SELECT id, version FROM schema_contract'), beforeContract);

const late = copyOf(head);
await assert.rejects(applyBatch(late, [...candidate.statements, DDL]));
assert.equal(version(late), PREDECESSOR, 'a second CREATE after the bump rolls the batch back, including the version');
assert.equal(names(late).has(INDEX), false);
assert.deepEqual(credits(late), beforeCredits);
assert.deepEqual(sql(late, 'SELECT id, version FROM schema_contract'), beforeContract);

const full = migrated();
assert.equal(version(full), headInfo.version);
assert.equal(sql(full, `SELECT sql FROM sqlite_master WHERE name='${INDEX}'`)[0].sql + ';', DDL, 'the numbered chain already carries the admitted index');
seed(full);
assert.equal(sql(full, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
assert.equal(sql(full, `SELECT COUNT(*) AS n FROM ${TABLE}`)[0].n, 2);
assert.deepEqual(sql(full, 'SELECT mode, generation FROM film_person_authority WHERE id=1'), [{mode: 'd1', generation: 2}]);
console.log('film person credit rank candidate: guard, unchanged credits, refusal and rollback: ok');
