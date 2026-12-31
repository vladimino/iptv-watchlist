// AIR-1318 / ADR 0333 decision 9 (with Amendment 1), choosing a Film that has to be added first (from TMDB, or a catalogue Film without a current movie admission): the admission of
// ADR 0313 without an observation, the intent that survives a failure between the admission and the press, the refusals, idempotence, supersession and the undo that removes the
// added Film. The BUILT Worker bundle over a scratch sqlite D1; TMDB is a local stub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {buildFilmSearchRows, planFilmSearchReplace} from '../src/domain/film-search-index.js';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {ownerCerts, ownerEnv, ownerHeaders, ownerToken} from './support/owner-access.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {candidateOwedDay} from '../src/domain/epg-priority-pause.js';

globalThis.fetch = () => { throw new Error('network is forbidden'); };
// TMDB is a local stub: 99 is a documentary, 404 does not exist, 503 is down. No EPG title is ever a TMDB title here.
const tmdbCalls = [];
const tmdbMovie = id => ({id, title: 'Жар ' + id, original_title: 'Fever ' + id, release_date: '1999-05-05', runtime: 120, overview: 'О фильме.', genres: id === 99 ? [{id: 99, name: 'документальный'}] : [{id: 18, name: 'драма'}], credits: {crew: [], cast: []}, translations: {translations: []}, alternative_titles: {titles: []}});
let tmdbDown = false;
const stubFetch = async input => {
  const certs = ownerCerts(input);
  if (certs) return certs;
  const url = String(input?.url ?? input);
  tmdbCalls.push(url);
  if (tmdbDown) return new Response('{}', {status: 503});
  if (url.includes('/3/search/movie')) return Response.json({results: [tmdbMovie(901), tmdbMovie(101)]});
  const found = /\/3\/movie\/(\d+)/.exec(url);
  if (!found || found[1] === '404') return new Response('{}', {status: 404});
  return Response.json(tmdbMovie(Number(found[1])));
};
const H = 3600000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const at = hours => NOW + hours * H;
const AT = '2026-12-21T10:00:00.000Z';
const q = value => (value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'");

const bundle = fs.readFileSync(workerBundle().index, 'utf8').replace(/export \{[^}]+\};/g, '').replace('export const DiscoveryContinuation=', 'globalThis.DiscoveryContinuation=').replace('export default', 'globalThis.worker=');
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, AbortController, Date, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, ReadableStream, atob, btoa, fetch: stubFetch, crypto: webcrypto, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, console: {log() {}, error() {}, warn() {}}});
vm.runInContext(bundle, context);
const scope = name => vm.runInContext(name, context);
const PublishedEpg = scope('PublishedEpg'), Correction = scope('AiringCorrection');
const bucket = new MemoryBucket();
const envOf = (file, options = {}) => ({DB: d1Standin(file, options), BUCKET: bucket, IPTV_DATA: bucket, R2: bucket, ...ownerEnv, TMDB_API_READ_ACCESS_TOKEN: 't', TMDB_REQUEST_INTERVAL_MS: 0, DISCOVERY_OWNER_WAIT_MS: 0});
const plain = value => JSON.parse(JSON.stringify(value));

// ---- the world ----
// key: [lid, tmdb, title, year, genres, admitted, claim scheme]
const FILMS = {
  A: ['lidA', '101', 'Heat', 1995, ['Crime'], false], B: ['lidB', '102', 'Heat', 2020, ['Drama'], true], C: ['lidC', '103', 'Ronin', 1998, ['Action'], false],
  D: ['lidD', '104', 'Heat Story', 2001, ['Documentary'], true], E: ['lidE', '105', 'Heat Live at Wembley', 2002, ['Music'], true], T: ['lidT', '106', 'Heat Series', 2003, ['Drama'], true, 'tmdb_tv'],
  R: ['lidR', '107', 'Heat Removed', 2004, ['Drama'], true], N: ['lidN', '108', 'Heat Unadmitted', 2005, ['Drama'], false]
};
const filmId = key => 'film:tmdb:' + FILMS[key][1];
function world() {
  const file = migrated();
  sql(file, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;"
    + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
    + "UPDATE published_epg_authority SET mode='d1',cutover='open';"
    // The state the admission of ADR 0313 writes under: Discovery authority open, the canonical writer at `d1`, removal readable.
    + "UPDATE discovery_authority SET mode='d1',cutover='open';"
    + `INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${AT}');`
    + "UPDATE watchlist_authority SET mode='d1' WHERE id=1;"
    + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
    + "UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-12-01T00:00:00.000Z' WHERE id=1;"
    + `INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'${AT}');`
    + `INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','${AT}');`);
  for (const [key, [lid, tmdb, title, year, genres, admitted, scheme = 'tmdb']] of Object.entries(FILMS)) {
    sql(file, `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(filmId(key))},1,${q('tmdb:' + tmdb)},${q(title)},'${AT}');`
      + `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(filmId(key))},'${scheme}','${tmdb}',1,0),(${q(filmId(key))},'letterboxd','${lid}',1,0);`
      + `INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,updated_at) VALUES (${q(filmId(key))},1,${year},120,${q(JSON.stringify(genres))},'{}','${AT}');`
      + (admitted ? `INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_${tmdb}','${tmdb}','movie','tmdb:${tmdb}',1,'current',${q(JSON.stringify({id: 'tmdb_' + tmdb, title, genres}))});` : ''));
    sql(file, planFilmSearchReplace(buildFilmSearchRows({filmId: filmId(key), displayTitle: title, originalTitle: title}))
      .map(({sql: text, params}) => { let n = 0; return text.replace(/\?/g, () => q(params[n++])); }).join(';\n') + ';');
  }
  sql(file, `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,origin,recorded_at) VALUES ('r','${filmId('R')}','remove','site','${AT}')`);
  return file;
}
const slot = (film, channel, hour, title = FILMS[film][2] + ' (' + FILMS[film][3] + ')') => ({film, channel, hour, title});
// A slot the scan reports for a live answer (`correctionSlots` of the programme document).
const read = (channel, hour, title = 'Heat (1995)') => ({channelId: channel, channel: channel.toUpperCase(), start: at(hour), end: at(hour + 2), epgTitle: title});
let previous = null;
async function publish(file, runId, slots, {publishedAt = 0, correctionSlots} = {}) {
  // lidA and lidC are the Watchlist: members of every publication, with or without a showing.
  const films = new Map(['A', 'C'].map(key => [FILMS[key][0], {id: FILMS[key][0], tmdbId: FILMS[key][1], title: FILMS[key][2], shows: []}]));
  for (const s of slots) films.get(FILMS[s.film][0]).shows.push({channelId: s.channel, channel: s.channel.toUpperCase(), start: at(s.hour), end: at(s.hour + 2), epgTitle: s.title, basis: 'title_year', matchReason: null});
  const programme = {runId, updatedAt: new Date(at(publishedAt)).toISOString(), ...(correctionSlots ? {correctionSlots} : {}), films: [...films.values()]};
  const out = await PublishedEpg.publishGeneration(envOf(file), {programmeRunId: runId, phase: 'published', publishedAt: programme.updatedAt, expectedProgrammeRunId: previous, programme, watchlist: {films: [...films.values()].map(f => ({id: f.id, tmdbId: f.tmdbId}))}});
  previous = runId;
  assert.equal(out.pointed, true);
  // Today's programme is finalized, so the EPG-priority pause (ADR 0135) does not hold the lease.
  sql(file, `UPDATE discovery_authority SET programme_run_id=${q(runId)},published_programme_run_id=${q(runId)} WHERE id=1;`
    + `UPDATE published_epg_authority SET finalized_run_id=${q(runId)},madrid_run_key=${q(candidateOwedDay(Date.now()))} WHERE id=1`);
}
const shows = (file, run) => sql(file, `SELECT film_id AS f, channel_id AS c, start_ms AS s, basis AS b FROM published_epg_show WHERE programme_run_id=${q(run)} ORDER BY channel_id, start_ms, film_id`).map(r => [r.c, (r.s - NOW) / H, r.f, r.b]);
const history = file => sql(file, 'SELECT channel_id AS c, start_ms AS s, film_id AS f, basis AS b FROM airing_history ORDER BY channel_id, start_ms').map(r => [r.c, (r.s - NOW) / H, r.f, r.b]);
const presses = file => sql(file, 'SELECT * FROM airing_press ORDER BY seq');

let requests = 0;
const ORIGIN = 'https://iptv.test';
const fetchWorker = (file, path, init, options) => context.worker.fetch(new Request(ORIGIN + path, init), envOf(file, options), {waitUntil() {}});
async function post(file, body, options) {
  const response = await fetchWorker(file, '/api/airing-correction', {method: 'POST', headers: {...ownerHeaders, Origin: ORIGIN, 'Content-Type': 'application/json'}, body: JSON.stringify(body)}, options);
  return {status: response.status, body: await response.json()};
}
const requestId = () => 'request-' + String(++requests).padStart(4, '0');
const detach = (file, film, channel, hour) => post(file, {action: 'detach', requestId: requestId(), channelId: channel, startMs: at(hour), filmId: filmId(film)});
const choose = (file, press, film, id = requestId()) => post(file, {action: 'choose', requestId: id, press, filmId: filmId(film)});
const undo = (file, press) => post(file, {action: 'undo', requestId: requestId(), press});
const guide = async file => {
  const body = await (await fetchWorker(file, '/api/guide/index')).json();
  return body.channels.flatMap(channel => channel.shows.map(row => [channel.channelId, (row[0] * 1000 - NOW) / H, body.films[row[2]][0], row[3]?.correct ?? 0])).sort();
};
const completed = async (file, run) => {
  const programme = await PublishedEpg.readCompletedProgramme(envOf(file), run);
  return plain([...programme.films, ...programme.catalogFilms ?? []].flatMap(f => f.shows.map(s => [s.channelId, (s.start - NOW) / H, f.id, s.basis, s.epgTitle]))).sort();
};
const finds = async (file, run) => {
  const generation = sql(file, 'SELECT generation FROM published_epg_authority')[0].generation;
  return plain((await PublishedEpg.readFindsPage(envOf(file), {programmeRunId: run, generation, from: at(-72), to: at(96), now: NOW, minRating: 4, minProbability: 0.6, predictionAuthority: 'film_id', cachedCandidates: true})).tmdbIds);
};
const BASE = [slot('A', 'c1', 2), slot('A', 'c2', 2), slot('C', 'c3', 3, 'Ronin')];
const two = async () => {
  const file = world(); previous = null;
  await publish(file, 'r1', BASE, {publishedAt: -1});
  await publish(file, 'r2', BASE, {publishedAt: 0});
  return file;
};


const chooseTmdb = (file, press, tmdbId, id = requestId(), options) => post(file, {action: 'choose', requestId: id, press, tmdbId}, options);
const intents = file => sql(file, 'SELECT request_id AS r, tmdb_id AS t, film_added AS a FROM airing_press_intent ORDER BY recorded_at, request_id').map(row => [row.r, row.t, row.a]);
const filmOf = (file, tmdbId) => sql(file, `SELECT film_id AS f FROM film_external_id WHERE scheme='tmdb' AND value='${tmdbId}' AND trusted=1`).map(row => row.f);
const admission = (file, tmdbId) => sql(file, `SELECT state, payload_json AS p FROM discovery_admission WHERE media_kind='movie' AND tmdb_id='${tmdbId}'`);
const removed = (file, film) => sql(file, `SELECT COUNT(*) AS n FROM film_removed WHERE film_id=${q(film)}`)[0].n === 1;
const undoFull = (file, press, id = requestId()) => post(file, {action: 'undo', requestId: id, press});
const detached = async file => (await detach(file, 'A', 'c1', 2)).body.press;
// The Worker dies at the batch that would write the press: the admission is in, the record is not.
const failingPress = {onBatch: statements => { if (statements.some(s => /INSERT INTO airing_press \(/.test(s.text))) throw new Error('crashed before the press'); }};

// ---- a movie from TMDB is added, chosen, and removed by the undo ----
{
  const file = await two();
  const search = async query => { const response = await fetchWorker(file, '/api/airing-correction/tmdb', {method: 'POST', headers: {...ownerHeaders, Origin: ORIGIN, 'Content-Type': 'application/json'}, body: JSON.stringify({query})}); return {status: response.status, body: await response.json()}; };
  tmdbCalls.length = 0;
  assert.equal((await fetchWorker(file, '/api/airing-correction/tmdb?q=fever')).status, 405, 'no GET asks TMDB');
  assert.equal(tmdbCalls.length, 0);
  const found = await search('fever 1999');
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(found.body.movies.map(m => [m.tmdbId, m.title, m.year]), [['901', 'Жар 901', 1999], ['101', 'Жар 101', 1999]]);
  assert.equal((await search('h')).status, 400);
  assert.ok(tmdbCalls.length >= 1 && tmdbCalls.every(url => url.includes('/3/search/movie')), 'the search reads no movie document');
  tmdbDown = true; assert.equal((await search('fever')).status, 503); tmdbDown = false;

  const press = await detached(file);
  const chosen = await chooseTmdb(file, press, '901', 'request-add-901');
  assert.deepEqual(chosen, {status: 200, body: {contract: 'airing-correction/1', press: 2}}, JSON.stringify(chosen));
  const [film] = filmOf(file, '901');
  assert.ok(film);
  assert.equal(admission(file, '901')[0].state, 'current');
  const entry = JSON.parse(admission(file, '901')[0].p);
  assert.equal(entry.observationKey, undefined);
  assert.ok(!entry.aliases.some(title => /heat/i.test(title)), 'the EPG title is not learned');
  assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM discovery_decision')[0].n, 0);
  assert.deepEqual(intents(file), [['request-add-901', '901', 1]]);
  assert.deepEqual([presses(file)[1].film_added, presses(file)[1].chosen_film_id], [1, film]);
  assert.ok(shows(file, 'r2').some(row => row[0] === 'c1' && row[2] === 'tmdb_901' && row[3] === 'owner'));
  assert.ok((await guide(file)).some(row => row[0] === 'c1' && row[2] === film && row[3] === 1), 'the guide presents the added Film');
  assert.equal(sql(file, 'SELECT lease_id FROM discovery_lease WHERE expires_at>0').length, 0, 'the lease is released');

  // A lost reply: the same request writes and reads nothing again.
  tmdbCalls.length = 0;
  assert.deepEqual((await chooseTmdb(file, press, '901', 'request-add-901')).body, chosen.body);
  assert.equal(tmdbCalls.length, 0);
  assert.equal(presses(file).length, 2);
  assert.equal((await chooseTmdb(file, press, '902', 'request-add-901')).body.code, 'request_conflict');
  // Another choice over the same detach is superseded and adds nothing.
  assert.equal((await chooseTmdb(file, press, '902')).body.code, 'press_superseded');
  assert.deepEqual(filmOf(file, '902'), []);
  assert.equal((await undoFull(file, press)).body.code, 'press_superseded');

  const undone = await undoFull(file, 2, 'request-undo-901');
  assert.deepEqual(undone.body.film, {removed: true}, JSON.stringify(undone));
  assert.ok(removed(file, film));
  assert.ok(!shows(file, 'r2').some(row => row[2] === 'tmdb_901'));
  // A repeat answers the same and does not remove a Film the owner restored since.
  assert.deepEqual((await undoFull(file, 2, 'request-undo-901')).body, undone.body);
  // A removed Film is refused, with nothing written.
  assert.equal((await chooseTmdb(file, press, '901')).body.code, 'film_removed');
}

// ---- a crash between the admission and the press record ----
for (const again of ['same request', 'new request']) {
  const file = await two();
  const press = await detached(file);
  const crashed = await chooseTmdb(file, press, '901', 'request-crash', failingPress);
  assert.equal(crashed.status, 503, JSON.stringify(crashed));
  assert.equal(presses(file).length, 1);
  assert.equal(admission(file, '901').length, 1, 'the admission landed');
  assert.deepEqual(intents(file), [['request-crash', '901', 1]]);
  const retried = await chooseTmdb(file, press, '901', again === 'same request' ? 'request-crash' : 'request-after-crash');
  assert.equal(retried.status, 200, again + ' ' + JSON.stringify(retried));
  assert.equal(presses(file)[1].film_added, 1, again + ': the Film stays recorded as added');
  assert.equal(intents(file).length, 1);
  assert.deepEqual((await undoFull(file, retried.body.press)).body.film, {removed: true}, again);
}

// ---- the admission itself fails once: the repeat completes it with the recorded answer ----
{
  const file = await two();
  const press = await detached(file);
  const first = await chooseTmdb(file, press, '901', 'request-half', {onBatch: statements => { if (statements.some(s => /INSERT INTO discovery_admission/.test(s.text))) throw new Error('D1 overloaded'); }});
  assert.equal(first.body.code, 'admission_refused', JSON.stringify(first));
  assert.equal(presses(file).length, 1);
  assert.equal((await chooseTmdb(file, press, '901', 'request-half')).status, 200);
  assert.equal(presses(file)[1].film_added, 1);
}

// ---- a catalogue Film without a current admission is admitted, and the undo leaves it ----
{
  const file = await two();
  const response = await fetchWorker(file, '/api/airing-correction/films?q=heat');
  const offered = (await response.json()).films;
  assert.equal(offered.find(f => f.filmId === filmId('N')).adds, true);
  assert.equal(offered.find(f => f.filmId === filmId('B')).adds, undefined);
  const press = await detached(file);
  const chosen = await choose(file, press, 'N');
  assert.equal(chosen.status, 200, JSON.stringify(chosen));
  assert.equal(admission(file, '108')[0].state, 'current');
  assert.equal(presses(file)[1].film_added, 0);
  const undone = await undoFull(file, chosen.body.press);
  assert.equal(undone.body.film, undefined);
  assert.ok(!removed(file, filmId('N')));
}

// ---- the refusals of ADR 0313 write nothing ----
{
  const file = await two();
  const press = await detached(file);
  assert.equal((await chooseTmdb(file, press, '99')).body.code, 'policy_excluded');
  assert.equal((await chooseTmdb(file, press, '404')).body.code, 'tmdb_not_found');
  tmdbDown = true; assert.equal((await chooseTmdb(file, press, '901')).body.code, 'tmdb_unavailable'); tmdbDown = false;
  sql(file, "UPDATE discovery_lease SET lease_id='other', expires_at=9999999999999, holder_kind='discovery' WHERE id=1");
  assert.equal((await chooseTmdb(file, press, '901')).body.code, 'lease_held');
  sql(file, 'UPDATE discovery_lease SET expires_at=0 WHERE id=1');
  sql(file, `INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_903','903','movie','tmdb:903',1,'superseded','{}')`);
  assert.equal((await chooseTmdb(file, press, '903')).body.code, 'film_excluded');
  assert.deepEqual([presses(file).length, intents(file)], [1, []]);
  // A Film the catalogue already offers is chosen as before, without TMDB.
  tmdbCalls.length = 0;
  assert.equal((await chooseTmdb(file, press, '102')).status, 200);
  assert.equal(tmdbCalls.length, 0);
  assert.equal(presses(file)[1].film_added, 0);
}

// ---- the removal is refused or has to wait: the airing is undone all the same, and the answer says why ----
{
  const file = await two();
  const first = await detached(file);
  const chosen = (await chooseTmdb(file, first, '901')).body.press;
  const [film] = filmOf(file, '901');
  const second = (await detach(file, 'C', 'c3', 3)).body.press;
  assert.equal((await chooseTmdb(file, second, '901')).status, 200);
  assert.equal(presses(file).at(-1).film_added, 0);
  assert.deepEqual((await undoFull(file, chosen)).body.film, {removed: false, reason: 'other_answer'});
  assert.ok(!removed(file, film));
}
{
  const file = await two();
  const chosen = (await chooseTmdb(file, await detached(file), '901')).body.press;
  const [film] = filmOf(file, '901');
  sql(file, "UPDATE discovery_lease SET lease_id='other', expires_at=9999999999999, holder_kind='discovery' WHERE id=1");
  const busy = await undoFull(file, chosen, 'request-busy-undo');
  assert.deepEqual(busy.body.film, {removed: false, reason: 'lease_held'}, JSON.stringify(busy));
  assert.equal(presses(file).at(-1).kind, 'undo');
  sql(file, 'UPDATE discovery_lease SET expires_at=0 WHERE id=1');
  assert.deepEqual((await undoFull(file, chosen, 'request-busy-undo')).body.film, {removed: true}, 'the repeat of the same undo removes it');
  assert.ok(removed(file, film));
}
{
  const file = await two();
  const chosen = (await chooseTmdb(file, await detached(file), '901')).body.press;
  const [film] = filmOf(file, '901');
  sql(file, `INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(film)},'${AT}')`);
  const kept = await undoFull(file, chosen);
  assert.equal(kept.body.film.removed, false);
  assert.ok(!removed(file, film));
}

// ---- only the owner: the Worker verifies the Access JWT before anything is read ----
{
  const file = await two();
  const press = await detached(file);
  const refusedFor = async (headers, path, body) => {
    const response = await fetchWorker(file, path, {method: 'POST', headers: {Origin: ORIGIN, 'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body)});
    return [response.status, (await response.json()).code];
  };
  const other = {'Cf-Access-Jwt-Assertion': await ownerToken({email: 'someone@example.test'})};
  tmdbCalls.length = 0;
  for (const [path, body] of [['/api/airing-correction', {action: 'choose', requestId: requestId(), press, tmdbId: '901'}], ['/api/airing-correction', {action: 'undo', requestId: requestId(), press}],
    ['/api/airing-correction/tmdb', {query: 'fever'}]]) {
    assert.deepEqual(await refusedFor({}, path, body), [403, 'forbidden'], path);
    assert.deepEqual(await refusedFor(other, path, body), [403, 'not_owner'], path);
  }
  assert.deepEqual([tmdbCalls.length, presses(file).length, intents(file)], [0, 1, []]);
}

// ---- «added» is never carried to a Film this airing did not add (ADR 0313 decision 7) ----
const failingAdmission = {onBatch: statements => { if (statements.some(s => /INSERT INTO discovery_admission/.test(s.text))) throw new Error('D1 overloaded'); }};
for (const again of ['new request', 'same request']) {
  // The addition is refused, then another press adds the movie for another airing.
  const file = await two();
  const press = await detached(file);
  assert.equal((await chooseTmdb(file, press, '901', 'request-orphan', failingAdmission)).body.code, 'admission_refused');
  const other = (await detach(file, 'C', 'c3', 3)).body.press;
  const added = (await chooseTmdb(file, other, '901')).body.press;
  assert.equal(presses(file).at(-1).film_added, 1);
  const chosen = await chooseTmdb(file, press, '901', again === 'same request' ? 'request-orphan' : 'request-later');
  assert.equal(chosen.status, 200, again + ' ' + JSON.stringify(chosen));
  assert.equal(presses(file).at(-1).film_added, 0, again);
  assert.equal((await undoFull(file, chosen.body.press)).body.film, undefined);
  assert.ok(!removed(file, filmOf(file, '901')[0]), again);
  assert.ok(added);
}
{
  // The current admission row names an observation (Discovery or «Лимб» wrote it): the intent is ignored.
  const file = await two();
  const press = await detached(file);
  assert.equal((await chooseTmdb(file, press, '901', 'request-crash', failingPress)).status, 503);
  sql(file, "UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.observationKey','heat|1995') WHERE tmdb_id='901'");
  assert.equal((await chooseTmdb(file, press, '901')).status, 200);
  assert.equal(presses(file).at(-1).film_added, 0);
}
{
  // A later successful choice closes the unfinished intent: it does not mark the next one.
  const file = await two();
  const press = await detached(file);
  assert.equal((await chooseTmdb(file, press, '901', 'request-crash', failingPress)).status, 503);
  const chosen = (await chooseTmdb(file, press, '901')).body.press;
  assert.equal(presses(file).at(-1).film_added, 1);
  const other = (await detach(file, 'C', 'c3', 3)).body.press;
  assert.equal((await chooseTmdb(file, other, '901')).status, 200);
  assert.deepEqual((await undoFull(file, chosen)).body.film, {removed: false, reason: 'other_answer'});
  assert.equal((await chooseTmdb(file, press, '901')).status, 200);
  assert.equal(presses(file).at(-1).film_added, 0);
}

console.log('airing addition: the press adds the Film it needs through the admission of ADR 0313, and the undo removes it');
