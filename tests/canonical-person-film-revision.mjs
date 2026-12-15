// AIR-764: a credit insert or a holder move bumps every affected Film once, in the same batch as the Person.
// Offline scratch sqlite. The catalog reader is not under test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';

const AT = '2026-12-15T16:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/ada';
const FILM = 'film:tmdb:1', OTHER = 'film:tmdb:2';
const chain = migrated();
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
exec(chain, `
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${FILM}',1,'tmdb:1','${AT}'),('${OTHER}',1,'tmdb:2','${AT}');
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${TA}','tmdb_actor/190',1,'${AT}'),('${TD}','tmdb_director/190',1,'${AT}'),('${LA}','actor/ada',1,'${AT}');
`);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-f' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const envOf = file => ({DB: d1Standin(file)});
const q = (file, text) => sql(file, text);
const filmRev = (file, id) => Number(q(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='${id}'),0) r`)[0].r);
const personRev = (file, id) => Number(q(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const creditRow = (filmId, role, source) => ({filmId, role, source, sourceOrdinal: 0, observedAt: AT});
const evidence = (id, scheme, value, source) => ({scheme, value, trusted: true, source, obtained: 'credit', observedAt: AT});
const write = (file, personId, credits, expected) => Store.writeRecordEvidence(envOf(file), {
  personId, expectedRevision: expected, at: AT,
  records: [{recordId: personId, source: personId.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd', externalIds: [evidence(personId, personId.startsWith('person:tmdb') ? 'tmdb_person' : 'letterboxd_person', personId.split('/')[1], personId.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd')], aliases: [], credits}],
});

{
  const file = copyOf(chain);
  await write(file, TA, [creditRow(FILM, 'actor', 'tmdb'), creditRow(FILM, 'director', 'tmdb'), creditRow(OTHER, 'actor', 'tmdb')], 0);
  assert.equal(filmRev(file, FILM), 1, 'two credits of one film are one bump');
  assert.equal(filmRev(file, OTHER), 1);
  const before = filmRev(file, FILM);
  await write(file, TA, [creditRow(FILM, 'actor', 'tmdb')], personRev(file, TA));
  assert.equal(filmRev(file, FILM), before, 'a stored replay does not bump the film');
  const standin = d1Standin(file, {onBatch: async () => { exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='film' AND id='${OTHER}'`); }});
  await assert.rejects(() => Store.writeRecordEvidence({DB: standin}, {
    personId: TA, expectedRevision: personRev(file, TA), at: AT,
    records: [{recordId: TA, source: 'tmdb', externalIds: [], aliases: [], credits: [creditRow(OTHER, 'director', 'tmdb')]}],
  }), error => /film_person_/.test(error.code || error.message));
  assert.equal(Number(q(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='${OTHER}' AND role='director'`)[0].n), 0);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  await write(file, TA, [creditRow(OTHER, 'actor', 'tmdb')], 0);
  await write(file, TD, [creditRow(FILM, 'director', 'tmdb')], 0);
  const filmBefore = filmRev(file, FILM), otherBefore = filmRev(file, OTHER);
  await Members.mergePersons(envOf(file), {mergeId: 'm:same', personIds: [TA, TD], expectedRevisions: {[TA]: personRev(file, TA), [TD]: personRev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  assert.equal(filmRev(file, FILM), filmBefore + 1, 'the film whose holder moved is bumped once');
  assert.equal(filmRev(file, OTHER), otherBefore, 'a film whose credit did not move stays');
  const again = filmRev(file, FILM);
  await Members.mergePersons(envOf(file), {mergeId: 'm:same', personIds: [TA, TD], expectedRevisions: {[TA]: 0, [TD]: 0}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  assert.equal(filmRev(file, FILM), again, 'replaying the merge does not bump');
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  const bridge = (id, source) => ({scheme: 'imdb_nm', value: 'nm0000001', trusted: true, source, obtained: 'external_ids', observedAt: AT});
  await Store.writeRecordEvidence(envOf(file), {personId: TA, expectedRevision: 0, at: AT, records: [{recordId: TA, source: 'tmdb', externalIds: [evidence(TA, 'tmdb_person', '190', 'tmdb'), bridge(TA, 'tmdb')], aliases: [], credits: [creditRow(FILM, 'actor', 'tmdb')]}]});
  await Store.writeRecordEvidence(envOf(file), {personId: LA, expectedRevision: 0, at: AT, records: [{recordId: LA, source: 'letterboxd', externalIds: [evidence(LA, 'letterboxd_person', 'ada', 'letterboxd'), bridge(LA, 'letterboxd')], aliases: [], credits: [creditRow(OTHER, 'actor', 'letterboxd')]}]});
  await Members.mergePersons(envOf(file), {mergeId: 'm:bridge', personIds: [TA, LA], expectedRevisions: {[TA]: personRev(file, TA), [LA]: personRev(file, LA)}, basis: 'external_bridge', evidence: {note: 'fixture'}, at: AT});
  const moved = filmRev(file, OTHER), stayed = filmRev(file, FILM);
  await Members.splitPerson(envOf(file), {splitId: 's:bridge', personId: TA, expectedRevision: personRev(file, TA), separate: [LA], reverts: 'm:bridge', at: AT});
  assert.equal(filmRev(file, OTHER), moved + 1, 'splitting the holder back bumps that film once');
  assert.equal(filmRev(file, FILM), stayed, 'a film whose credit did not move stays');
  await Members.splitPerson(envOf(file), {splitId: 's:bridge', personId: TA, expectedRevision: 0, separate: [LA], reverts: 'm:bridge', at: AT});
  assert.equal(filmRev(file, OTHER), moved + 1, 'replaying the split does not bump');
  assert.equal(filmRev(file, FILM), stayed);
  fs.rmSync(file, {force: true});
}

fs.rmSync(chain, {force: true});
console.log('canonical-person-film-revision: ok');
