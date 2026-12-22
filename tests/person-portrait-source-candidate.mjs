import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-898: numbered migration 0079 on predecessor 78. Later migrations may exist. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {readCanonicalPerson} from '../src/canonical-person-reader.js';
import {INDEX, TABLE, TRIGGERS, buildCandidate, carrierBody, chainHead, numberedCarrier, statementsOf} from '../scripts/person-portrait-source-candidate.mjs';

const sha = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => new Set(sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").map(row => row.name));
const otherDigest = file => sha(sql(file, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('" + [TABLE, INDEX, ...TRIGGERS, 'schema_contract'].join("','") + "') ORDER BY type, name"));
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const fails = (file, text) => { const r = run(file, text); assert.notEqual(r.status, 0, text); return String(r.stderr); };

const headInfo = chainHead();
const admitted = numberedCarrier();
assert.ok(admitted, '0079 is the numbered carrier');
assert.equal(admitted.file, '0079_person_portrait_source.sql');
assert.equal(admitted.version, 79);
assert.equal(headInfo.version >= 79, true);
const body = carrierBody();
assert.equal(statementsOf(body).length, 8, 'one table, one index, six triggers');
assert.equal(TRIGGERS.length, 6);

const T = '2026-12-15T10:00:00.000Z';
const PID = 'person:tmdb_actor/62';
const head = migrated(78);
assert.equal(version(head), 78);
const predecessor = 78;
const candidate = buildCandidate({predecessor});
assert.equal(candidate.next, 79);
assert.deepEqual(statementsOf(admitted.text), candidate.statements, 'the numbered file is the generated guard, carrier and bump');
assert.equal(candidate.statements[0].startsWith('INSERT INTO schema_contract'), true);
assert.equal(candidate.statements.at(-1).startsWith('UPDATE schema_contract'), true);
assert.ok(candidate.text.includes(body));
assert.equal(/\?/.test(candidate.statements.join('\n')), false);

const seedFilm = file => run(file, `INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb:1', 2, 'tmdb:1', 'Alpha', '${T}');`);
const openMarker = file => run(file, `UPDATE film_person_baseline SET state='loading', reference='t', updated_at='${T}' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1', generation=2 WHERE id=1;`);
const seedPerson = file => {
  run(file, `INSERT INTO person (id, role_id, contract_version, updated_at) VALUES ('${PID}', 'tmdb_actor/62', 1, '${T}');`);
  run(file, `INSERT INTO person_record (record_id, person_id, source, created_at, updated_at) VALUES ('${PID}', '${PID}', 'tmdb', '${T}', '${T}');`);
};
seedFilm(head);
const beforeAuthority = sql(head, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1');
const beforeFilms = sql(head, 'SELECT id, original_title FROM film ORDER BY id');
const beforeOther = otherDigest(head);
assert.equal(names(head).has(TABLE), false);

async function applyBatch(file, statements) {
  const db = d1Standin(file);
  await db.batch(statements.map(text => db.prepare(text).bind()));
}

const applied = copyOf(head);
await applyBatch(applied, candidate.statements);
assert.equal(version(applied), 79);
assert.equal(sql(applied, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);
assert.equal(sql(applied, `SELECT COUNT(*) AS n FROM ${TABLE}`)[0].n, 0);
assert.equal(sql(applied, `SELECT sql FROM sqlite_master WHERE type='table' AND name='${TABLE}'`)[0].sql.includes('STRICT'), true);
assert.equal(sql(applied, `SELECT sql FROM sqlite_master WHERE name='${INDEX}'`)[0].sql.includes(INDEX), true);
for (const trigger of TRIGGERS) assert.equal(sql(applied, `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name='${trigger}'`)[0].n, 1);
assert.deepEqual(sql(applied, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1'), beforeAuthority);
assert.deepEqual(sql(applied, 'SELECT id, original_title FROM film ORDER BY id'), beforeFilms);
assert.equal(otherDigest(applied), beforeOther);
assert.equal(sql(applied, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
const clean = copyOf(applied);

openMarker(applied);
seedPerson(applied);
const absent = copyOf(head);
openMarker(absent);
seedPerson(absent);
const emptyPortrait = {reference: null, source: null, license: null, attribution: null, licenseUrl: null, status: 'absent', recordId: null};
assert.deepEqual((await readCanonicalPerson({DB: d1Standin(absent)}, PID)).portrait, emptyPortrait);
assert.deepEqual((await readCanonicalPerson({DB: d1Standin(applied)}, PID)).portrait, emptyPortrait, 'an empty table is the same absent portrait as a missing table');
const mismatch = fails(applied, `INSERT INTO ${TABLE} (record_id,person_id,source,status,observed_at,updated_at) VALUES ('${PID}','person:tmdb_actor/1','tmdb','absent','${T}','${T}');`);
assert.match(mismatch, /person_record_membership/);
run(applied, `INSERT INTO ${TABLE} (record_id,person_id,source,status,reference,observed_at,updated_at) VALUES ('${PID}','${PID}','tmdb','present','https://image.tmdb.org/t/p/w500/bw.jpg','${T}','${T}');`);
assert.equal(sql(applied, `SELECT COUNT(*) AS n FROM ${TABLE}`)[0].n, 1);
assert.equal((await readCanonicalPerson({DB: d1Standin(applied)}, PID)).portrait.status, 'present');
const immutable = fails(applied, `UPDATE ${TABLE} SET source='wikidata' WHERE record_id='${PID}';`);
assert.match(immutable, /person_portrait_source_immutable/);
run(applied, "UPDATE film_person_authority SET cutover='held', generation=3 WHERE id=1;");
const heldUpdate = fails(applied, `UPDATE ${TABLE} SET status='absent', reference=NULL WHERE record_id='${PID}';`);
assert.match(heldUpdate, /canonical_person_marker/);
const heldInsert = fails(applied, `INSERT INTO ${TABLE} (record_id,person_id,source,status,observed_at,updated_at) VALUES ('${PID}','${PID}','wikidata','absent','${T}','${T}');`);
assert.match(heldInsert, /canonical_person_marker/);
const deleted = fails(applied, `DELETE FROM ${TABLE} WHERE record_id='${PID}';`);
assert.match(deleted, /canonical_person_marker/);
assert.equal(sql(applied, `SELECT status FROM ${TABLE} WHERE record_id='${PID}'`)[0].status, 'present', 'a held marker refuses update, insert and delete and keeps the row');

const again = copyOf(clean);
await assert.rejects(applyBatch(again, candidate.statements));
assert.equal(version(again), 79);
assert.equal(sql(again, `SELECT COUNT(*) AS n FROM ${TABLE}`)[0].n, 0);
assert.equal(sql(again, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);
assert.deepEqual(sql(again, 'SELECT id, original_title FROM film ORDER BY id'), beforeFilms);

const wrong = copyOf(head);
run(wrong, 'DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version = 77 WHERE id = 1;');
run(wrong, "CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version < OLD.version BEGIN SELECT RAISE(ABORT, 'schema_contract_downgrade'); END;");
const wrongAttempt = copyOf(wrong);
await assert.rejects(applyBatch(wrongAttempt, candidate.statements));
assert.equal(version(wrongAttempt), 77);
assert.equal(names(wrongAttempt).has(TABLE), false);
assert.equal(sql(wrongAttempt, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);
assert.deepEqual(sql(wrongAttempt, 'SELECT id, original_title FROM film ORDER BY id'), beforeFilms);

const partial = copyOf(head);
run(partial, `CREATE TABLE ${TABLE} (record_id TEXT PRIMARY KEY);`);
const partialAttempt = copyOf(partial);
await assert.rejects(applyBatch(partialAttempt, candidate.statements));
assert.equal(version(partialAttempt), 78);
assert.equal(sql(partialAttempt, `SELECT sql FROM sqlite_master WHERE name='${TABLE}'`)[0].sql.includes('STRICT'), false, 'a conflicting object is not replaced');
assert.equal(sql(partialAttempt, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);

const collided = copyOf(head);
run(collided, `CREATE TRIGGER ${TRIGGERS[0]} BEFORE UPDATE ON film FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'stray'); END;`);
const collidedAttempt = copyOf(collided);
await assert.rejects(applyBatch(collidedAttempt, candidate.statements));
assert.equal(version(collidedAttempt), 78);
assert.equal(names(collidedAttempt).has(TABLE), false);
assert.equal(sql(collidedAttempt, `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name='${TRIGGERS[0]}'`)[0].n, 1, 'the pre-existing trigger name is left in place');
assert.deepEqual(sql(collidedAttempt, 'SELECT id, original_title FROM film ORDER BY id'), beforeFilms);

const late = copyOf(head);
const lateStatements = [...candidate.statements, candidate.statements.find(text => text.startsWith('CREATE TRIGGER ' + TRIGGERS[0]))];
await assert.rejects(applyBatch(late, lateStatements));
assert.equal(version(late), 78, 'a failure after the table is created rolls the batch back, including the version');
assert.equal(names(late).has(TABLE), false);
assert.equal(names(late).has(INDEX), false);
for (const trigger of TRIGGERS) assert.equal(names(late).has(trigger), false);
assert.equal(sql(late, 'SELECT COUNT(*) AS n FROM schema_contract')[0].n, 1);
assert.deepEqual(sql(late, 'SELECT id, original_title FROM film ORDER BY id'), beforeFilms);

const full = migrated();
assert.equal(version(full), headInfo.version);
assert.equal(version(full) >= 79, true);
seedFilm(full);
assert.equal(sql(full, `SELECT COUNT(*) AS n FROM ${TABLE}`)[0].n, 0);
assert.equal(sql(full, 'PRAGMA integrity_check')[0].integrity_check, 'ok');
assert.equal(sql(full, 'SELECT COUNT(*) AS n FROM film')[0].n, 1);
assert.deepEqual(sql(full, 'SELECT mode, generation FROM film_person_authority WHERE id=1'), [{mode: 'r2', generation: 0}]);
