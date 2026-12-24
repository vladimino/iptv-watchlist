// AIR-1005. The Discovery replay lap and the availability binder lap of a new generation finish within one series of chunks however slow a D1 round trip is.
// The real chunk (`advanceDiscovery` with the Workflow's 300 s budget) runs on the full current migration chain with AVAILABILITY_SOURCE_REFS=on and the binding module, over a VIRTUAL clock: every D1 round trip (a standalone
// query or one batch) advances it by the modelled latency and nothing sleeps. Nothing here calls Cloudflare, TMDB or production D1.
//
// The fixture is LAP_PAGES replay pages, more than one chunk may take, not the production volume: 95 pages take about a minute per latency. The production-size claim is therefore an explicit calculation on what this run measured
// (round trips per page and before the first page) and is asserted below. `LAP_OBSERVATIONS=9040 LAP_FILMS=7088` runs the real volume with the same assertions; `LAP_TREE=<checkout>` runs the source of another tree.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {migrationNames, migrationSql} from './schema-template.mjs';

const TREE = process.env.LAP_TREE || process.cwd();
const load = name => import(pathToFileURL(path.join(TREE, 'src', name)).href);
const Authority = await load('discovery-authority.js');
const Binding = await load('availability-binding.js');
const VERBOSE = !!process.env.LAP_REPORT;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-discovery-lap-'));
process.on('exit', () => { try { fs.rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ } });
const sqlite = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const rows = (file, text) => { const r = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : []; };

// ---- The world: observations of about 1.9 slots each, verified on Films with three claims, none assigned yet; sealed rows that a publish left without their canonical Film; candidates with no decision ----
const PRODUCTION = {observations: 9040, sealedTuples: 290, chunks: 12};
const PAGE = Authority.REPLAY_PAGE, PAGE_CAP = 12, RENEWAL_TRIPS = 10;
const LAP_PAGES = 14;
const OBSERVATIONS = Number(process.env.LAP_OBSERVATIONS) || PAGE * (LAP_PAGES - 1) + 40;
const FILMS = Number(process.env.LAP_FILMS) || Math.round(OBSERVATIONS * 0.78);
const SEALED = process.env.LAP_OBSERVATIONS ? PRODUCTION.sealedTuples : 40, UNRESOLVABLE = 5, CANDIDATES = 20;
const RUN = 'run-lap', MIN = 60000, AT = '2026-12-06T10:00:00.000Z';
const START = Math.floor((Date.now() + 6 * 3600000) / 600000) * 600000;
const filmId = n => 'film:' + String(100000 + n).padStart(22, '0');
const base = path.join(root, 'base.sqlite');
const OPEN_FILM_PERSON = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
{
  // 0069's guard needs the Film/Person authority opened first, as in tests/availability-binding-discovery.mjs.
  const chain = migrationNames(), number = name => Number(name.slice(0, 4));
  sqlite(base, migrationSql(chain.filter(name => number(name) <= 68)));
  sqlite(base, OPEN_FILM_PERSON);
  sqlite(base, migrationSql(chain.filter(name => number(name) > 68)));
  sqlite(base, "UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; DROP TABLE discovery_epg_priority");
  let text = 'BEGIN;';
  for (let n = 0; n < FILMS + SEALED; n++) text += `INSERT INTO film (id,contract_version,updated_at) VALUES ('${filmId(n)}',1,'${AT}');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${filmId(n)}',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${filmId(n)}','tmdb','${500000 + n}',1,0),('${filmId(n)}','letterboxd','Ab${1000 + n}',1,0),('${filmId(n)}','letterboxd_slug','slug-${n}',1,0);`;
  sqlite(base, text + 'COMMIT;');
}
let slots = 0, undecided = null;
{
  const env = {DB: d1Standin(base), BUCKET: new MemoryBucket(), discoveryLease: null, AVAILABILITY_SOURCE_REFS: 'on'};
  const taken = await Authority.acquireLease(env, {programmeRunId: null});
  env.discoveryLease = taken.lease;
  const items = [];
  for (let n = 0; n < OBSERVATIONS; n++) {
    const count = n % 10 === 0 ? 1 : 2;
    slots += count;
    const shows = Array.from({length: count}, (_, i) => { const start = START + (n % 200) * 600000 + i * 86400000; return {channelId: 'c' + n + '_' + i, channel: 'Channel', start, end: start + 90 * MIN}; });
    items.push({key: 'o' + String(n).padStart(5, '0'), title: 'Title ' + n, normalizedTitle: 'title ' + n, year: 2001, durations: [90], shows, seenInLatestSnapshot: true, lastAiring: shows.at(-1).start});
  }
  const verified = items.slice();
  for (let n = 0; n < CANDIDATES; n++) items.push({key: 'u' + String(n).padStart(3, '0'), title: 'Unknown ' + n, normalizedTitle: 'unknown ' + n, year: 1999, durations: [100], shows: [{channelId: 'u' + n, channel: 'Channel', start: START + n * 600000, end: START + n * 600000 + 100 * MIN}], seenInLatestSnapshot: true, lastAiring: START + n * 600000});
  undecided = items.find(item => item.key === 'u000');
  await Authority.ingestLedger(env, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () { for (const item of items) yield item; })()});
  sqlite(base, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','${AT}','x','${AT}');
INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'{"runId":"${RUN}","films":[]}');
UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7;`);
  let sealed = '';
  for (let n = 0; n < SEALED; n++) sealed += `INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, source_lid, source_tmdb) VALUES ('${RUN}','Ab${1000 + FILMS + n}','s${n}',${START},${START + 90 * MIN},'Channel','sealed','Ab${1000 + FILMS + n}','${500000 + FILMS + n}');`;
  for (let n = 0; n < UNRESOLVABLE; n++) sealed += `INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, source_lid, source_tmdb) VALUES ('${RUN}','Nope${n}','x${n}',${START},${START + 90 * MIN},'Channel','sealed','Nope${n}','${900000 + n}');`;
  sqlite(base, sealed);
  for (let at = 0; at < verified.length; at += 30) {
    const admissions = {}, delta = {}, group = verified.slice(at, at + 30);
    group.forEach((item, i) => {
      const tmdb = String(500000 + (at + i) % FILMS);
      admissions['tmdb_' + tmdb] = {id: 'tmdb_' + tmdb, tmdbId: tmdb, canonicalIdentity: 'tmdb:' + tmdb, title: 'Catalog ' + tmdb};
      delta[item.key] = {previous: null, next: {status: 'verified', filmId: 'tmdb_' + tmdb, tmdbId: tmdb, canonicalIdentity: 'tmdb:' + tmdb, identitySource: 'tmdb_detail', anchor: [90], evidenceKey: Authority.evidenceKey(item)}};
    });
    await Authority.upsertAdmissions(env, admissions, {lease: taken.lease});
    assert.equal((await Authority.writeDecisionDelta(env, delta)).written.length, group.length);
  }
  await Authority.releaseLease(env, taken.lease);
}

// ---- One series: chunks until the continuation stops asking for one at once ----
const RealDate = Date;
globalThis.availabilityBindingApi = () => Binding;
async function series(latencyMs, {chunkBudgetMs = 300000, maxChunks = PRODUCTION.chunks, source = base} = {}) {
  const file = path.join(root, 'w' + latencyMs + '-' + chunkBudgetMs + '-' + Math.random().toString(36).slice(2) + '.sqlite');
  fs.copyFileSync(source, file);
  const clock = {offset: 0}, origin = RealDate.now(), now = () => origin + clock.offset;
  class FakeDate extends RealDate { constructor(...args) { if (args.length) super(...args); else super(now()); } static now() { return now(); } }
  const trip = {n: 0, fetches: 0};
  const step = () => { trip.n++; clock.offset += latencyMs; };
  const db = d1Standin(file, {onQuery: step, onBatch: step});
  const env = {DB: db, BUCKET: new MemoryBucket(), discoveryLease: null, AVAILABILITY_SOURCE_REFS: 'on', TMDB_API_READ_ACCESS_TOKEN: 'test', TMDB_REQUEST_INTERVAL_MS: 0};
  const pages = {replay: [], binder: []};
  const spy = (name, list) => async (e, spec, ctx) => {
    const call = {at: []};
    const out = await Authority[name](e, {...spec, beforePage: async page => { await spec.beforePage?.(page); call.at.push(trip.n); }}, ctx);
    call.result = out; list.push(call);
    return out;
  };
  const authority = {...Authority, replayUnassignedSlots: spy('replayUnassignedSlots', pages.replay), bindUnattachedRows: spy('bindUnattachedRows', pages.binder)};
  const context = vm.createContext({console, Date: FakeDate, Promise, URL, URLSearchParams, AbortSignal, TextEncoder, TextDecoder, crypto: webcrypto, setTimeout, clearTimeout,
    fetch() { trip.fetches++; clock.offset += 400; return Promise.resolve(new Response(JSON.stringify({results: []}), {status: 200, headers: {'Content-Type': 'application/json'}})); },
    DiscoveryAuthority: authority, pinEpg: async value => value, nextCatchUpAt: () => new FakeDate(FakeDate.now() + 3600000).toISOString(), refreshPredictionQueue: async () => {},
    loadJSON: async (target, key) => { if (key === 'programme.json') return {runId: RUN, films: []}; if (key === 'epg/published-generation.json') return {phase: 'published', programmeRunId: RUN}; const routed = await Authority.routeRead(target, key); return routed.handled ? routed.value : null; },
    saveJSON: async (target, key, value) => { const routed = await Authority.routeWrite(target, key, value); if (!routed.handled) throw new Error('not stored'); }});
  for (const name of ['domain/film-person.js', 'domain/scored-resolution.js', 'domain/resolution-acceptance.js', 'sources.js', 'discovery.js']) vm.runInContext(fs.readFileSync(path.join(TREE, 'src', name), 'utf8'), context);
  const chunks = [];
  globalThis.Date = FakeDate;
  try {
    for (let n = 0; n < maxChunks; n++) {
      const before = {trips: trip.n, fetches: trip.fetches, at: clock.offset, replay: pages.replay.length, binder: pages.binder.length};
      const out = await context.advanceDiscovery(env, {caller: 'internal', chunkBudgetMs});
      const status = JSON.parse(rows(file, 'SELECT payload_json FROM discovery_status')[0].payload_json);
      const record = JSON.parse(rows(file, 'SELECT payload_json FROM discovery_continuation')[0].payload_json);
      chunks.push({out, status, record, trips: trip.n - before.trips, fetches: trip.fetches - before.fetches, ms: clock.offset - before.at, replay: pages.replay[before.replay], binder: pages.binder[before.binder]});
      if (record.stage !== 'paused' || record.reason !== null) break;
    }
  } finally { globalThis.Date = RealDate; }
  const count = where => Number(rows(file, `SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='${RUN}' AND ${where}`)[0].n);
  return {file, chunks, assigned: count("basis='discovery'"), unbound: count('canonical_film_id IS NULL'), latencyMs};
}
const lapChunk = (run, key) => run.chunks.findIndex(chunk => chunk.status[key]) + 1;

// 1. Every latency: each chunk moves the lap, both laps end inside the series, everything resolvable is attached, and the candidates are still served.
const LATENCIES = (process.env.LAP_LATENCIES || '50,160,200,300').split(',').map(Number), measured = [];
const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
for (const latencyMs of LATENCIES) {
  const run = await series(latencyMs), label = latencyMs + ' ms per round trip: ';
  const replayed = lapChunk(run, 'replayLapAt'), bound = lapChunk(run, 'bindLapAt');
  if (VERBOSE) for (const [i, chunk] of run.chunks.entries()) console.log(label + 'chunk ' + (i + 1), JSON.stringify({stage: chunk.out.stage, record: [chunk.record.stage, chunk.record.reason, chunk.record.remainingChunks], trips: chunk.trips, ms: chunk.ms, fetches: chunk.fetches, laps: chunk.status.laps, assigned: chunk.status.assignment.assigned, after: chunk.status.replayAfter, renewals: chunk.status.timings.renewals, remaining: chunk.status.remaining, waiting: chunk.status.waitingRetry, error: chunk.status.error}));
  let cursor = '';
  for (const [i, chunk] of run.chunks.entries()) {
    assert.equal(chunk.status.error, null, label + 'chunk ' + (i + 1) + ' has no error');
    if (i >= replayed && replayed) continue;
    assert.ok(chunk.status.replayLapAt || chunk.status.replayAfter > cursor, label + 'the replay cursor advances in chunk ' + (i + 1) + ': "' + cursor + '" -> "' + chunk.status.replayAfter + '"');
    cursor = chunk.status.replayAfter;
  }
  assert.ok(replayed > 0, label + 'the replay lap ends within ' + PRODUCTION.chunks + ' chunks');
  assert.ok(bound > 0, label + 'the binder lap ends within ' + PRODUCTION.chunks + ' chunks');
  assert.equal(run.assigned, slots, label + 'every eligible slot has its row');
  assert.equal(run.unbound, UNRESOLVABLE, label + 'only the rows the resolver cannot settle stay unattached');
  // Completion follows the laps: no chunk with an unfinished lap closes the series, and unattachable rows do not keep it open.
  for (const [i, chunk] of run.chunks.entries()) if (chunk.status.lapPending) {
    assert.equal(chunk.out.stage, 'partial', label + 'chunk ' + (i + 1) + ' with an open lap is partial');
    assert.deepEqual([chunk.record.stage, chunk.record.reason], ['paused', null], label + 'and the series goes on at once');
  }
  assert.equal(run.chunks.at(-1).status.lapPending, false, label + 'the series ends with no lap open');
  // The rest of the chunk still works: every candidate is searched, and the first chunk already starts them.
  assert.ok(run.chunks[0].fetches > 0, label + 'candidates start in the first chunk: ' + run.chunks[0].fetches);
  assert.ok(run.chunks.reduce((sum, chunk) => sum + chunk.status.checked, 0) >= CANDIDATES, label + 'every candidate is checked in the series');
  // The slice holds: a chunk spends its share on the laps, plus at most the page in flight when the slice ends.
  const first = run.chunks[0].replay, perPage = first.at.slice(1).map((at, i) => at - first.at[i]), trips = median(perPage);
  const slice = run.chunks[0].status.laps.sliceMs;
  assert.equal(slice, 75000);
  for (const chunk of run.chunks) assert.ok(chunk.status.timings.replayMs <= slice + 2 * trips * latencyMs + 20 * latencyMs, label + 'the laps keep to their slice: ' + chunk.status.timings.replayMs);
  for (const chunk of run.chunks) assert.ok(chunk.ms <= 300000, label + 'the chunk keeps to its budget: ' + chunk.ms);
  // The production lap from what was measured: the pages one chunk may take, by time and by the page cap.
  // `lead` are the round trips before the first page (the lease and the preflight); one lease renewal inside the slice is allowed for.
  const lead = first.at[0], byTime = Math.floor((slice - 500 - (lead + RENEWAL_TRIPS) * latencyMs) / (trips * latencyMs));
  const pagesPerChunk = Math.max(1, Math.min(PAGE_CAP, byTime)), chunksNeeded = Math.ceil(Math.ceil(PRODUCTION.observations / PAGE) / pagesPerChunk);
  assert.ok(chunksNeeded < PRODUCTION.chunks, label + 'a lap of ' + PRODUCTION.observations + ' observations fits one series: ' + chunksNeeded + ' chunks of ' + pagesPerChunk + ' pages');
  assert.ok(trips <= 18, label + 'round trips of one replay page: ' + trips);
  const binderPages = run.chunks.map(chunk => chunk.binder).filter(Boolean);
  assert.ok(binderPages.every(call => call.result.pages >= 1), label + 'the binder reads at least one page in every chunk that runs it');
  measured.push({latencyMs, chunks: run.chunks.length, replayLapChunk: replayed, binderLapChunk: bound, tripsPerPage: trips, tripsBeforeFirstPage: lead, pagesFirstChunk: run.chunks[0].status.laps.replay.pages, stop: run.chunks[0].status.laps.replay.stop, productionChunks: chunksNeeded, maxChunkMs: Math.max(...run.chunks.map(chunk => chunk.ms)), renewals: run.chunks.map(chunk => chunk.status.timings.renewals)});
}
console.log(JSON.stringify({observations: OBSERVATIONS, slots, measured}));

// 2. A D1 four times slower than the slowest observed: the replay uses the whole slice up, and the binder still gets its page. The lease lives through it.
{
  const run = await series(1200, {maxChunks: 1}), {status, out} = run.chunks[0];
  if (VERBOSE) console.log('1200', JSON.stringify({laps: status.laps, timings: status.timings, assigned: run.assigned}));
  assert.equal(out.error ?? null, null, 'no lost lease: ' + out.error);
  assert.equal(status.laps.replay.stop, 'time_slice');
  assert.ok(run.assigned > 0 && status.replayAfter > '' && status.laps.replay.advanced, 'the replay moves: ' + run.assigned);
  assert.deepEqual([status.laps.binder.pages, status.laps.binder.discarded, status.laps.binder.advanced], [1, 0, true], 'the binder gets one page after the slice is gone');
  assert.ok(status.timings.renewals > 1, 'the lease was renewed on the way');
  assert.ok(run.chunks[0].fetches > 0, 'and candidates still start');
}
// The guarantee by itself, without a clock: the slice is spent before the first page (`shouldStop` is always true).
{
  const file = path.join(root, 'first-page.sqlite');
  fs.copyFileSync(base, file);
  const env = {DB: d1Standin(file), BUCKET: new MemoryBucket(), discoveryLease: null, AVAILABILITY_SOURCE_REFS: 'on'};
  const taken = await Authority.acquireLease(env, {programmeRunId: RUN}), ctx = {lease: taken.lease, availabilityBinding: Binding}, spent = {programmeRunId: RUN, shouldStop: () => true};
  const pick = ({pages, discarded, stopReason}) => ({pages, discarded, stopReason});
  const page = await Authority.replayUnassignedSlots(env, {...spent, firstPageStop: () => false}, ctx);
  assert.deepEqual(pick(page), {pages: 1, discarded: 0, stopReason: 'time_slice'});
  assert.ok(page.outcomes.assigned > PAGE && page.after === 'o' + String(PAGE - 1).padStart(5, '0'), 'the whole first page is written and the cursor is its last key: ' + page.after);
  const tuples = await Authority.bindUnattachedRows(env, {...spent, firstPageStop: () => false}, ctx);
  assert.deepEqual({...pick(tuples), written: tuples.written}, {pages: 1, discarded: 0, stopReason: 'time_slice', written: Authority.BIND_PAGE});
  assert.match(tuples.after, /^tmdb:\d+$/);
  // The hard deadline bounds the first page too: before it nothing is read, inside it nothing is written, and the reason says which.
  for (const pass of ['replayUnassignedSlots', 'bindUnattachedRows']) {
    assert.deepEqual(pick(await Authority[pass](env, {...spent, firstPageStop: () => true}, ctx)), {pages: 0, discarded: 0, stopReason: 'persist_limit'}, pass);
    let asked = 0;
    const cut = await Authority[pass](env, {...spent, firstPageStop: () => asked++ > 0}, ctx);
    assert.deepEqual({...pick(cut), after: cut.after, complete: cut.complete}, {pages: 1, discarded: 1, stopReason: 'persist_limit', after: '', complete: false}, pass);
    assert.deepEqual(pick(await Authority[pass](env, {programmeRunId: RUN, maxPages: 1}, ctx)), {pages: 1, discarded: 0, stopReason: 'page_cap'}, pass);
  }
}

// 3. The synchronous 40 s caller keeps its 10 s share, moves the lap at 200 ms (the old code moved nothing) and still serves candidates.
{
  const run = await series(200, {chunkBudgetMs: 40000, maxChunks: 2}), [one, two] = run.chunks;
  if (VERBOSE) console.log('40 s', JSON.stringify(run.chunks.map(chunk => ({laps: chunk.status.laps, ms: chunk.ms, fetches: chunk.fetches, after: chunk.status.replayAfter}))));
  assert.equal(one.status.laps.sliceMs, 10000);
  assert.ok(one.status.replayAfter > '' && two.status.replayAfter > one.status.replayAfter, 'the cursor moves in both chunks');
  for (const chunk of run.chunks) {
    assert.ok(chunk.status.timings.replayMs <= 10000 + 20 * 200, 'the slice plus the page in flight: ' + chunk.status.timings.replayMs);
    assert.ok(chunk.fetches > 0, 'a candidate starts');
    assert.ok(chunk.ms <= 45000, 'the 40 s bound holds, with the lease and preflight before it: ' + chunk.ms);
  }
}
// 4. Completion. With no candidate left the item queue is empty after the first chunk, but the replay lap is not at its end (more pages than one chunk may take).
{
  const variant = async (name, waiting) => {
    const file = path.join(root, name + '.sqlite');
    fs.copyFileSync(base, file);
    sqlite(file, "DELETE FROM discovery_observation_show WHERE observation_key LIKE 'u%' AND observation_key<>'u000';DELETE FROM discovery_observation WHERE observation_key LIKE 'u%' AND observation_key<>'u000'");
    if (!waiting) { sqlite(file, "DELETE FROM discovery_observation_show WHERE observation_key='u000';DELETE FROM discovery_observation WHERE observation_key='u000'"); return file; }
    const env = {DB: d1Standin(file), BUCKET: new MemoryBucket(), discoveryLease: null};
    const taken = await Authority.acquireLease(env, {programmeRunId: RUN});
    env.discoveryLease = taken.lease;
    await Authority.writeDecisionDelta(env, {u000: {previous: null, next: {status: 'deferred', attempts: 1, deferReason: 'wall_budget', evidenceKey: Authority.evidenceKey(undecided), retryAt: new Date(Date.now() + 2 * 86400000).toISOString()}}});
    await Authority.releaseLease(env, taken.lease);
    return file;
  };
  const show = run => JSON.stringify(run.chunks.map(chunk => ({stage: chunk.out.stage, remaining: chunk.status.remaining, waiting: chunk.status.waitingRetry, retryAt: chunk.status.retryAt, lapPending: chunk.status.lapPending, record: [chunk.record.stage, chunk.record.reason, chunk.record.remainingChunks]})));
  // The chunks this lap takes when only the page cap paces it, as it does at 50 ms: a lap ends on its first page that is not full, so a last full page costs one more read.
  const lapChunks = Math.ceil((Math.floor(OBSERVATIONS / PAGE) + 1) / PAGE_CAP);
  assert.ok(lapChunks > 1 && lapChunks <= PRODUCTION.chunks, 'the fixture needs more than one chunk and fits one series: ' + lapChunks);
  // An empty item queue does not complete a series whose lap is open; the lap's end does, although rows the resolver cannot attach are left.
  const empty = await series(50, {source: await variant('empty', false)});
  assert.equal(empty.chunks[0].status.remaining, 0, show(empty));
  assert.deepEqual([empty.chunks[0].record.stage, empty.chunks[0].record.reason, empty.chunks[0].record.remainingChunks], ['paused', null, PRODUCTION.chunks - 1], 'an open lap keeps the series, inside its chunk budget: ' + show(empty));
  assert.deepEqual([empty.chunks.length, empty.chunks.at(-1).record.stage, empty.unbound], [lapChunks, 'complete', UNRESOLVABLE], 'the end of the lap completes it: ' + show(empty));
  // A candidate an earlier chunk deferred to a later retry time does not pace the lap; when the lap has ended the series takes that wake.
  const waiting = await series(50, {source: await variant('waiting', true)});
  assert.deepEqual([waiting.chunks[0].status.remaining, waiting.chunks[0].status.waitingRetry, waiting.chunks[0].status.retryAt], [0, 1, null], show(waiting));
  assert.deepEqual([waiting.chunks[0].record.stage, waiting.chunks[0].record.reason], ['paused', null], 'the lap goes on at once: ' + show(waiting));
  assert.deepEqual([waiting.chunks.length, waiting.chunks.at(-1).record.reason, waiting.assigned], [lapChunks, 'backoff', slots], 'then the series waits for the item: ' + show(waiting));
}
console.log('discovery-lap-progress ok');
