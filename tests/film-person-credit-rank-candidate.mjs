// AIR-764: the unnumbered film_person_credit_record_by_rank admission on the repository chain head. Offline sqlite only.
// No number is reserved and no file is added under migrations/NNNN. The production operator is not extended here.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {CREDIT_SELECTION_SQL} from '../src/film-person-authority.js';
import {COLUMNS, DDL, INDEX, TABLE, buildCandidate, carrierBody, chainHead, numberedCarrier, statementsOf} from '../scripts/film-person-credit-rank-candidate.mjs';

const sha = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const run = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); assert.equal(r.status, 0, String(r.stderr)); return r; };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => new Set(sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map(row => row.name));
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const headInfo = chainHead();
assert.equal(numberedCarrier(), null, 'the rank index is not in the numbered chain');
assert.equal(headInfo.file, '0078_film_discovery_order.sql');
assert.equal(headInfo.version, 78);
const body = carrierBody();
assert.equal(body, DDL);
assert.equal(statementsOf(body).length, 1);
assert.equal(COLUMNS.length, 5);

const T = '2026-12-15T10:00:00.000Z';
const FILM = 'film:tmdb:1';
const PERSON = 'person:tmdb_actor/62';
const head = migrated(78);
assert.equal(version(head), 78);
const candidate = buildCandidate({predecessor: headInfo.version});
assert.equal(candidate.next, headInfo.version + 1, 'successor of the repository head only; 0079 is assigned to AIR-898 and is not this package');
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
  run(file, `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4999) INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT '${FILM}','${PERSON}','${PERSON}','actor',CASE WHEN i%2=0 THEN 'legacy' ELSE 'tmdb' END,i,NULL,NULL,'${T}' FROM n;`);
};
seed(head);
const credits = file => sql(file, `SELECT film_id, record_id, role, source, source_ordinal, character, source_value FROM ${TABLE} ORDER BY source_ordinal`);
const beforeCredits = sha(credits(head));
const beforeAuthority = sql(head, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1');
const beforeContract = sql(head, 'SELECT id, version FROM schema_contract');
assert.equal(sql(head, `SELECT COUNT(*) AS n FROM ${TABLE}`)[0].n, 5000);
assert.equal(names(head).has(INDEX), false);

async function applyBatch(file, statements) {
  const db = d1Standin(file);
  await db.batch(statements.map(text => db.prepare(text).bind()));
}

const buildCopy = copyOf(head);
const started = Date.now();
const built = sqliteSync([buildCopy], {input: '.stats vmstep\n' + DDL + '\n', encoding: 'utf8', maxBuffer: 1 << 28});
const buildSteps = Number((/VM-steps: (\d+)/.exec(String(built.stdout)) || [])[1]);
const buildMs = Date.now() - started;
assert.ok(buildSteps > 0 && buildSteps < 5_000_000, `index build on 5000 credits: ${buildSteps} VM steps, ${buildMs} ms`);
console.log('rank index build on 5000 credits:', buildSteps, 'VM steps,', buildMs, 'ms');
assert.equal(version(buildCopy), 78, 'measuring the CREATE INDEX alone does not bump the contract');
fs.rmSync(buildCopy, {force: true});

const applied = copyOf(head);
await applyBatch(applied, candidate.statements);
assert.equal(version(applied), 79);
assert.equal(sql(applied, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);
assert.equal(sql(applied, `SELECT sql FROM sqlite_master WHERE type='index' AND name='${INDEX}'`)[0].sql + ';', DDL);
assert.equal(sha(credits(applied)), beforeCredits, 'the credits are unchanged');
assert.deepEqual(sql(applied, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1'), beforeAuthority);
assert.equal(sql(applied, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
const plan = sqliteSync([applied], {input: 'EXPLAIN QUERY PLAN ' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',11,'${FILM}',11`) + ';', encoding: 'utf8'}).stdout;
assert.equal((plan.match(/SEARCH film_person_credit_record USING (COVERING )?INDEX film_person_credit_record_by_rank \(film_id=\? AND role=\? AND <expr>=\?\)/g) || []).length, 4, 'each rank probe seeks its rank\n' + plan);

const again = copyOf(applied);
await assert.rejects(applyBatch(again, candidate.statements));
assert.equal(version(again), 79);
assert.equal(sha(credits(again)), beforeCredits);
assert.equal(sql(again, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);

const wrong = copyOf(head);
run(wrong, 'DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version = 77 WHERE id = 1;');
run(wrong, "CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version < OLD.version BEGIN SELECT RAISE(ABORT, 'schema_contract_downgrade'); END;");
const wrongAttempt = copyOf(wrong);
await assert.rejects(applyBatch(wrongAttempt, candidate.statements));
assert.equal(version(wrongAttempt), 77);
assert.equal(names(wrongAttempt).has(INDEX), false);
assert.equal(sha(credits(wrongAttempt)), beforeCredits);
assert.deepEqual(sql(wrongAttempt, 'SELECT id, version FROM schema_contract'), [{id: 1, version: 77}]);

const collided = copyOf(head);
run(collided, `CREATE INDEX ${INDEX} ON ${TABLE} (film_id);`);
const collidedAttempt = copyOf(collided);
await assert.rejects(applyBatch(collidedAttempt, candidate.statements));
assert.equal(version(collidedAttempt), 78);
assert.equal(sql(collidedAttempt, `SELECT sql FROM sqlite_master WHERE name='${INDEX}'`)[0].sql, `CREATE INDEX ${INDEX} ON ${TABLE} (film_id)`);
assert.equal(sha(credits(collidedAttempt)), beforeCredits);
assert.deepEqual(sql(collidedAttempt, 'SELECT id, version FROM schema_contract'), beforeContract);

const late = copyOf(head);
await assert.rejects(applyBatch(late, [...candidate.statements, DDL]));
assert.equal(version(late), 78, 'a second CREATE after the bump rolls the batch back, including the version');
assert.equal(names(late).has(INDEX), false);
assert.equal(sha(credits(late)), beforeCredits);
assert.deepEqual(sql(late, 'SELECT id, version FROM schema_contract'), beforeContract);

const full = migrated();
assert.equal(version(full), headInfo.version);
seed(full);
await applyBatch(full, buildCandidate({predecessor: version(full)}).statements);
assert.equal(version(full), headInfo.version + 1);
assert.equal(sql(full, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
assert.equal(sql(full, `SELECT COUNT(*) AS n FROM ${TABLE}`)[0].n, 5000);
assert.deepEqual(sql(full, 'SELECT mode, generation FROM film_person_authority WHERE id=1'), [{mode: 'd1', generation: 2}]);
console.log('film person credit rank candidate: guard, unchanged credits, refusal and rollback: ok');
