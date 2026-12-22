import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-764: a credit insert or a holder move bumps every affected Film once, in the same batch as the Person.
// Offline scratch sqlite. The catalog reader is not under test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import {mergeFilms, mutateFilm} from '../src/canonical-mutations.js';
import {catalogEmbeddedCast} from '../src/canonical-catalog-reader.js';

const AT = '2026-12-15T16:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/ada';
const FILM = 'film:tmdb:1', OTHER = 'film:tmdb:2';
const chain = migrated();
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
exec(chain, `
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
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
const winFilm = (file, id) => mutateFilm({DB: d1Standin(file)}, {id, expectedRevision: filmRev(file, id), at: AT, film: {contractVersion: 1, originalTitle: 'Won'}});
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
  const personAtRace = personRev(file, TA), otherAtRace = filmRev(file, OTHER);
  const standin = d1Standin(file, {onBatch: () => winFilm(file, OTHER)});
  await assert.rejects(() => Store.writeRecordEvidence({DB: standin}, {
    personId: TA, expectedRevision: personAtRace, at: AT,
    records: [{recordId: TA, source: 'tmdb', externalIds: [], aliases: [], credits: [creditRow(OTHER, 'director', 'tmdb')]}],
  }), error => error.code === 'film_person_revision_conflict');
  assert.equal(Number(q(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='${OTHER}' AND role='director'`)[0].n), 0);
  assert.equal(filmRev(file, OTHER), otherAtRace + 1);
  assert.equal(q(file, `SELECT original_title t FROM film WHERE id='${OTHER}'`)[0].t, 'Won');
  assert.equal(personRev(file, TA), personAtRace);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:3',1,'tmdb:3','${AT}');`);
  await write(file, TA, [creditRow(OTHER, 'actor', 'tmdb')], 0);
  await write(file, TD, [creditRow(FILM, 'director', 'tmdb'), creditRow('film:tmdb:3', 'actor', 'tmdb')], 0);
  const filmBefore = filmRev(file, FILM), otherBefore = filmRev(file, OTHER), thirdBefore = filmRev(file, 'film:tmdb:3');
  await Members.mergePersons(envOf(file), {mergeId: 'm:same', personIds: [TA, TD], expectedRevisions: {[TA]: personRev(file, TA), [TD]: personRev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  assert.equal(filmRev(file, FILM), filmBefore + 1, 'each film whose holder moved is bumped once');
  assert.equal(filmRev(file, 'film:tmdb:3'), thirdBefore + 1, 'a second moved film is bumped once in the same command');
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

{
  const file = copyOf(chain);
  await write(file, TA, [creditRow(FILM, 'actor', 'tmdb')], 0);
  const filmBefore = filmRev(file, FILM), personBefore = personRev(file, TA);
  await Store.writeRecordEvidence(envOf(file), {personId: TA, expectedRevision: personBefore, at: AT, records: [{recordId: TA, source: 'tmdb', externalIds: [], aliases: [{kind: 'name', value: 'Alias only', source: 'tmdb', type: 'credit', observedAt: AT}], credits: [creditRow(FILM, 'actor', 'tmdb')]}]});
  assert.equal(filmRev(file, FILM), filmBefore, 'a stored credit beside a new alias does not bump the film');
  assert.equal(personRev(file, TA), personBefore + 1);
  const otherBefore = filmRev(file, OTHER);
  await write(file, TA, [creditRow(FILM, 'actor', 'tmdb'), creditRow(OTHER, 'actor', 'tmdb')], personRev(file, TA));
  assert.equal(filmRev(file, FILM), filmBefore, 'the stored credit is not in the effect set');
  assert.equal(filmRev(file, OTHER), otherBefore + 1, 'only the new credit bumps its film');
  await Store.writeRecordEvidence(envOf(file), {personId: TA, expectedRevision: personRev(file, TA), at: AT, records: [{recordId: TA, source: 'tmdb', externalIds: [], aliases: [], credits: [{...creditRow(OTHER, 'actor', 'tmdb'), character: 'Ada'}]}]});
  assert.equal(filmRev(file, OTHER), otherBefore + 2, 'filling a null character is a credit change');
  const digest = 'a'.repeat(64);
  const planned = personRev(file, TA);
  exec(file, `INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'${AT}'); INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${digest}','${digest}','${AT}'); INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('req-film-1','person_evidence','test','person','${TA}','${digest}',${planned},2,'pending',1,'${AT}','${AT}','${AT}');`);
  const receiptFilm = filmRev(file, OTHER);
  await Store.writeRecordEvidence(envOf(file), {personId: TA, expectedRevision: planned, at: AT, receiptMark: {requestId: 'req-film-1', attempt: 1, now: AT, target: {kind: 'person', id: TA}}, records: [{recordId: TA, source: 'tmdb', externalIds: [], aliases: [], credits: [creditRow(OTHER, 'actor', 'tmdb')]}]});
  assert.equal(filmRev(file, OTHER), receiptFilm, 'a receipt on an unchanged credit bumps the person only');
  assert.equal(Number(q(file, "SELECT applied_revision n FROM canonical_write_receipt WHERE request_id='req-film-1'")[0].n), planned + 1);
  const plannedLoss = personRev(file, TA), filmAtLoss = filmRev(file, FILM);
  exec(file, `INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('req-film-2','person_evidence','test','person','${TA}','${digest}',${plannedLoss},2,'pending',1,'${AT}','${AT}','${AT}');`);
  const losing = d1Standin(file, {onBatch: () => winFilm(file, FILM)});
  await assert.rejects(() => Store.writeRecordEvidence({DB: losing}, {personId: TA, expectedRevision: plannedLoss, at: AT, receiptMark: {requestId: 'req-film-2', attempt: 1, now: AT, target: {kind: 'person', id: TA}}, records: [{recordId: TA, source: 'tmdb', externalIds: [], aliases: [], credits: [creditRow(FILM, 'director', 'tmdb')]}]}), error => error.code === 'film_person_revision_conflict');
  assert.equal(filmRev(file, FILM), filmAtLoss + 1);
  assert.equal(q(file, `SELECT original_title t FROM film WHERE id='${FILM}'`)[0].t, 'Won');
  assert.equal(personRev(file, TA), plannedLoss);
  assert.equal(Number(q(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='${FILM}' AND role='director'`)[0].n), 0);
  assert.equal(q(file, "SELECT state, applied_revision FROM canonical_write_receipt WHERE request_id='req-film-2'")[0].state, 'pending');
  assert.equal(q(file, "SELECT applied_revision a FROM canonical_write_receipt WHERE request_id='req-film-2'")[0].a, null);
  const drift = d1Standin(file, {onBatch: async () => { exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('${FILM}','${TA}','${TA}','director','tmdb',0,'${AT}');`); }});
  const personAtDrift = personRev(file, TA), filmAtDrift = filmRev(file, FILM);
  await assert.rejects(() => Store.writeRecordEvidence({DB: drift}, {personId: TA, expectedRevision: personAtDrift, at: AT, records: [{recordId: TA, source: 'tmdb', externalIds: [], aliases: [], credits: [creditRow(FILM, 'director', 'tmdb')]}]}), error => error.code === 'film_person_precondition');
  assert.equal(personRev(file, TA), personAtDrift);
  assert.equal(filmRev(file, FILM), filmAtDrift);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  await write(file, TA, [creditRow(OTHER, 'actor', 'tmdb')], 0);
  await write(file, TD, [creditRow(FILM, 'director', 'tmdb')], 0);
  const filmBefore = filmRev(file, FILM), personBefore = personRev(file, TA);
  const raced = d1Standin(file, {onBatch: () => winFilm(file, FILM)});
  await assert.rejects(() => Members.mergePersons({DB: raced}, {mergeId: 'm:race', personIds: [TA, TD], expectedRevisions: {[TA]: personRev(file, TA), [TD]: personRev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT}), error => error.code === 'film_person_revision_conflict');
  assert.equal(q(file, `SELECT original_title t FROM film WHERE id='${FILM}'`)[0].t, 'Won', 'the real film writer committed and the merge rolled back');
  assert.equal(personRev(file, TA), personBefore);
  assert.equal(Number(q(file, "SELECT COUNT(*) n FROM person_merge")[0].n), 0);
  const stale = d1Standin(file, {onBatch: async () => { exec(file, `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`); }});
  await assert.rejects(() => Members.mergePersons({DB: stale}, {mergeId: 'm:stale', personIds: [TA, TD], expectedRevisions: {[TA]: personRev(file, TA), [TD]: personRev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT}), error => error.code === 'film_person_revision_conflict');
  assert.equal(Number(q(file, "SELECT COUNT(*) n FROM person_merge")[0].n), 0);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  const bridge = (id, source) => ({scheme: 'imdb_nm', value: 'nm0000001', trusted: true, source, obtained: 'external_ids', observedAt: AT});
  await Store.writeRecordEvidence(envOf(file), {personId: TA, expectedRevision: 0, at: AT, records: [{recordId: TA, source: 'tmdb', externalIds: [evidence(TA, 'tmdb_person', '190', 'tmdb'), bridge(TA, 'tmdb')], aliases: [], credits: [creditRow(FILM, 'actor', 'tmdb')]}]});
  await Store.writeRecordEvidence(envOf(file), {personId: LA, expectedRevision: 0, at: AT, records: [{recordId: LA, source: 'letterboxd', externalIds: [evidence(LA, 'letterboxd_person', 'ada', 'letterboxd'), bridge(LA, 'letterboxd')], aliases: [], credits: [creditRow(OTHER, 'actor', 'letterboxd')]}]});
  await Members.mergePersons(envOf(file), {mergeId: 'm:bridge', personIds: [TA, LA], expectedRevisions: {[TA]: personRev(file, TA), [LA]: personRev(file, LA)}, basis: 'external_bridge', evidence: {note: 'fixture'}, at: AT});
  const otherBefore = filmRev(file, OTHER), holder = personRev(file, TA);
  const raced = d1Standin(file, {onBatch: () => winFilm(file, OTHER)});
  await assert.rejects(() => Members.splitPerson({DB: raced}, {splitId: 's:race', personId: TA, expectedRevision: holder, separate: [LA], reverts: 'm:bridge', at: AT}), error => error.code === 'film_person_revision_conflict');
  assert.equal(q(file, `SELECT original_title t FROM film WHERE id='${OTHER}'`)[0].t, 'Won');
  assert.equal(personRev(file, TA), holder);
  assert.equal(q(file, "SELECT record_id FROM person_record WHERE person_id='" + TA + "' ORDER BY record_id").map(row => row.record_id).join(), [LA, TA].sort().join(), 'the split rolled back');
  fs.rmSync(file, {force: true});
}

const openReader = file => exec(file, `UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1; INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','1',1,0,NULL),('${OTHER}','tmdb','2',1,0,NULL);`);
const reader = (file, writer) => {
  let fired = false;
  return d1Standin(file, {onBatch: statements => {
    if (fired || !statements.some(item => /holder_revision/.test(item.text))) return;
    fired = true;
    return writer();
  }});
};
// The credit query has already returned. The writer then commits, and the reader still holds the old rows when it re-reads the Film revision.
const afterSelection = (file, writer) => {
  const db = d1Standin(file);
  const batch = db.batch.bind(db);
  let fired = false;
  db.batch = async statements => {
    const answers = await batch(statements);
    if (!fired && statements.some(item => /holder_revision/.test(item.text))) {
      fired = true;
      await writer();
    }
    return answers;
  };
  return db;
};

{
  const file = copyOf(chain);
  openReader(file);
  const before = filmRev(file, OTHER);
  await assert.rejects(() => catalogEmbeddedCast({DB: afterSelection(file, () => write(file, TA, [creditRow(OTHER, 'actor', 'tmdb')], 0))}, [{id: 'tmdb_2'}]), error => error.code === 'canonical_read_unavailable');
  assert.equal(filmRev(file, OTHER), before + 1);
  assert.equal(Number(q(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='${OTHER}' AND record_id='${TA}' AND role='actor'`)[0].n), 1);
  const again = await catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_2'}]);
  assert.equal(again.cast.get('tmdb_2').creditsUnnamed, 1);
  assert.deepEqual(again.cast.get('tmdb_2').actors, []);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  openReader(file);
  const before = filmRev(file, OTHER);
  await assert.rejects(() => catalogEmbeddedCast({DB: reader(file, () => write(file, TA, [creditRow(OTHER, 'actor', 'tmdb')], 0))}, [{id: 'tmdb_2'}]), error => error.code === 'canonical_read_unavailable');
  assert.equal(filmRev(file, OTHER), before + 1);
  assert.equal(Number(q(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='${OTHER}'`)[0].n), 1);
  const again = await catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_2'}]);
  assert.notEqual(again.cast.get('tmdb_2').creditsUnavailable, true);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  openReader(file);
  await mutateFilm(envOf(file), {id: FILM, expectedRevision: filmRev(file, FILM), at: AT, film: {contractVersion: 1}, credits: {upsert: [{personId: TA, role: 'actor'}]}});
  const before = filmRev(file, FILM);
  await assert.rejects(() => catalogEmbeddedCast({DB: reader(file, () => mutateFilm({DB: d1Standin(file)}, {id: FILM, expectedRevision: before, at: AT, film: {contractVersion: 1}, credits: {remove: [{personId: TA, role: 'actor'}]}}))}, [{id: 'tmdb_1'}]), error => error.code === 'canonical_read_unavailable');
  assert.equal(filmRev(file, FILM), before + 1);
  assert.equal(Number(q(file, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='${FILM}' AND record_id='${TA}' AND role='actor'`)[0].n), 0);
  const again = await catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_1'}]);
  assert.equal(again.cast.get('tmdb_1').creditsUnnamed, 0);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  await write(file, TA, [creditRow(OTHER, 'actor', 'tmdb')], 0);
  await write(file, TD, [creditRow(FILM, 'director', 'tmdb')], 0);
  openReader(file);
  const before = filmRev(file, FILM);
  await assert.rejects(() => catalogEmbeddedCast({DB: reader(file, () => Members.mergePersons(envOf(file), {mergeId: 'm:read', personIds: [TA, TD], expectedRevisions: {[TA]: personRev(file, TA), [TD]: personRev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT}))}, [{id: 'tmdb_1'}]), error => error.code === 'canonical_read_unavailable');
  assert.equal(filmRev(file, FILM), before + 1);
  assert.equal(q(file, `SELECT person_id p FROM film_person_credit_record WHERE film_id='${FILM}'`)[0].p, TA);
  const again = await catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_1'}]);
  assert.notEqual(again.cast.get('tmdb_1').creditsUnavailable, true);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  const bridge = (id, source) => ({scheme: 'imdb_nm', value: 'nm0000001', trusted: true, source, obtained: 'external_ids', observedAt: AT});
  await Store.writeRecordEvidence(envOf(file), {personId: TA, expectedRevision: 0, at: AT, records: [{recordId: TA, source: 'tmdb', externalIds: [evidence(TA, 'tmdb_person', '190', 'tmdb'), bridge(TA, 'tmdb')], aliases: [], credits: [creditRow(FILM, 'actor', 'tmdb')]}]});
  await Store.writeRecordEvidence(envOf(file), {personId: LA, expectedRevision: 0, at: AT, records: [{recordId: LA, source: 'letterboxd', externalIds: [evidence(LA, 'letterboxd_person', 'ada', 'letterboxd'), bridge(LA, 'letterboxd')], aliases: [], credits: [creditRow(OTHER, 'actor', 'letterboxd')]}]});
  await Members.mergePersons(envOf(file), {mergeId: 'm:bridge', personIds: [TA, LA], expectedRevisions: {[TA]: personRev(file, TA), [LA]: personRev(file, LA)}, basis: 'external_bridge', evidence: {note: 'fixture'}, at: AT});
  openReader(file);
  const before = filmRev(file, OTHER);
  await assert.rejects(() => catalogEmbeddedCast({DB: reader(file, () => Members.splitPerson(envOf(file), {splitId: 's:read', personId: TA, expectedRevision: personRev(file, TA), separate: [LA], reverts: 'm:bridge', at: AT}))}, [{id: 'tmdb_2'}]), error => error.code === 'canonical_read_unavailable');
  assert.equal(filmRev(file, OTHER), before + 1);
  assert.notEqual(q(file, `SELECT person_id p FROM film_person_credit_record WHERE film_id='${OTHER}'`)[0].p, TA);
  const again = await catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_2'}]);
  assert.notEqual(again.cast.get('tmdb_2').creditsUnavailable, true);
  fs.rmSync(file, {force: true});
}

{
  const file = copyOf(chain);
  await write(file, TA, [creditRow(OTHER, 'actor', 'tmdb')], 0);
  openReader(file);
  const fromBefore = filmRev(file, FILM), toBefore = filmRev(file, OTHER);
  await assert.rejects(() => catalogEmbeddedCast({DB: reader(file, () => mergeFilms({DB: d1Standin(file)}, {from: FILM, to: OTHER, expected: {from: fromBefore, to: toBefore}, at: AT, evidence: {verified: true}}))}, [{id: 'tmdb_1'}]), error => error.code === 'canonical_read_unavailable');
  assert.equal(q(file, `SELECT to_film_id t FROM film_redirect WHERE from_id='${FILM}'`)[0].t, OTHER);
  assert.ok(filmRev(file, OTHER) > toBefore);
  fs.rmSync(file, {force: true});
}

fs.rmSync(chain, {force: true});
console.log('canonical-person-film-revision: ok');
