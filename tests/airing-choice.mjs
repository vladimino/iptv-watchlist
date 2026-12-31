// AIR-1318 / ADR 0333 (with Amendment 1), choosing another Film of the catalogue for a detached airing: the picker, the press and its evidence, the `owner` row under the Watchlist or catalogue key,
// every reader (guide, completed and keyed programme, prediction signature, Finds), publication from the scan's slot, history, undo and the refusals. The BUILT Worker bundle over a scratch sqlite D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {buildFilmSearchRows, planFilmSearchReplace} from '../src/domain/film-search-index.js';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {ownerCerts, ownerEnv, ownerHeaders} from './support/owner-access.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {filmPredictionSql} from './finds-film-id-seed.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';

globalThis.fetch = () => { throw new Error('network is forbidden'); };
const H = 3600000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const at = hours => NOW + hours * H;
const AT = '2026-12-21T10:00:00.000Z';
const q = value => (value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'");

const bundle = fs.readFileSync(workerBundle().index, 'utf8').replace(/export \{[^}]+\};/g, '').replace('export const DiscoveryContinuation=', 'globalThis.DiscoveryContinuation=').replace('export default', 'globalThis.worker=');
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, AbortController, Date, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, ReadableStream, atob, btoa, fetch: async input => ownerCerts(input) ?? Promise.reject(new Error('network is forbidden')), crypto: webcrypto, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, console: {log() {}, error() {}, warn() {}}});
vm.runInContext(bundle, context);
const scope = name => vm.runInContext(name, context);
const PublishedEpg = scope('PublishedEpg'), Correction = scope('AiringCorrection');
const bucket = new MemoryBucket();
const envOf = (file, options = {}) => ({DB: d1Standin(file, options), BUCKET: bucket, IPTV_DATA: bucket, R2: bucket, ...ownerEnv});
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
    + "UPDATE published_epg_authority SET mode='d1',cutover='open'");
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
}
const shows = (file, run) => sql(file, `SELECT film_id AS f, channel_id AS c, start_ms AS s, basis AS b FROM published_epg_show WHERE programme_run_id=${q(run)} ORDER BY channel_id, start_ms, film_id`).map(r => [r.c, (r.s - NOW) / H, r.f, r.b]);
const history = file => sql(file, 'SELECT channel_id AS c, start_ms AS s, film_id AS f, basis AS b FROM airing_history ORDER BY channel_id, start_ms').map(r => [r.c, (r.s - NOW) / H, r.f, r.b]);
const presses = file => sql(file, 'SELECT * FROM airing_press ORDER BY seq');

let requests = 0;
const ORIGIN = 'https://iptv.test';
const fetchWorker = (file, path, init) => context.worker.fetch(new Request(ORIGIN + path, init), envOf(file), {waitUntil() {}});
async function post(file, body) {
  const response = await fetchWorker(file, '/api/airing-correction', {method: 'POST', headers: {...ownerHeaders, Origin: ORIGIN, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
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

// ---- the picker offers the Films that can be chosen (adding one is tests/airing-addition.mjs) ----
{
  const file = await two();
  const search = async query => { const response = await fetchWorker(file, '/api/airing-correction/films?q=' + encodeURIComponent(query)); return {status: response.status, body: await response.json()}; };
  const found = await search('heat');
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(found.body.films.map(film => film.filmId).sort(), ['A', 'B', 'D', 'E', 'N'].map(filmId), 'the member, the admitted Films, a Documentary and a concert among them (ADR 0333 decision 9), and a Film to be admitted; no television work or removed Film');
  assert.deepEqual(found.body.films.find(film => film.filmId === filmId('B')), {filmId: filmId('B'), title: 'Heat', originalTitle: 'Heat', year: 2020});
  assert.equal((await search('h')).status, 400);
  assert.equal((await fetchWorker(file, '/api/airing-correction/films?q=heat', {method: 'POST'})).status, 405);

  // The server refuses what the picker does not offer.
  const press = (await detach(file, 'A', 'c1', 2)).body.press;
  for (const film of ['T', 'R']) assert.equal((await choose(file, press, film)).body.code, 'film_not_offered', film);
  assert.equal(presses(file).length, 1);
  assert.equal((await choose(file, press, 'D')).status, 200, 'a Documentary the catalogue already holds can be chosen');
}

// ---- the choice: the record, the `owner` row, the readers, the undo ----
{
  const file = await two();
  sql(file, STAGE_A_OPEN_SQL + filmPredictionSql(filmId('B'), 2, {rating: 4.5}) + filmPredictionSql(filmId('C'), 3, {rating: 4.5}));
  assert.deepEqual(await finds(file, 'r2'), [], 'a title match is no Find');
  const signature = await PublishedEpg.assignedShowsSignature(envOf(file), 'r2');
  const detached = await detach(file, 'A', 'c1', 2);
  assert.equal((await choose(file, 99, 'B')).body.code, 'press_not_found');
  const chosen = await choose(file, detached.body.press, 'B', 'request-choose');
  assert.deepEqual(chosen, {status: 200, body: {contract: 'airing-correction/1', press: 2}});
  for (const run of ['r2']) assert.deepEqual(shows(file, run), [['c1', 2, 'tmdb_102', 'owner'], ['c2', 2, 'lidA', 'title_year'], ['c3', 3, 'lidC', 'title_year']]);
  assert.equal(shows(file, 'r1').some(row => row[0] === 'c1'), false, 'older generations are not filled');
  assert.deepEqual(sql(file, "SELECT epg_title,channel,end_ms,source_lid,source_tmdb,canonical_film_id,match_reason FROM published_epg_show WHERE basis='owner'"),
    [{epg_title: 'Heat (1995)', channel: 'C1', end_ms: at(4), source_lid: 'lidB', source_tmdb: '102', canonical_film_id: filmId('B'), match_reason: null}]);
  const record = presses(file)[1];
  assert.deepEqual([record.kind, record.channel_id, record.start_ms, record.anchor_start_ms, record.epg_title, record.refused_film_id, record.chosen_film_id, record.film_added, record.removed_shows_json],
    ['choose', 'c1', at(2), at(2), 'Heat (1995)', filmId('A'), filmId('B'), 0, '[]']);
  assert.deepEqual(sql(file, 'SELECT film_id,stale FROM film_airing_rarity ORDER BY film_id'), [{film_id: filmId('A'), stale: 1}, {film_id: filmId('B'), stale: 1}]);
  // A repeat appends nothing; the same request for another Film is refused; the detach is superseded for another choice.
  assert.deepEqual(await choose(file, detached.body.press, 'B', 'request-choose'), chosen);
  assert.equal((await choose(file, detached.body.press, 'C', 'request-choose')).body.code, 'request_conflict');
  assert.equal((await choose(file, detached.body.press, 'C')).body.code, 'press_superseded');

  // Every reader of an airing shows the chosen Film.
  assert.deepEqual(await guide(file), [['c1', 2, filmId('B'), 1], ['c2', 2, filmId('A'), 1], ['c3', 3, filmId('C'), 1]]);
  assert.deepEqual((await completed(file, 'r2')).filter(row => row[0] === 'c1'), [['c1', 2, 'tmdb_102', 'owner', 'Heat (1995)']]);
  const generation = sql(file, 'SELECT generation FROM published_epg_authority')[0].generation;
  assert.equal((await PublishedEpg.readKeyedShowsAt(envOf(file), 'r2', generation, ['tmdb_102'])).get('tmdb_102').length, 1);
  assert.notEqual(await PublishedEpg.assignedShowsSignature(envOf(file), 'r2'), signature);
  assert.deepEqual(await finds(file, 'r2'), ['102'], 'a chosen Film outside the Watchlist with a high prediction is a Find');
  const sealed = await PublishedEpg.readSealedDocumentAt(envOf(file), 'r2', 'programme', generation);
  assert.equal(sealed.films.flatMap(film => film.shows).some(show => show.channelId === 'c1'), false, 'the sealed read leaves the refused showing out');

  // «Отменить» of the choice: the airing is detached again and can be given another Film; then the detach is undone too.
  assert.equal((await undo(file, chosen.body.press)).status, 200);
  assert.deepEqual(shows(file, 'r2'), [['c2', 2, 'lidA', 'title_year'], ['c3', 3, 'lidC', 'title_year']]);
  assert.deepEqual(await finds(file, 'r2'), []);
  assert.deepEqual(presses(file).at(-1).chosen_film_id, null);
  // A Watchlist member is written under its member id and is no Find.
  const member = await choose(file, detached.body.press, 'C');
  assert.equal(member.status, 200, JSON.stringify(member.body));
  assert.deepEqual(shows(file, 'r2')[0], ['c1', 2, 'lidC', 'owner']);
  assert.deepEqual(await finds(file, 'r2'), []);
  assert.equal((await undo(file, member.body.press)).status, 200);
  assert.equal((await undo(file, detached.body.press)).status, 200);
  assert.deepEqual(shows(file, 'r2')[0], ['c1', 2, 'lidA', 'title_year']);
  assert.equal((await choose(file, detached.body.press, 'B')).body.code, 'press_undone');

  // Changing a choice: detach the chosen Film, then choose another; B and A stay refused, and «Отменить» returns the previous choice.
  const first = await detach(file, 'A', 'c1', 2);
  await choose(file, first.body.press, 'B');
  const again = await detach(file, 'B', 'c1', 2);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(shows(file, 'r2').filter(row => row[0] === 'c1'), []);
  assert.equal((await undo(file, again.body.press)).status, 200);
  assert.deepEqual(shows(file, 'r2').filter(row => row[0] === 'c1'), [['c1', 2, 'tmdb_102', 'owner']]);
  const final = await detach(file, 'B', 'c1', 2);
  const picked = await choose(file, final.body.press, 'C');
  assert.deepEqual(shows(file, 'r2').filter(row => row[0] === 'c1'), [['c1', 2, 'lidC', 'owner']]);
  assert.equal(picked.status, 200);
}

// ---- only the newest live press of an airing can be undone ----
{
  // A choose whose reply was lost leaves «Отменить» on the detach: it is refused and the choice stands.
  const file = await two();
  const detached = await detach(file, 'A', 'c1', 2);
  const first = await choose(file, detached.body.press, 'B');
  assert.deepEqual([(await undo(file, detached.body.press)).body.code, presses(file).length], ['press_superseded', 2]);
  // A choice changed elsewhere: «Отменить» of the older one does not remove the newer row.
  const again = await detach(file, 'B', 'c1', 2);
  const second = await choose(file, again.body.press, 'C');
  for (const press of [first.body.press, again.body.press]) assert.equal((await undo(file, press)).body.code, 'press_superseded');
  assert.deepEqual(shows(file, 'r2').filter(row => row[0] === 'c1'), [['c1', 2, 'lidC', 'owner']]);
  // Newest first, each press can be undone in turn.
  for (const press of [second.body.press, again.body.press, first.body.press, detached.body.press]) assert.equal((await undo(file, press)).status, 200, String(press));
  assert.deepEqual(shows(file, 'r2').filter(row => row[0] === 'c1'), [['c1', 2, 'lidA', 'title_year']]);
}
{
  // A choice that lands between the undo's read and its batch: the batch is refused whole and the undo reads again.
  const file = await two();
  const detached = await detach(file, 'A', 'c1', 2);
  let raced = null;
  const response = await context.worker.fetch(new Request(ORIGIN + '/api/airing-correction', {method: 'POST', headers: {...ownerHeaders, Origin: ORIGIN, 'Content-Type': 'application/json'}, body: JSON.stringify({action: 'undo', requestId: requestId(), press: detached.body.press})}),
    envOf(file, {onBatch: async () => { raced ??= await choose(file, detached.body.press, 'B'); }}), {waitUntil() {}});
  assert.equal(raced.status, 200, JSON.stringify(raced.body));
  assert.deepEqual([response.status, (await response.json()).code], [409, 'press_superseded']);
  assert.deepEqual(presses(file).map(row => row.kind), ['detach', 'choose']);
}

// ---- one history row per airing when it moved between the detach and the choice ----
for (const scanRead of [true, false]) {
  const file = world(); previous = null;
  const shifted = -0.75, later = [slot('C', 'c3', 3, 'Ronin')];
  await publish(file, 'r1', [slot('A', 'c1', -1), ...later], {publishedAt: -0.6});
  await publish(file, 'r2', [slot('A', 'c1', -1), ...later], {publishedAt: -0.5});
  assert.deepEqual(history(file), [['c1', -1, 'lidA', 'title_year']]);
  const detached = await detach(file, 'A', 'c1', -1);
  // The next run has no title match; its scan either read the answer (the shifted slot is in the document) or had read the answers before the press.
  await publish(file, 'r3', later, {publishedAt: 0, ...(scanRead ? {correctionSlots: [read('c1', shifted)]} : {})});
  const chosen = await choose(file, detached.body.press, 'B');
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  const start = scanRead ? shifted : -1;
  assert.deepEqual(shows(file, 'r3').filter(row => row[0] === 'c1'), [['c1', start, 'tmdb_102', 'owner']]);
  assert.deepEqual(history(file), [['c1', start, 'tmdb_102', 'owner']]);
  for (const [run, publishedAt] of [['r4', 0.1], ['r5', 0.2], ['r6', 0.3]]) await publish(file, run, later, {publishedAt, correctionSlots: [read('c1', shifted)]});
  assert.deepEqual(history(file), [['c1', shifted, 'tmdb_102', 'owner']], scanRead ? 'the scan read the answer' : 'the scan had not read the answer');
  // It moves again: still one row.
  for (const [run, publishedAt] of [['r7', 0.4], ['r8', 0.5]]) await publish(file, run, later, {publishedAt, correctionSlots: [read('c1', -0.875)]});
  assert.deepEqual(history(file), [['c1', -0.875, 'tmdb_102', 'owner']]);
}

// ---- publication writes the choice from the scan's slot (decision 8) ----
{
  const file = await two();
  const detached = await detach(file, 'A', 'c1', 2);
  await choose(file, detached.body.press, 'B');
  const c1 = run => shows(file, run).filter(row => row[0] === 'c1');
  // Title matching still holds the refused Film there: replaced.
  await publish(file, 'r3', BASE, {publishedAt: 0.1, correctionSlots: [read('c1', 2)]});
  assert.deepEqual(c1('r3'), [['c1', 2, 'tmdb_102', 'owner']]);
  // It finds nothing there (collision, uncertain, a Discovery candidate): written from the scan's slot.
  await publish(file, 'r4', [slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0.2, correctionSlots: [read('c1', 2)]});
  assert.deepEqual(c1('r4'), [['c1', 2, 'tmdb_102', 'owner']]);
  // The airing moved by ten minutes: the choice follows the scan.
  await publish(file, 'r5', [], {publishedAt: 0.3, correctionSlots: [read('c1', 2 + 1 / 6)]});
  assert.deepEqual(c1('r5'), [['c1', 2 + 1 / 6, 'tmdb_102', 'owner']]);
  // A same-run replacement keeps it, also from a document that carries no scan slot.
  const document = plain(await PublishedEpg.readCompletedProgramme(envOf(file), 'r5'));
  delete document.correctionSlots; delete document.catalogFilms;
  assert.equal(await PublishedEpg.patchProgramme(envOf(file), 'r5', document), true);
  assert.deepEqual(c1('r5'), [['c1', 2 + 1 / 6, 'tmdb_102', 'owner']]);
  // A run whose scan did not read the airing has no row, and an `owner` row is never carried from the last replayed run.
  sql(file, `UPDATE published_epg_generation SET discovery_replayed_at='${AT}' WHERE programme_run_id='r5'`);
  await publish(file, 'r6', [slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0.4});
  assert.deepEqual(c1('r6'), []);
  assert.equal((await guide(file)).some(row => row[0] === 'c1'), false);
  // The chosen Film was removed from the catalogue: not shown, and the refusal stays.
  sql(file, `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,origin,recorded_at) VALUES ('r2','${filmId('B')}','remove','site','${AT}')`);
  await publish(file, 'r7', BASE, {publishedAt: 0.5, correctionSlots: [read('c1', 2)]});
  assert.deepEqual(c1('r7'), []);
}

// ---- a choice pressed while a publication runs reaches the new run through the catch-up ----
{
  const file = await two();
  const detached = await detach(file, 'A', 'c1', 2);
  const plan = Correction.planPublication;
  let picked = null;
  Correction.planPublication = async (...args) => {
    const out = await plan(...args);
    Correction.planPublication = plan;
    picked = await choose(file, detached.body.press, 'B');
    return out;
  };
  await publish(file, 'r3', [slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0.1, correctionSlots: [read('c1', 2)]});
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.deepEqual(shows(file, 'r3').filter(row => row[0] === 'c1'), [['c1', 2, 'tmdb_102', 'owner']]);
  // And an undo landing between the read and the batch adds nothing.
  Correction.planPublication = async (...args) => {
    const out = await plan(...args);
    Correction.planPublication = plan;
    assert.equal((await undo(file, picked.body.press)).status, 200);
    return out;
  };
  await publish(file, 'r4', [slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0.2, correctionSlots: [read('c1', 2)]});
  assert.deepEqual(shows(file, 'r4').filter(row => row[0] === 'c1'), []);
}

// ---- an airing that started: the history holds the chosen Film ----
{
  const file = world(); previous = null;
  const past = [slot('A', 'c1', -5), slot('C', 'c3', 3, 'Ronin')];
  await publish(file, 'r1', past, {publishedAt: -1});
  await publish(file, 'r2', past, {publishedAt: 0});
  assert.deepEqual(history(file), [['c1', -5, 'lidA', 'title_year']]);
  const detached = await detach(file, 'A', 'c1', -5);
  const chosen = await choose(file, detached.body.press, 'B');
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.deepEqual(history(file), [['c1', -5, 'tmdb_102', 'owner']]);
  // The next publications keep it: the capture copies the `owner` row of the outgoing run.
  await publish(file, 'r3', past, {publishedAt: 0.1, correctionSlots: [read('c1', -5)]});
  await publish(file, 'r4', past, {publishedAt: 0.2, correctionSlots: [read('c1', -5)]});
  assert.deepEqual(history(file), [['c1', -5, 'tmdb_102', 'owner']]);
  assert.equal((await undo(file, chosen.body.press)).status, 200);
  assert.deepEqual(history(file), []);
  assert.deepEqual(shows(file, 'r4').filter(row => row[0] === 'c1'), []);
  assert.equal((await undo(file, detached.body.press)).status, 200);
  assert.deepEqual(history(file), [['c1', -5, 'lidA', 'title_year']]);
}

// ---- the scan reports the showings of live answers, whatever matching decides, and never on a deny_all channel ----
{
  const file = await two();
  await detach(file, 'A', 'c1', 2);
  const watch = await Correction.scanWatch(envOf(file));
  const time = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
  const programme = (channel, hour, title) => `<programme start="${time(at(hour))}" stop="${time(at(hour + 2))}" channel="${channel}"><title>${title}</title></programme>`;
  const xml = '<tv>' + ['c1', 'c2', 'c9'].map(id => `<channel id="${id}"><display-name>${id.toUpperCase()}</display-name></channel>`).join('')
    + programme('c1', 2, 'Heat (1995)') + programme('c2', 2, 'Heat (1995)') + programme('c9', 2, 'Heat (1995)') + '</tv>';
  const scan = async options => plain((await scope('scanEPG')(new Blob([xml]).stream(), [], NOW, {correctionWatch: watch, ...options})).correctionSlots ?? []);
  assert.deepEqual(await scan(), [{channelId: 'c1', channel: 'C1', start: at(2), end: at(4), epgTitle: 'Heat (1995)'}]);
  assert.deepEqual(await scan({policies: new Map([['c1', {policy: 'deny_all', basis: 'owner'}]])}), []);
  assert.equal(await Correction.scanWatch(envOf(world())), null, 'no answer: nothing is watched');
}

console.log('airing choice: picker, choice, readers, Finds, publication, catch-up, history, undo and scan slots passed');
