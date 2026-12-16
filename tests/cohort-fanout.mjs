// AIR-764 attribution slice: the deterministic credit fan-out of tests/support/cohort-fanout.mjs. Pure; no database. The sizes it reports are quoted in the evidence, so they are pinned here.
import assert from 'node:assert/strict';
import {KINDS, plan, fanoutSql, oracle, stats} from './support/cohort-fanout.mjs';

assert.deepEqual(KINDS, ['control', 'e6', 'dense50']);
assert.equal(plan('control'), null, 'the control is the original four-person fixture, not a plan');
assert.throws(() => plan('x'), /AIR764_FANOUT/);

const e6 = plan('e6'), dense = plan('dense50');
assert.deepEqual(stats(e6), {kind: 'e6', films: 1100, creditRows: 20354, directorCredits: 1467, actorCredits: 18887, uniqueHolders: 15269, personRecords: 15269, nameFacts: 15269,
  creditsPerFilm: {min: 11, median: 19, mean: 18.5, max: 26}, castCapPerRole: 200, readBatchFilms: 8});
assert.deepEqual(stats(dense), {kind: 'dense50', films: 1100, creditRows: 55000, directorCredits: 2200, actorCredits: 52800, uniqueHolders: 41262, personRecords: 41262, nameFacts: 41262,
  creditsPerFilm: {min: 50, median: 50, mean: 50, max: 50}, castCapPerRole: 200, readBatchFilms: 8});
for (const p of [e6, dense]) {
  const share = p.persons.length / p.perFilm.flat().length;
  assert.ok(share > 0.74 && share < 0.76, 'about 75% of credit slots are a new Person (E6: 6,452 of 8,600), got ' + share);
  p.perFilm.forEach((list, i) => {
    assert.deepEqual(list.map(c => c.ordinal), list.map((_, n) => n), 'ordinals run 0..n-1 in credit order, film ' + i);
    for (const role of ['director', 'actor']) {const ids = list.filter(c => c.role === role).map(c => c.person.id); assert.equal(new Set(ids).size, ids.length, 'no person twice in one film and role, film ' + i);}
    assert.ok(list.filter(c => c.role === 'director').length >= 1 && list.filter(c => c.role === 'actor').length <= 200, 'the 200 cap per role is not reached');
  });
}
assert.deepEqual(plan('e6').perFilm[7].map(c => c.person.id), e6.perFilm[7].map(c => c.person.id), 'deterministic');
const cast = oracle(e6);
assert.equal(Object.keys(cast).length, 1100);
assert.deepEqual(Object.keys(cast.c0.directors[0]), ['id', 'name', 'holder', 'original'], 'the key order of the reader response');
assert.equal(cast.c0.directors.length + cast.c0.actors.length, e6.perFilm[0].length);
const sql = fanoutSql(e6, '2026-12-15T10:00:00.000Z');
for (const table of ['person', 'person_record', 'person_record_alias', 'film_person_credit_record']) assert.ok(sql.includes('INSERT INTO ' + table + ' '), table);
assert.ok(!/DELETE|UPDATE/.test(sql), 'inserts only');
console.log('cohort-fanout: ok');
