// AIR-1287 read cost: the removal read equals its first form (below) and reads rows in proportion to the Film's credits and list, not to the `person_key_claim` table. Offline: the real schema and the local D1 engine of workerd.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {staleTmdbCredits} from '../src/catalog-enrichment-credit-removal.js';

const AT = '2026-12-30T00:00:00.000Z', CREDITS = 120, CLAIMS = 20000, FILM = 'film:read-cost';
const holder = id => `COALESCE((SELECT m.person_id FROM person_record m WHERE m.record_id=${id}),(SELECT d.to_person_id FROM person_redirect d WHERE d.from_id=${id}),${id})`;
// the statement as first delivered (ADR 0323)
const BEFORE = `WITH e(p,r) AS (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)),
 kept(p,r) AS (SELECT ${holder('e.p')},e.r FROM e UNION SELECT k.person_id,e.r FROM e JOIN person_key_claim k ON k.scheme='tmdb_person' AND k.value=substr(e.p,instr(e.p,'/')+1)) SELECT c.person_id AS personId,c.role AS role FROM film_person_credit c WHERE c.film_id=? AND (c.person_id GLOB 'person:tmdb_actor/*' OR c.person_id GLOB 'person:tmdb_director/*')
 AND c.role IN (SELECT DISTINCT json_extract(value,'$[1]') FROM json_each(?))
 AND NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE json_extract(e.value,'$[0]')=c.person_id AND json_extract(e.value,'$[1]')=c.role) AND NOT EXISTS (SELECT 1 FROM kept WHERE kept.p=${holder('c.person_id')} AND kept.r=c.role)`;

const file = migrated(), seed = [`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`,
// the claims here are seeded without their evidence rows: the read under test never looks at them
'DROP TRIGGER person_key_claim_evidence;'];
const person = id => seed.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${AT}');`);
const record = (id, to) => seed.push(`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${to}','${id.includes('tmdb') ? 'tmdb' : 'letterboxd'}','${AT}','${AT}');`);
seed.push(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${FILM}',1,'${AT}');`);
const list = [], stale = [];
for (let n = 0; n < CREDITS; n += 1) {
  const role = n % 10 === 0 ? 'director' : 'actor', own = `person:tmdb_${role === 'director' ? 'director' : 'actor'}/${n}`, shape = n % 6;
  person(own);
  // 0 listed as stored; 1 gone; 2 listed under a record of the same holder; 3 listed id redirected to the stored one; 4 listed key claimed by the stored holder; 5 gone, a Letterboxd credit
  let stored = own;
  if (shape === 5) { stored = 'person:actor/n' + n; person(stored); }
  if (shape === 2) { record(own, own); const listed = 'person:tmdb_actor/' + (100000 + n); person(listed); record(listed, own); list.push([listed, role]); }
  if (shape === 3) { const listed = 'person:tmdb_actor/' + (200000 + n); person(listed); seed.push(`INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('${listed}','${own}','${AT}');`); list.push([listed, role]); }
  if (shape === 4) { seed.push(`INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('tmdb_person','${300000 + n}','${own}',1);`); list.push(['person:tmdb_actor/' + (300000 + n), role]); }
  if (shape === 0) list.push([own, role]);
  if (shape === 1) stale.push(own + '|' + role);
  seed.push(`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${FILM}','${stored}','${role}',${n});`);
}
for (let n = 0; n < CLAIMS; n += 1) { const id = 'person:tmdb_actor/' + (1000000 + n); person(id); seed.push(`INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('tmdb_person','${1000000 + n}','${id}',1);`); }
const written = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=OFF;\nBEGIN;\n' + seed.join('\n') + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
assert.equal(written.status, 0, written.stderr);
assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM film_person_credit')[0].n), CREDITS);

const d1 = await workerdD1(file);
try {
  const expected = list.map(([personId, role]) => ({personId, role})), pairs = JSON.stringify(list);
  const keys = rows => rows.map(row => row.personId + '|' + row.role).sort();
  d1.take();
  const old = keys((await d1.DB.prepare(BEFORE).bind(pairs, FILM, pairs, pairs).all()).results), oldRead = d1.take().rowsRead;
  const got = keys(await staleTmdbCredits({DB: d1.DB}, {filmId: FILM, expected, persons: true})), read = d1.take().rowsRead;
  assert.deepEqual(got, old, 'the same pairs');
  assert.deepEqual(got, [...stale].sort(), 'only the credits the list no longer names');
  // a role the list names nobody of is left alone, and a Person listed only in the other role is not kept: the same answers as before
  for (const other of [list.filter(item => item[1] === 'actor'), list.map(([id, role]) => [id, role === 'actor' ? 'director' : 'actor']), [list[0]]]) {
    const bound = JSON.stringify(other);
    const before = keys((await d1.DB.prepare(BEFORE).bind(bound, FILM, bound, bound).all()).results);
    assert.deepEqual(keys(await staleTmdbCredits({DB: d1.DB}, {filmId: FILM, expected: other.map(([personId, role]) => ({personId, role})), persons: true})), before);
    assert.ok(before.length > 0);
  }
  assert.ok(oldRead > CLAIMS * 10, `the fixture reproduces the claim scan: ${oldRead}`);
  assert.ok(read <= (CREDITS + list.length) * 200 && read < CLAIMS, `rows read ${read}`);
  console.log(`credit removal read: same ${got.length} pairs, rows read ${oldRead} -> ${read}`);
} finally { await d1.close(); }
