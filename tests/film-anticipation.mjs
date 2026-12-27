// AIR-1047 / AIR-1049, ADR 0285: the «Особо жду» preference. The predicate, the writes, the merge rule, the HTTP routes of the BUILT Worker, the manual-mark delete and the Diary writer.
// Scratch sqlite behind the D1 stand-in with the real migration chain. No production, no provider, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import * as F from '../src/film-anticipation.js';
import {setAnticipationVisible} from '../src/anticipation-events.js';
import {mergeFilms} from '../src/canonical-mutations.js';
import {putOwned, readOwned} from '../src/ratings-d1.js';
import * as PersonalStageB from '../src/personal-stage-b-route.js';

globalThis.PersonalStageB = PersonalStageB;
// The one writer of a bell click, with a fixed Event Film.
const A = {...F, setAnticipation: (env, filmId, anticipated, options) => setAnticipationVisible(env, filmId, anticipated, () => ({filmId, lid: null, tmdb: '10', title: 'Film', year: null}), options)};
const T = '2026-12-01T00:00:00.000Z';
const ORIGIN = 'https://iptv.vladimino.workers.dev';
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); };
const rows = (file, text) => sql(file, text);
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
  + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-12-01T00:00:00.000Z');"
  + "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-12-01T00:00:00.000Z');"
  + "UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=0 WHERE id=1;"
  + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
  + "UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-08T11:00:00.000Z' WHERE id=1;";
const marker = (stage, state = 'open', generation = 1) => `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','${state}',${generation},1,'${T}');`;
const film = (id, tmdb) => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'Film ${id}','${T}');`
  + (tmdb ? claim(id, 'tmdb', tmdb) : '');
const claim = (id, scheme, value, trusted = 1) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','${scheme}','${value}',${trusted},0);`;
function world({upTo = Infinity, stages = true, films = film('a', 10) + claim('a', 'letterboxd', 'lidA') + film('b', 20), extra = ''} = {}) {
  const file = migrated(upTo);
  exec(file, films + OPEN + (stages ? marker('A') + marker('B') : '') + extra);
  return {file, env: {DB: d1Standin(file)}};
}
const subscribe = (file, id, at, on) => exec(file, `INSERT INTO film_anticipation VALUES ('film:${id}','${at}','${on}');`);
let viewings = 0;
const viewing = (file, id, watched, observed) => {
  viewings++;
  exec(file, `INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:${id}','viewing:${viewings}','viewing_id','${viewings}',${watched ? "'" + watched + "'" : 'NULL'},1,1,'[null]','unknown','[]','[]','${observed}','${observed}',1,1,'${observed}');`);
};
const active = file => rows(file, A.ACTIVE_ANTICIPATION_SQL + ' ORDER BY a.film_id').map(row => row.film_id);
const stored = file => rows(file, 'SELECT * FROM film_anticipation ORDER BY film_id');

// ---- predicate ----
{
  const AT = '2026-12-23T09:00:00.500Z';
  for (const [label, watched, observed, stays] of [
    ['earlier date', '2026-12-22', '2026-12-24T00:00:00.000Z', true],
    ['same day', '2026-12-23', '2026-12-24T00:00:00.000Z', true],
    ['later date, observed later', '2026-12-24', '2026-12-24T00:00:00.000Z', false],
    ['later date, observed before the epoch', '2026-12-24', '2026-12-23T09:00:00.000Z', true],
    ['later date, seconds format after the epoch', '2026-12-24', '2026-12-23T09:00:01Z', false],
    ['later date, seconds format before the epoch', '2026-12-24', '2026-12-23T09:00:00Z', true],
    ['no watched date', null, '2026-12-25T00:00:00.000Z', true],
  ]) {
    const {file} = world();
    subscribe(file, 'a', AT, '2026-12-23');
    viewing(file, 'a', watched, observed);
    viewing(file, 'b', '2027-01-01', '2027-01-01T00:00:00.000Z');
    assert.deepEqual(active(file), stays ? ['film:a'] : [], label);
    assert.equal(stored(file).length, 1, 'no read deletes a consumed row');
  }
  const plan = String(sqliteSync([world().file], {input: 'EXPLAIN QUERY PLAN ' + A.ACTIVE_ANTICIPATION_SQL + ';', encoding: 'utf8'}).stdout);
  assert.match(plan, /personal_viewing_film_date/, plan);
}

// ---- writes: epoch, Madrid date and DST ----
{
  const {file, env} = world();
  const at = iso => ({now: () => Date.parse(iso)});
  for (const [instant, day] of [['2026-12-23T22:59:59.999Z', '2026-12-23'], ['2026-12-23T23:00:00.000Z', '2026-12-24'],
    ['2027-03-27T23:00:00.000Z', '2027-03-28'], ['2027-03-28T21:59:59.000Z', '2027-03-28'], ['2027-03-28T22:00:00.000Z', '2027-03-29'],
    ['2027-10-30T22:00:00.000Z', '2027-10-31'], ['2027-10-31T22:59:59.000Z', '2027-10-31'], ['2027-10-31T23:00:00.000Z', '2027-11-01']]) {
    await A.setAnticipation(env, 'film:a', false);
    await A.setAnticipation(env, 'film:a', true, at(instant));
    assert.equal(stored(file)[0].subscribed_on, day, instant);
  }
  await A.setAnticipation(env, 'film:a', false);
  const first = await A.setAnticipation(env, 'film:a', true, at('2026-12-23T09:00:00.000Z'));
  assert.deepEqual(first, {filmId: 'film:a', anticipated: true, subscribedAt: '2026-12-23T09:00:00.000Z'});
  assert.deepEqual(await A.setAnticipation(env, 'film:a', true, at('2026-12-25T09:00:00.000Z')), first, 'a repeated on keeps the epoch');
  viewing(file, 'a', '2026-12-26', '2026-12-26T09:00:00.000Z');
  assert.equal((await A.readAnticipation(env, 'film:a')).anticipated, false);
  assert.equal((await A.setAnticipation(env, 'film:a', true, at('2026-12-27T09:00:00.000Z'))).subscribedAt, '2026-12-27T09:00:00.000Z', 'on after consumed starts a new epoch');
  assert.deepEqual(await A.setAnticipation(env, 'film:a', false), {filmId: 'film:a', anticipated: false, subscribedAt: null});
  assert.equal((await A.setAnticipation(env, 'film:a', false)).anticipated, false, 'off with no row is success');
}

// ---- merge ----
{
  const AT = '2026-11-26T09:00:00.000Z';
  const merge = env => mergeFilms(env, {from: 'film:a', to: 'film:b', expected: {from: 0, to: 0}, at: AT, evidence: {verified: true}});
  const EARLY = '2026-11-01T00:00:00.000Z', LATE = '2026-11-20T00:00:00.000Z';
  // ADR 0311 decision 10: a removed Film on either side refuses the merge.
  for (const side of ['a', 'b']) {
    const {file, env} = world({stages: false});
    sql(file, `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('rm','film:${side}','remove',NULL,'site','${AT}')`);
    await assert.rejects(() => merge(env), error => error.code === 'film_person_removed', side);
  }
  for (const [label, seed, expected] of [
    ['only the retired Film', f => subscribe(f, 'a', EARLY, '2026-11-01'), EARLY],
    ['only the survivor', f => subscribe(f, 'b', EARLY, '2026-11-01'), EARLY],
    ['both active, later retired epoch', f => { subscribe(f, 'a', LATE, '2026-11-20'); subscribe(f, 'b', EARLY, '2026-11-01'); }, LATE],
    ['both active, later survivor epoch', f => { subscribe(f, 'a', EARLY, '2026-11-01'); subscribe(f, 'b', LATE, '2026-11-20'); }, LATE],
    ['survivor consumed', f => { subscribe(f, 'a', EARLY, '2026-11-01'); subscribe(f, 'b', LATE, '2026-11-20'); viewing(f, 'b', '2026-11-25', '2026-11-25T00:00:00.000Z'); }, EARLY],
  ]) {
    const {file, env} = world({stages: false});
    seed(file);
    await merge(env);
    assert.deepEqual(stored(file).map(row => [row.film_id, row.subscribed_at]), [['film:b', expected]], label);
  }
  {
    // Both consumed: the survivor's row stays as it is, the retired one is dropped. The retired Film holds no viewing (mergeFilms moves no personal rows), so its row reads active there unless it is consumed by none.
    const {file, env} = world({stages: false});
    subscribe(file, 'b', LATE, '2026-11-20');
    viewing(file, 'b', '2026-11-25', '2026-11-25T00:00:00.000Z');
    await merge(env);
    assert.deepEqual(active(file), []);
    assert.equal(stored(file).length, 1);
  }
  {
    const {file, env} = world({upTo: 94, stages: false});
    assert.equal((await merge(env)).merged, true, 'an absent table is tolerated');
    assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film WHERE id='film:a'")[0].n, 0);
  }
}

// ---- the routes of the built Worker ----
const worker = (await import(pathToFileURL(workerBundle().index).href)).default;
const bucket = {async get() { return null; }, async head() { return null; }, async put() { throw new Error('unexpected R2 write'); }, async delete() { throw new Error('unexpected R2 delete'); }, async list() { return {objects: [], truncated: false}; }};
const call = async (env, path, {method = 'GET', body, origin = ORIGIN, type = 'application/json'} = {}) => {
  const response = await worker.fetch(new Request(ORIGIN + path, {method, headers: method === 'POST' ? {Origin: origin, 'Content-Type': type} : {}, body: body === undefined ? undefined : JSON.stringify(body)}), {BUCKET: bucket, ...env}, {waitUntil() {}});
  const text = await response.text();
  return {status: response.status, cache: response.headers.get('Cache-Control'), body: text ? JSON.parse(text) : null};
};
const post = (env, body, options) => call(env, '/api/anticipated', {method: 'POST', body, ...options});

{
  const {file, env} = world({films: film('a', 10) + claim('a', 'letterboxd', 'lidA') + claim('a', 'tmdb_tv', '7') + claim('a', 'letterboxd_slug', 'some-slug') + film('b', 20) + film('c', 30),
    extra: "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:c','film:a','" + T + "');"});
  assert.deepEqual(await call(env, '/api/anticipated'), {status: 200, cache: 'no-store', body: {contract: 'anticipated/1', items: []}});
  const on = await post(env, {id: 'lidA', anticipated: true});
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.filmId, 'film:a');
  assert.equal(on.body.anticipated, true);
  assert.equal((await post(env, {id: 'film:c', anticipated: true})).body.subscribedAt, on.body.subscribedAt, 'a redirect is followed to the survivor and keeps the epoch');
  const list = await call(env, '/api/anticipated');
  assert.equal(list.body.items.length, 1);
  assert.deepEqual([...list.body.items[0].ids].sort(), ['lidA', 'tmdb_10', 'tmdb_tv:7']);
  assert.equal(list.body.items[0].subscribedOn, stored(file)[0].subscribed_on);
  assert.equal((await call(env, '/api/anticipated', {method: 'HEAD'})).status, 200);
  // ADR 0311: the bell cannot be set on a removed Film; it answers as for a Film that is not in the catalogue.
  sql(file, "INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('rm-b','film:b','remove',NULL,'site','2026-12-26T12:00:00.000Z')");
  const removed = await post(env, {id: 'film:b', anticipated: true});
  assert.deepEqual([removed.status, removed.body.code], [409, 'film_not_in_catalog']);
  assert.ok(!stored(file).some(row => row.film_id === 'film:b'));
  for (const id of ['tmdb_999', 'film:none']) {
    const r = await post(env, {id, anticipated: true});
    assert.equal(r.status, 409, id);
    assert.equal(r.body.code, 'film_not_in_catalog');
  }
  assert.equal((await post(env, {id: 'tmdb_20', anticipated: true}, {origin: 'https://evil.example'})).status, 403);
  assert.equal((await post(env, {id: 'tmdb_20', anticipated: true}, {type: 'text/plain'})).status, 415);
  for (const body of [{id: 'tmdb_20'}, {id: 'tmdb_20', anticipated: 1}, {id: 'tmdb_20', anticipated: true, x: 1}, {id: 'tmdb_0', anticipated: true}]) assert.equal((await post(env, body)).status, 400, JSON.stringify(body));
  assert.equal(stored(file).length, 1, 'refusals write nothing');
  assert.equal((await post(env, {id: 'tmdb_10', anticipated: false})).body.anticipated, false);
  assert.deepEqual(stored(file), []);
  // A flipped Diary stage that is not open cannot answer.
  exec(file, "UPDATE personal_stage SET state='held' WHERE stage='B';");
  assert.equal((await call(env, '/api/anticipated')).body.code, 'anticipated_unavailable');
}
{
  // Code before the migration: typed unavailable, nothing written, the manual mark works as before.
  const {file, env} = world({upTo: 94});
  const read = await call(env, '/api/anticipated');
  assert.equal(read.status, 503);
  assert.equal(read.body.code, 'anticipated_unavailable');
  assert.equal((await call(env, '/api/anticipated', {method: 'HEAD'})).status, 503);
  assert.equal((await post(env, {id: 'tmdb_10', anticipated: true})).status, 503);
  const mark = await call(env, '/api/catalog/watched', {method: 'POST', body: {tmdbId: '10', watched: true}});
  assert.deepEqual(mark.body, {outcome: 'saved', watched: true}, JSON.stringify(mark.body));
  assert.equal(rows(file, "SELECT value FROM personal_fact WHERE film_id='film:a' AND kind='watched'").length, 1);
}

// ---- the manual watched mark ----
{
  const {file, env} = world();
  const mark = watched => call(env, '/api/catalog/watched', {method: 'POST', body: {tmdbId: '10', watched}});
  const fact = () => rows(file, "SELECT value FROM personal_fact WHERE film_id='film:a' AND kind='watched'");
  const on = () => post(env, {id: 'tmdb_10', anticipated: true});
  await on();
  await post(env, {id: 'tmdb_20', anticipated: true});
  // An injected failure of the delete changes neither: both are one batch.
  exec(file, "CREATE TRIGGER fail_delete BEFORE DELETE ON film_anticipation BEGIN SELECT RAISE(ABORT,'injected'); END;");
  assert.ok((await mark(true).catch(() => ({status: 500}))).status >= 500);
  assert.deepEqual(fact(), [], 'the fact was not written');
  assert.equal(stored(file).length, 2);
  exec(file, 'DROP TRIGGER fail_delete;');
  assert.deepEqual((await mark(true)).body, {outcome: 'saved', watched: true});
  assert.deepEqual(stored(file).map(row => row.film_id), ['film:b'], 'saved removes this Film only');
  await on();
  assert.deepEqual((await mark(true)).body, {outcome: 'unchanged', watched: true});
  assert.deepEqual(stored(file).map(row => row.film_id), ['film:b'], 'already watched removes it too');
  await on();
  assert.equal((await mark(false)).body.watched, false);
  assert.equal(stored(file).length, 2, 'unmark removes nothing');
  await post(env, {id: 'tmdb_10', anticipated: false});
  assert.equal((await mark(true)).status, 200);
  assert.equal(stored(file).length, 1, 'unmark never restores');
  // An older mark leaves the effective value false, and a refused mark leaves everything.
  await mark(false);
  await on();
  exec(file, "UPDATE personal_fact SET observed_at='2099-01-01T00:00:00.000Z' WHERE film_id='film:a' AND kind='watched';");
  assert.deepEqual((await mark(true)).body, {outcome: 'older', watched: false});
  assert.equal(stored(file).length, 2);
  assert.equal((await call(env, '/api/catalog/watched', {method: 'POST', body: {tmdbId: '999', watched: true}})).status, 409);
  assert.equal(stored(file).length, 2);
}

// ---- Diary: the real feed merge and writeHistory ----
{
  const {file, env} = world({stages: true});
  const world_ = vm.createContext({console, URL, AbortSignal, Date});
  vm.runInContext(fs.readFileSync('src/letterboxd-diary.js', 'utf8'), world_);
  const Diary = vm.runInContext('LetterboxdDiary', world_);
  const KEY = 'letterboxd/diary/history.json';
  const feed = async (items, observedAt) => {
    const read = await readOwned(env, KEY);
    const history = read.value ? structuredClone(read.value) : {schemaVersion: 1, entries: {}};
    const keyed = Diary.keyRows(items.map(item => ({lid: 'lidA', slug: null, ratingAtEntry: null, rewatch: false, review: false, ...item})));
    const tally = {seen: new Set(), added: new Set(), updated: new Set(), conflicts: new Set()};
    Diary.mergeRows(history, keyed, [], observedAt, 1, tally);
    const saved = await putOwned(env, KEY, read.etag ?? null, JSON.parse(JSON.stringify(history)));
    assert.ok(saved.saved, JSON.stringify(saved));
    return tally;
  };
  await A.setAnticipation(env, 'film:a', true, {now: () => Date.parse('2026-12-23T09:00:00.000Z')});
  await feed([{viewingId: '1', watchedDate: '2026-12-20'}], '2026-12-24T10:00:00.000Z');
  assert.deepEqual(active(file), ['film:a'], 'an older viewing observed later keeps it');
  await feed([{viewingId: '1', watchedDate: '2026-12-20', ratingAtEntry: 4}], '2026-12-25T10:00:00.000Z');
  assert.deepEqual(active(file), ['film:a'], 'a rating update of a stored viewing keeps it');
  await feed([{viewingId: '1', watchedDate: '2026-12-20'}, {viewingId: '2', watchedDate: '2026-12-26'}], '2026-12-26T10:00:00.000Z');
  assert.deepEqual(active(file), [], 'a new later viewing consumes it');
  const redated = await feed([{viewingId: '2', watchedDate: '2026-12-21'}], '2026-12-27T10:00:00.000Z');
  assert.equal(redated.conflicts.size, 1);
  assert.deepEqual(active(file), [], 'a re-dated entry leaves it off');
  await feed([], '2026-12-28T10:00:00.000Z');
  assert.deepEqual(active(file), [], 'a deleted entry leaves it off');
  assert.equal(stored(file).length, 1, 'the Diary writer deletes no subscription');
}

console.log('film-anticipation ok');
