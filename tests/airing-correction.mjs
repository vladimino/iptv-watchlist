// AIR-1318 / ADR 0333 (with Amendment 1), detach and undo: the press and its evidence, the immediate fix of the published airing and the history, the answer at publication and at reads, Discovery's
// occupied airing and the cache keys. The BUILT Worker bundle over a scratch sqlite D1 with the real migration chain; nothing calls Cloudflare or a provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {ownerCerts, ownerEnv, ownerHeaders} from './support/owner-access.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';

globalThis.fetch = () => { throw new Error('network is forbidden'); };
const H = 3600000, MIN = 60000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const at = hours => NOW + hours * H;
const AT = '2026-12-21T10:00:00.000Z';
const q = value => (value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'");

// The bundle in a vm: its scopes are reachable by name, so publication, the reads and the Worker's own fetch are the shipped code.
const bundle = fs.readFileSync(workerBundle().index, 'utf8').replace(/export \{[^}]+\};/g, '').replace('export const DiscoveryContinuation=', 'globalThis.DiscoveryContinuation=').replace('export default', 'globalThis.worker=');
const logs = [];
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, AbortController, Date, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, ReadableStream, atob, btoa, fetch: async input => ownerCerts(input) ?? Promise.reject(new Error('network is forbidden')), crypto: webcrypto, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, console: {log: line => logs.push(String(line)), error: line => logs.push(String(line)), warn() {}}});
vm.runInContext(bundle, context);
const scope = name => vm.runInContext(name, context);
const PublishedEpg = scope('PublishedEpg'), Correction = scope('AiringCorrection');
const bucket = new MemoryBucket();
const envOf = (file, options = {}) => ({DB: d1Standin(file, options), BUCKET: bucket, IPTV_DATA: bucket, R2: bucket, ...ownerEnv});

// ---- the world ----
const FILMS = {A: ['lidA', '101', 'Heat', 1995], B: ['lidB', '102', 'Heat', 2020], C: ['lidC', '103', 'Ronin', 1998]};
const filmId = key => 'film:tmdb:' + FILMS[key][1];
function world(upTo) {
  const file = migrated(upTo);
  sql(file, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;"
    + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
    + "UPDATE published_epg_authority SET mode='d1',cutover='open'");
  for (const [key, [lid, tmdb, title, year]] of Object.entries(FILMS)) sql(file,
    `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(filmId(key))},1,${q('tmdb:' + tmdb)},${q(title)},'${AT}');`
    + `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(filmId(key))},'tmdb','${tmdb}',1,0),(${q(filmId(key))},'letterboxd','${lid}',1,0);`
    + `INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,updated_at) VALUES (${q(filmId(key))},1,${year},120,'[]','{}','${AT}')`);
  return file;
}
// `slots`: [film key, channel, start hour, EPG title, basis]
const slot = (film, channel, hour, title = FILMS[film][2] + ' (' + FILMS[film][3] + ')', basis = 'title_year') => ({film, channel, hour, title, basis});
let previous = null;
async function publish(file, runId, slots, {publishedAt = 0} = {}) {
  const films = new Map();
  for (const s of slots) {
    const [lid, tmdb, title] = FILMS[s.film];
    if (!films.has(lid)) films.set(lid, {id: lid, tmdbId: tmdb, title, shows: []});
    films.get(lid).shows.push({channelId: s.channel, channel: s.channel.toUpperCase(), start: at(s.hour), end: at(s.hour + 2), epgTitle: s.title, basis: s.basis, matchReason: s.basis === 'title_duration' ? 'r' : null});
  }
  const programme = {runId, updatedAt: new Date(at(publishedAt)).toISOString(), films: [...films.values()]};
  const out = await PublishedEpg.publishGeneration(envOf(file), {programmeRunId: runId, phase: 'published', publishedAt: programme.updatedAt, expectedProgrammeRunId: previous, programme, watchlist: {films: [...films.values()].map(f => ({id: f.id, tmdbId: f.tmdbId}))}});
  previous = runId;
  assert.equal(out.pointed, true);
  return out;
}
const shows = (file, run) => sql(file, `SELECT film_id AS f, channel_id AS c, start_ms AS s FROM published_epg_show WHERE programme_run_id=${q(run)} ORDER BY channel_id, start_ms, film_id`).map(r => [r.c, (r.s - NOW) / H, r.f]);
const history = file => sql(file, 'SELECT channel_id AS c, start_ms AS s, film_id AS f FROM airing_history ORDER BY channel_id, start_ms').map(r => [r.c, (r.s - NOW) / H, r.f]);
const presses = file => sql(file, 'SELECT * FROM airing_press ORDER BY seq');

// The owner's requests through the Worker's own route.
let requests = 0;
const ORIGIN = 'https://iptv.test';
async function post(file, body, {origin = ORIGIN, onBatch = null} = {}) {
  const response = await context.worker.fetch(new Request(ORIGIN + '/api/airing-correction', {method: 'POST', headers: {...ownerHeaders, Origin: origin, 'Content-Type': 'application/json'}, body: JSON.stringify(body)}), envOf(file, {onBatch}), {waitUntil() {}});
  return {status: response.status, body: await response.json()};
}
const requestId = () => 'request-' + String(++requests).padStart(4, '0');
const detach = (file, film, channel, hour, id = requestId()) => post(file, {action: 'detach', requestId: id, channelId: channel, startMs: at(hour), filmId: filmId(film)});
const undo = (file, press, id = requestId()) => post(file, {action: 'undo', requestId: id, press});
const guide = async file => {
  const response = await context.worker.fetch(new Request(ORIGIN + '/api/guide/index'), envOf(file), {waitUntil() {}});
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return {epoch: body.epoch, shows: body.channels.flatMap(channel => channel.shows.map(row => [channel.channelId, (row[0] * 1000 - NOW) / H, row[3] ?? null]))};
};
const sealed = async (file, run) => (await PublishedEpg.readCompletedProgramme(envOf(file), run)).films.flatMap(f => f.shows.map(s => [s.channelId, (s.start - NOW) / H, f.id])).sort();

// ---- the press: the record, the published rows of every generation, the history, the caches ----
{
  const file = world(); previous = null;
  const base = [slot('A', 'c1', -5), slot('A', 'c1', 2), slot('A', 'c2', 2), slot('A', 'c1', 10), slot('C', 'c3', 3, 'Ronin', 'title_unique')];
  await publish(file, 'r1', base, {publishedAt: -1});
  await publish(file, 'r2', base, {publishedAt: 0});
  assert.deepEqual(history(file), [['c1', -5, 'lidA']]);
  sql(file, `INSERT INTO airing_context (channel_id,start_ms,end_ms,context_json) VALUES ('c1',${at(2)},${at(4)},'{"title":"Heat (1995)"}')`);
  sql(file, "INSERT OR IGNORE INTO film_airing_rarity_state (id) VALUES (1)");
  const before = await guide(file);
  assert.deepEqual(before.shows.find(s => s[0] === 'c1' && s[1] === 2), ['c1', 2, {correct: 1}], 'a title match can be corrected');

  // Refusals write nothing.
  assert.equal((await detach(file, 'C', 'c1', 2)).body.code, 'airing_gone', 'the slot holds another Film');
  assert.equal((await detach(file, 'A', 'c1', 3)).body.code, 'airing_gone');
  assert.equal((await post(file, {action: 'detach', requestId: requestId(), channelId: 'c1', startMs: at(2), filmId: filmId('A')}, {origin: 'https://evil.test'})).status, 403);
  assert.equal((await post(file, {action: 'choose', requestId: requestId(), press: 1})).status, 400);
  sql(file, "UPDATE film_airing_rarity_state SET repair_run='repair-1'");
  assert.equal((await detach(file, 'A', 'c1', 2)).body.code, 'repair_in_progress');
  sql(file, "UPDATE film_airing_rarity_state SET repair_run=NULL");
  sql(file, "UPDATE published_epg_authority SET cutover='held'");
  assert.equal((await detach(file, 'A', 'c1', 2)).status, 503);
  sql(file, "UPDATE published_epg_authority SET cutover='open'");
  assert.equal(presses(file).length, 0);

  const epochGeneration = sql(file, 'SELECT generation FROM published_epg_authority')[0].generation;
  const answered = await detach(file, 'A', 'c1', 2, 'request-first');
  assert.deepEqual(answered, {status: 200, body: {contract: 'airing-correction/1', press: 1}});
  for (const run of ['r1', 'r2']) assert.deepEqual(shows(file, run), [['c1', -5, 'lidA'], ['c1', 10, 'lidA'], ['c2', 2, 'lidA'], ['c3', 3, 'lidC']], 'only this airing, in every retained generation');
  const [record] = presses(file);
  assert.deepEqual([record.kind, record.channel_id, record.start_ms, record.end_ms, record.anchor_start_ms, record.epg_title, record.basis, record.refused_film_key, record.refused_film_id, record.chosen_film_id, record.film_added, record.context_json],
    ['detach', 'c1', at(2), at(4), at(2), 'Heat (1995)', 'title_year', 'lidA', filmId('A'), null, 0, '{"title":"Heat (1995)"}']);
  assert.deepEqual(JSON.parse(record.removed_shows_json).map(row => [row.film_id, row.start_ms]), [['lidA', at(2)]]);
  assert.equal(record.removed_history_json, '[]');
  assert.deepEqual(sql(file, `SELECT stale FROM film_airing_rarity WHERE film_id=${q(filmId('A'))}`), [{stale: 1}]);
  assert.equal(Number(sql(file, 'SELECT repair_epoch AS e FROM film_airing_rarity_state')[0].e), 1);
  assert.equal(sql(file, 'SELECT generation FROM published_epg_authority')[0].generation, epochGeneration, 'no programme generation moves');
  const after = await guide(file);
  assert.equal(after.shows.some(s => s[0] === 'c1' && s[1] === 2), false);
  assert.notEqual(after.epoch, before.epoch, 'the newest press is part of the epoch');
  assert.deepEqual(await sealed(file, 'r2'), [['c1', -5, 'lidA'], ['c1', 10, 'lidA'], ['c2', 2, 'lidA'], ['c3', 3, 'lidC']], 'the completed read leaves the refused showing out');
  assert.equal(JSON.parse(sql(file, "SELECT group_concat(payload_json,'') AS t FROM published_epg_document WHERE programme_run_id='r2' AND kind='programme'")[0].t).films[0].shows.length, 4, 'the sealed document is not rewritten');

  // A retry of the same press appends nothing; the same request id for another airing is refused.
  assert.deepEqual(await detach(file, 'A', 'c1', 2, 'request-first'), answered);
  assert.equal((await detach(file, 'A', 'c2', 2, 'request-first')).body.code, 'request_conflict');
  assert.equal((await detach(file, 'C', 'c1', 2, 'request-first')).body.code, 'request_conflict', 'the same request for another Film');
  assert.equal(presses(file).length, 1);

  // A past airing leaves the history too, and the undo returns it.
  const past = await detach(file, 'A', 'c1', -5);
  assert.equal(past.status, 200);
  assert.deepEqual(history(file), []);
  assert.deepEqual(JSON.parse(presses(file)[1].removed_history_json).map(row => [row.film_id, row.start_ms]), [['lidA', at(-5)]]);
  const back = await undo(file, past.body.press, 'request-undo');
  assert.equal(back.status, 200);
  assert.deepEqual(history(file), [['c1', -5, 'lidA']]);
  assert.ok(shows(file, 'r2').some(s => s[1] === -5));
  assert.equal(shows(file, 'r1').some(s => s[1] === -5), false, 'older generations are not refilled');
  assert.deepEqual(await undo(file, past.body.press, 'request-undo'), back, 'a repeated undo appends nothing');
  assert.equal((await undo(file, past.body.press)).body.press, back.body.press);
  assert.equal((await undo(file, 999)).body.code, 'press_not_found');
  assert.deepEqual(presses(file).map(row => [row.kind, row.undoes_seq]), [['detach', null], ['detach', null], ['undo', 2]]);

  // ---- publication applies the live answers (decisions 5, 6 and 12) ----
  // The airing comes back 10 minutes later; another channel, another time, a remake with another year and a shift of 40 minutes are other airings.
  await publish(file, 'r3', [slot('A', 'c1', 2 + 1 / 6), slot('A', 'c2', 2), slot('A', 'c1', 10)], {publishedAt: 0.1});
  assert.deepEqual(shows(file, 'r3'), [['c1', 10, 'lidA'], ['c2', 2, 'lidA']]);
  assert.deepEqual(await sealed(file, 'r3'), [['c1', 10, 'lidA'], ['c2', 2, 'lidA']]);
  await publish(file, 'r4', [slot('B', 'c1', 2)], {publishedAt: 0.2});
  assert.deepEqual(shows(file, 'r4'), [['c1', 2, 'lidB']], 'a title match to a Film that was not refused is shown, here another year');
  await publish(file, 'r5', [slot('A', 'c1', 2 + 40 / 60)], {publishedAt: 0.3});
  assert.equal(shows(file, 'r5').length, 1, 'a larger shift loses the answer');
  // Two consecutive showings of one title: one answer claims the nearest only.
  await publish(file, 'r6', [slot('A', 'c1', 2 - 1 / 12), slot('A', 'c1', 2 + 1 / 3)], {publishedAt: 0.4});
  assert.deepEqual(shows(file, 'r6').map(s => s[1]), [2 + 1 / 3]);
  // The same slot title under another Film without a year: detach A, then B; A does not come back.
  await publish(file, 'r7', [slot('B', 'c1', 2, 'Heat')], {publishedAt: 0.5});
  assert.equal((await detach(file, 'B', 'c1', 2)).status, 200);
  assert.equal(presses(file).at(-1).anchor_start_ms, at(2), 'the anchor is the first answered start');
  await publish(file, 'r8', [slot('A', 'c1', 2, 'Heat')], {publishedAt: 0.6});
  assert.deepEqual(shows(file, 'r8'), []);
}

// ---- a press never makes a publication fail; what the batch did not apply is applied after the commit ----
{
  const file = world(); previous = null;
  await publish(file, 'r1', [slot('A', 'c1', 2), slot('C', 'c3', 3, 'Ronin')], {publishedAt: -1});
  // A press that lands after the publication read the answers, and finds the airing shifted in the new run: the catch-up locates it by the decision 5 rule.
  const plan = Correction.planPublication;
  let pressed = null;
  Correction.planPublication = async (...args) => {
    const out = await plan(...args);
    Correction.planPublication = plan;
    pressed = await detach(file, 'A', 'c1', 2);
    return out;
  };
  await publish(file, 'r2', [slot('A', 'c1', 2.25), slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0});
  assert.equal(pressed.status, 200);
  assert.deepEqual(shows(file, 'r2'), [['c3', 3, 'lidC']]);

  // The batch fails with the answer statements: it is committed without them and the catch-up applies them.
  sql(file, 'CREATE TABLE blocked (n INTEGER); INSERT INTO blocked VALUES (1); CREATE TRIGGER broken BEFORE DELETE ON published_epg_show WHEN EXISTS (SELECT 1 FROM blocked) BEGIN SELECT RAISE(ABORT, \'broken\'); END');
  logs.length = 0;
  await publish(file, 'r3', [slot('A', 'c1', 2), slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0.1});
  assert.equal(sql(file, 'SELECT programme_run_id AS p FROM published_epg_authority')[0].p, 'r3');
  assert.equal(shows(file, 'r3').length, 2);
  assert.ok(logs.some(line => line.includes('airing_correction_unapplied')), 'the failed catch-up is logged');
  assert.deepEqual(await sealed(file, 'r3'), [['c3', 3, 'lidC']], 'the completed read still applies the refusal to the sealed document');
  sql(file, 'DELETE FROM blocked');
  await publish(file, 'r4', [slot('A', 'c1', 2), slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0.2});
  assert.deepEqual(shows(file, 'r4'), [['c3', 3, 'lidC']], 'the next publication applies the answers');

  // A same-run replacement applies them inside its batch.
  const document = {runId: 'r4', updatedAt: new Date(at(0.2)).toISOString(), films: [{id: 'lidA', tmdbId: '101', title: 'Heat', shows: [{channelId: 'c1', channel: 'C1', start: at(2), end: at(4), epgTitle: 'Heat (1995)', basis: 'title_year', matchReason: null}]}]};
  assert.equal(await PublishedEpg.patchProgramme(envOf(file), 'r4', document), true);
  assert.deepEqual(shows(file, 'r4'), []);

  // Unreadable answers never fail a publication or the completed read.
  sql(file, 'ALTER TABLE airing_press RENAME COLUMN removed_shows_json TO renamed');
  await publish(file, 'r5', [slot('A', 'c1', 2)], {publishedAt: 0.3});
  assert.equal(shows(file, 'r5').length, 1);
  assert.equal((await sealed(file, 'r5')).length, 1);
}

// ---- a member whose only showing is detached stays in the programme ----
{
  const file = world(); previous = null;
  await publish(file, 'r1', [slot('A', 'c1', 2), slot('C', 'c3', 3, 'Ronin')]);
  assert.equal((await detach(file, 'A', 'c1', 2)).status, 200);
  const programme = await PublishedEpg.readCompletedProgramme(envOf(file), 'r1');
  assert.deepEqual([...programme.films.map(film => [film.id, film.shows.length])], [['lidA', 0], ['lidC', 1]].map(x => x));
  assert.equal(programme.films[0].availableUntil, null);
}

// ---- an undo between a read and its batch ----
{
  const file = world(); previous = null;
  await publish(file, 'r1', [slot('A', 'c1', -5), slot('C', 'c3', 3, 'Ronin')], {publishedAt: -1});
  await publish(file, 'r2', [slot('A', 'c1', -5), slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0});
  const pressed = await detach(file, 'A', 'c1', -5);
  assert.deepEqual(history(file), []);
  // The publication read the answer, then the owner undid it: neither the new run nor the history loses the airing.
  const plan = Correction.planPublication;
  Correction.planPublication = async (...args) => {
    const out = await plan(...args);
    Correction.planPublication = plan;
    assert.equal(out.statements.length > 0, true);
    assert.equal((await undo(file, pressed.body.press)).status, 200);
    return out;
  };
  await publish(file, 'r3', [slot('A', 'c1', -5), slot('C', 'c3', 3, 'Ronin')], {publishedAt: 0.1});
  assert.deepEqual(shows(file, 'r3'), [['c1', -5, 'lidA'], ['c3', 3, 'lidC']]);
  assert.deepEqual(history(file), [['c1', -5, 'lidA']]);

  // The same for the catch-up: an answer is live and its row is still there, and the undo lands before the batch.
  const again = await detach(file, 'A', 'c1', -5);
  sql(file, `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,source_tmdb) VALUES ('r3','lidA','c1',${at(-5)},${at(-3)},'C1','Heat (1995)','title_year','101')`);
  let undone = null;
  await Correction.catchUp(envOf(file, {onBatch: async () => { undone ??= await undo(file, again.body.press); }}).DB);
  assert.equal(undone.status, 200);
  assert.ok(shows(file, 'r3').some(s => s[1] === -5), 'the undone airing is not deleted');
}

// ---- the press commits only while the run still holds the addressed row ----
{
  const file = world(); previous = null;
  await publish(file, 'r1', [slot('A', 'c1', 2)], {publishedAt: -1});
  let moved = 0;
  const gone = await post(file, {action: 'detach', requestId: requestId(), channelId: 'c1', startMs: at(2), filmId: filmId('A')},
    {onBatch: async () => { if (!moved++) sql(file, 'DELETE FROM published_epg_show'); }});
  assert.deepEqual([moved, gone.status, gone.body.code, presses(file).length], [1, 409, 'airing_gone', 0], 'the row left between the read and the batch');
  // Another publication between the read and the batch: the press is read again and applied to the new run.
  previous = null;
  const other = world();
  await publish(other, 'r1', [slot('A', 'c1', 2)], {publishedAt: -1});
  let published = 0;
  const moving = await post(other, {action: 'detach', requestId: requestId(), channelId: 'c1', startMs: at(2), filmId: filmId('A')},
    {onBatch: async () => { if (!published++) await publish(other, 'r2', [slot('A', 'c1', 2)], {publishedAt: 0}); }});
  assert.deepEqual([moving.status, published, presses(other).length], [200, 2, 1], 'the first batch was refused whole');
  assert.deepEqual([shows(other, 'r1'), shows(other, 'r2')], [[], []]);
}

// ---- without the tables of migration 0125 nothing is offered and publication is unchanged ----
{
  const file = world(124); previous = null;
  await publish(file, 'r1', [slot('A', 'c1', 2)], {publishedAt: 0});
  assert.deepEqual((await guide(file)).shows, [['c1', 2, null]]);
  assert.deepEqual([(await detach(file, 'A', 'c1', 2)).status, (await undo(file, 1)).status], [503, 503]);
  assert.equal(await Correction.planPublication(envOf(file).DB, {target: 'r1', shows: []}), null);
}

// ---- Discovery's insert treats an airing with a live answer as occupied (decision 13) ----
{
  const file = world(); previous = null;
  await publish(file, 'r1', [slot('A', 'c1', 2)]);
  assert.equal((await detach(file, 'A', 'c1', 2)).status, 200);
  const Discovery = scope('DiscoveryAuthority'), env = {...envOf(file), discoveryLease: null};
  sql(file, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
  const taken = await Discovery.acquireLease(env, {programmeRunId: 'r1', role: 'epg'});
  assert.ok(taken.lease, JSON.stringify(taken));
  env.discoveryLease = taken.lease;
  const show = (channelId, hour) => ({channelId, channel: channelId.toUpperCase(), start: at(hour), end: at(hour + 2)});
  const item = {key: 'heat|', title: 'Heat', normalizedTitle: 'heat', year: null, durations: [120], shows: [show('c1', 2.25), show('c2', 2)], seenInLatestSnapshot: true, lastAiring: at(2)};
  await Discovery.ingestLedger(env, {programmeRunId: 'r1', handoff: true, lease: env.discoveryLease, items: (async function* () { yield item; })()});
  await Discovery.writeDecisionDelta(env, {[item.key]: {previous: null, next: {status: 'verified', filmId: filmId('A'), tmdbId: '101', canonicalIdentity: 'tmdb:101', identitySource: 'tmdb_detail', anchor: [120], evidenceKey: Discovery.evidenceKey(item)}}});
  const out = await Discovery.assignObservationSlots(env, {observationKey: item.key, programmeRunId: 'r1'});
  assert.deepEqual([out.outcomes.assigned, out.outcomes.slot_taken], [1, 1], JSON.stringify(out));
  assert.deepEqual(shows(file, 'r1'), [['c2', 2, 'tmdb_101']]);
  // The replay, the other writer of assigned rows, leaves the detached airing free too.
  sql(file, 'DELETE FROM published_epg_show');
  const replayed = await Discovery.replayUnassignedSlots(env, {programmeRunId: 'r1'});
  assert.deepEqual([replayed.outcomes.assigned, replayed.outcomes.guard_skipped], [1, 1], JSON.stringify(replayed));
  assert.deepEqual(shows(file, 'r1'), [['c2', 2, 'tmdb_101']]);
  // A press that lands between the check and the insert holds too, for the replay and for the attachment.
  const guardReplay = Correction.discoveryGuard;
  Correction.discoveryGuard = async (...args) => {
    const answered = await guardReplay(...args);
    Correction.discoveryGuard = guardReplay;
    sql(file, "INSERT INTO airing_press (request_id,kind,pressed_at,channel_id,start_ms,end_ms,anchor_start_ms,epg_title,basis,refused_film_key) VALUES ('late-replay','detach','" + AT + "','c9',0,1,0,'x','title_year','k')");
    return answered;
  };
  sql(file, 'DELETE FROM published_epg_show');
  const late = await Discovery.replayUnassignedSlots(env, {programmeRunId: 'r1'});
  assert.equal(late.outcomes.assigned, 0, JSON.stringify(late));
  assert.deepEqual(shows(file, 'r1'), []);
  // A press that lands between the check and the insert holds too.
  const guard = Correction.discoveryGuard;
  Correction.discoveryGuard = async (...args) => {
    const answered = await guard(...args);
    Correction.discoveryGuard = guard;
    sql(file, "INSERT INTO airing_press (request_id,kind,pressed_at,channel_id,start_ms,end_ms,anchor_start_ms,epg_title,basis,refused_film_key) VALUES ('late-press','detach','" + AT + "','c9',0,1,0,'x','title_year','k')");
    return answered;
  };
  sql(file, "DELETE FROM published_epg_show");
  const raced = await Discovery.assignObservationSlots(env, {observationKey: item.key, programmeRunId: 'r1'});
  assert.equal(raced.outcomes.assigned, 0, JSON.stringify(raced));
  assert.deepEqual(shows(file, 'r1'), []);
}

// The deletes seek the primary keys; they never scan a table of all generations.
{
  const file = world();
  for (const statement of [Correction.SHOW_DELETE_SQL, Correction.HISTORY_DELETE_SQL]) {
    const plan = d1Standin(file).sql('EXPLAIN QUERY PLAN ' + statement.replace('?', "'[]'")).map(row => row.detail).join(' | ');
    assert.match(plan, /SEARCH (published_epg_show|airing_history) USING/, plan);
  }
}

console.log('airing correction: detach and undo, evidence, history, publication, catch-up, reads and cache keys passed');
