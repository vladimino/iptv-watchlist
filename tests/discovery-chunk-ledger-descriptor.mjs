import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-746: under D1 authority the paged Discovery chunk asks the ledger reader for its DESCRIPTOR (size and archive), not for its rows. Before this change a ledger of READ_CAP rows or fewer
// (13.9k in production) was read whole at the start of every chunk, 13.9k observations, their 25.9k show rows and a Map, and the chunk dropped it at once (`items:null`), leaving about 28 MB of
// live heap beside the chunk's own state (the first chunk of a generation peaked at 75 MB, a steady one at 46 MB; without the read 27-29 MB, docs/evidence/discovery/air-746-ledger-descriptor-2026-12-04.md).
// Local stand-ins only: a sqlite D1 stand-in and an in-memory R2. Nothing here calls Cloudflare, TMDB or production.
//
//  1. `routeRead(..., {descriptor: true})` answers the paged descriptor, the very shape the reader gives above READ_CAP, and reads no observation and no show row.
//  2. Without the option the reader still answers the whole ledger (the status reader and every other caller are unchanged), and the descriptor's size is that ledger's size.
//  3. A real chunk issues no whole-ledger read, and persists the same decisions, admissions and show assignments as the chunk that read the ledger whole (the option forced off).
import assert from 'node:assert/strict';
import {flowWorld, sql} from './prediction-d1-flow-lib.mjs';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';

const RUN = 'p1', MIN = 60000, START = Date.now(), CATALOG = 30, OBSERVATIONS = 45;
const WHOLE_LEDGER_ROWS = /FROM discovery_observation WHERE source_key='active' AND residence='active' ORDER BY observation_key/;
const WHOLE_LEDGER_SHOWS = /FROM discovery_observation_show WHERE source_key='active' ORDER BY observation_key, ordinal/;

async function build() {
  const world = await flowWorld({films: CATALOG, policy: true});
  const {file, env, ctx} = world;
  sql(file, 'DROP TABLE IF EXISTS discovery_epg_priority');
  sql(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z')`);
  sql(file, 'INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ' + Array.from({length: CATALOG}, (_, i) => `('${RUN}','programme',${i},'tmdb_${i + 1}')`).join(','));
  const programme = {runId: RUN, films: Array.from({length: CATALOG}, (_, i) => ({id: 'tmdb_' + (i + 1), tmdbId: String(i + 1), title: 'tmdb_' + (i + 1), shows: []}))};
  sql(file, `INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify(programme).replace(/'/g, "''")}')`);
  sql(file, `UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
  await env.BUCKET.put('epg/published-generation.json', JSON.stringify({phase: 'published', programmeRunId: RUN}));
  env.TMDB_API_READ_ACCESS_TOKEN = 'test'; env.TMDB_REQUEST_INTERVAL_MS = 0;
  // TMDB finds nothing (an empty search): the chunk's cheap pass and its ledger reads are what is measured.
  ctx.fetch = async url => new Response(JSON.stringify(new URL(String(url)).pathname.includes('/search/movie') ? {page: 1, results: [], total_pages: 1} : {}), {status: new URL(String(url)).pathname.includes('/search/movie') ? 200 : 404});
  const setup = {DB: d1Standin(file), BUCKET: env.BUCKET, discoveryLease: null};
  const taken = await Authority.acquireLease(setup, {programmeRunId: null});
  assert.ok(taken.lease, JSON.stringify(taken));
  setup.discoveryLease = taken.lease;
  const item = index => {
    const start = START + (index + 1) * MIN * 20, title = 'Решённый ' + (index + 1), year = 1990 + index % 20;
    return {key: title.toLowerCase() + '|' + year, title, normalizedTitle: title.toLowerCase(), year, durations: [100], duration: 100,
      shows: [{channelId: 'c' + (index % 5), channel: 'Канал', start, end: start + 100 * MIN}, {channelId: 'd' + (index % 5), channel: 'Канал', start: start + 5000 * MIN, end: start + 5000 * MIN + 100 * MIN}],
      seenInLatestSnapshot: true, lastAiring: start, description: 'Описание ' + index, rawTitles: [title], firstAiring: START - 3600000, airings: 1, lastSeenProgrammeRunId: RUN};
  };
  await Authority.ingestLedger(setup, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () {for (let index = 0; index < OBSERVATIONS; index++) yield item(index);})()});
  await Authority.releaseLease(setup, taken.lease);
  return {world, file, env, ctx, hooks: world.hooks};
}

// 1 and 2. The reader.
{
  const w = await build();
  const seen = [];
  w.hooks.query = statement => {seen.push(String(statement));};
  const descriptor = (await Authority.routeRead(w.env, 'epg/discovery-latest.json', {descriptor: true, item: () => null})).value;
  assert.equal(descriptor.paged, true);
  assert.equal(descriptor.items, null);
  assert.equal(descriptor.itemCount, OBSERVATIONS);
  assert.equal(descriptor.archive?.source, 'd1', 'the archive descriptor is still carried');
  assert.equal(descriptor.programmeRunId, RUN);
  assert.equal(seen.some(s => /discovery_observation_show/.test(s) && !/AS s0\b/.test(s)), false, 'no show row is read: ' + seen.join(' | '));
  assert.equal(seen.some(s => WHOLE_LEDGER_ROWS.test(s)), false, 'no observation row is read');

  seen.length = 0;
  const whole = (await Authority.routeRead(w.env, 'epg/discovery-latest.json')).value;
  assert.equal(whole.items.length, OBSERVATIONS, 'without the option the whole ledger is read as before');
  assert.equal(whole.items.every(entry => entry.shows.length === 2), true, 'with its shows');
  assert.equal(descriptor.itemCount, whole.items.length, 'the descriptor is the size of that ledger');
  assert.equal(seen.some(s => WHOLE_LEDGER_ROWS.test(s)) && seen.some(s => WHOLE_LEDGER_SHOWS.test(s)), true);
  const shared = value => ({programmeRunId: value.programmeRunId, ledgerMode: value.ledgerMode, archive: value.archive});
  assert.deepEqual(shared(descriptor), shared(whole), 'same programme run, ledger mode and archive');
}

// 3. A real chunk.
async function run(descriptor) {
  const w = await build();
  const route = Authority.routeRead;
  const wholeReads = [];
  w.ctx.DiscoveryAuthority = {...Authority, routeRead: (target, key, options) => route(target, key, descriptor || !options ? options : {...options, descriptor: false})};
  w.hooks.query = statement => {const s = String(statement); if (WHOLE_LEDGER_ROWS.test(s) || WHOLE_LEDGER_SHOWS.test(s)) wholeReads.push(s.slice(0, 80));};
  const outcomes = [];
  for (let i = 0; i < 3; i++) {
    const out = await w.ctx.advanceDiscovery(w.env, {caller: 'internal', chunkBudgetMs: 300000});
    outcomes.push({stage: out?.stage, checked: out?.checked, touched: out?.touched, remaining: out?.remaining, error: out?.error || null});
    if (out?.stage === 'busy' || out?.stage === 'error') break;
  }
  // `flowWorld` stamps the stored Films with the clock of its own build (the `start` of their `shows`); it is a property of the fixture, not of the chunk.
  const strip = text => text.replace(/"(at|[A-Za-z]*At|hopId|generation|start)":("[^"]*"|\d+|null)/g, '');
  return {
    outcomes, wholeReads,
    decisions: sql(w.file, 'SELECT observation_key AS k, status, evidence_key, tmdb_id, film_id FROM discovery_decision ORDER BY observation_key'),
    admissions: sql(w.file, 'SELECT film_id, state, tmdb_id, canonical_identity, payload_json FROM discovery_admission ORDER BY film_id, state').map(r => ({...r, payload_json: strip(String(r.payload_json))})),
    shows: sql(w.file, 'SELECT film_id, channel_id, start_ms, basis FROM published_epg_show ORDER BY film_id, channel_id, start_ms'),
  };
}
const withDescriptor = await run(true), withWholeRead = await run(false);
assert.deepEqual(withDescriptor.outcomes.map(o => o.error), withDescriptor.outcomes.map(() => null), 'no chunk failed: ' + JSON.stringify(withDescriptor.outcomes));
assert.ok(withDescriptor.outcomes.some(o => o.stage === 'partial' || o.stage === 'complete'), 'the chunk ran: ' + JSON.stringify(withDescriptor.outcomes));
assert.deepEqual(withDescriptor.wholeReads, [], 'the chunk read no whole ledger: ' + withDescriptor.wholeReads.join(' | '));
assert.ok(withWholeRead.wholeReads.length > 0, 'the comparison run (option forced off) does read it, so the check above can fail');
assert.deepEqual(withDescriptor.outcomes, withWholeRead.outcomes, 'the same chunk outcomes');
assert.deepEqual(withDescriptor.decisions, withWholeRead.decisions, 'the same decisions');
assert.deepEqual(withDescriptor.admissions, withWholeRead.admissions, 'the same admissions');
assert.deepEqual(withDescriptor.shows, withWholeRead.shows, 'the same show assignments');
// 4. A failing projected catalog statement ends the chunk without a whole-catalog retry and without candidate effects (review of 4 December).
{
  const w = await build();
  const snapshot = () => JSON.stringify({
    decisions: sql(w.file, 'SELECT * FROM discovery_decision ORDER BY observation_key'),
    admissions: sql(w.file, 'SELECT film_id, state, payload_json FROM discovery_admission ORDER BY film_id, state'),
    shows: sql(w.file, 'SELECT film_id, channel_id, start_ms FROM published_epg_show ORDER BY film_id, channel_id, start_ms'),
  });
  const before = snapshot(), wholePayload = [];
  w.hooks.query = statement => {
    const text = String(statement);
    if (/SELECT film_id, payload_json, canonical_identity, tmdb_id, media_kind FROM discovery_admission WHERE state='current'/.test(text)) wholePayload.push(text.slice(0, 80));
    if (/json_extract\(payload_json/.test(text)) throw new Error('D1_ERROR: Network connection lost');
  };
  let outcome = null, thrown = null;
  try {outcome = await w.ctx.advanceDiscovery(w.env, {caller: 'internal', chunkBudgetMs: 300000});} catch (error) {thrown = error;}
  // The chunk ends as a bounded, retried failure (a pause with a backoff), having checked and touched nothing.
  assert.ok(thrown || outcome?.error || (outcome?.checked === 0 && outcome?.discovery?.reason === 'backoff' && !outcome?.touched), 'the chunk checked and touched nothing: ' + JSON.stringify(outcome).slice(0, 300));
  assert.deepEqual(wholePayload, [], 'no whole-payload catalog statement after the projected one failed');
  assert.equal(snapshot(), before, 'no decision, admission or show assignment was written');
}
console.log('discovery-chunk-ledger-descriptor: ok');
