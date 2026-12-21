#!/usr/bin/env node
// AIR-746: the memory of the paged Discovery resolver chunk at production scale, offline, several chunks in ONE vm context (the way a Workflow instance runs its steps in one isolate).
// It builds a synthetic D1 generation (sqlite stand-in, in-memory R2, a TMDB stub), loads the Worker's own sources (src/*.js, not a bundle) and runs `advanceDiscovery` chunk after chunk.
// Nothing here reads or writes R2, D1, TMDB or any network. Run from the repository root:
//   node --expose-gc scripts/discovery-chunk-d1-profile.mjs [options]
//
// The defaults are the production shape of 2 December 2026, taken from three read-only aggregate SELECTs (counts and byte sizes only, no content):
//   catalog `discovery_admission` state `current`: 13,488 Films, 32.28 MB of payload (2,392 bytes on average, 6,853 at most; 24.2M characters, so most strings are two-byte in V8)
//   ledger `discovery_observation` residence `active`: 13,916 rows, 17.06 MB (1,226 bytes on average, 3,062 at most; 12.2M characters); 25,883 show rows (1.86 per observation)
//   about 1,470 of the active observations have no decision (what the Workflow reports as `remaining`)
// `--stats` builds a small generation and prints the average payload bytes and characters of the catalog and the ledger, to calibrate `--ov`, `--ascii`, `--desc`, `--rawascii`.
//
// Options (numbers unless noted):
//   --catalog 13488 --active 13916 --decided 12450 --programme 3000     the shape of the generation
//   --ov 665 --ascii 785 --desc 375 --rawascii 200                      payload size knobs (Cyrillic and ASCII characters per catalog Film and per ledger row)
//   --chunks 6 --budget 300000                                          chunks to run, and the chunk wall budget the Workflow passes (ms)
//   --tmdb-match                                                        the TMDB stub finds and verifies `Фильм N` as TMDB N (otherwise it finds nothing)
//   --full-objects                                                      the catalog is read in full, as before the projection (the comparison run)
//   --timeline                                                          live heap (forced GC) before every D1 statement; prints the plateaus and the maximum per chunk
//   --ondemand                                                          answer the catalog read like D1 (one string per row, created per call) instead of the sqlite CLI text pipeline
//   --flush                                                             drop the stand-in's retained last answer before every statement (no GC)
//   --sig FILE                                                          write the normalized persisted state (decisions, admissions, show assignments) and print its hash
//   --save FILE / --load FILE / --save-after FILE                       keep the built fixture (a sqlite file), reuse it, or keep the state after the chunks
//
// Reading the figures: Node's heap is not workerd's isolate. `--timeline` and `--sig` compare code versions on the same data; the hard limit is what `--max-old-space-size` finds
// (the smallest value a run completes in, with `--ondemand --flush`); scripts/discovery-chunk-workerd.mjs reads the heap of the real workerd.
// The stand-in answers a large SELECT through a text pipeline and keeps the last answer until the next statement: that is a property of the stand-in, which `--ondemand --flush` remove.
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {flowWorld, sql} from '../tests/prediction-d1-flow-lib.mjs';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from '../tests/d1-standin.mjs';

const flag = name => process.argv.includes('--' + name);
const text = name => {const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : null;};
const num = (name, fallback) => {const value = text(name); return value === null ? fallback : Number(value);};
const CATALOG = num('catalog', 13488), ACTIVE = num('active', 13916), DECIDED = Math.min(num('decided', 12450), CATALOG, ACTIVE), PROGRAMME = num('programme', 3000);
const OV = num('ov', 665), ASCII = num('ascii', 785), DESC = num('desc', 375), RAWASCII = num('rawascii', 200), CHUNKS = num('chunks', 6), BUDGET = num('budget', 300000);
const STATS = flag('stats'), TMDB_MATCH = flag('tmdb-match'), FULL = flag('full-objects'), TIMELINE = flag('timeline'), ONDEMAND = flag('ondemand'), FLUSH = flag('flush');
const SIG = text('sig'), SAVE = text('save'), LOAD = text('load'), SAVE_AFTER = text('save-after');
if (typeof global.gc !== 'function') {console.error('Run with node --expose-gc'); process.exit(2);}

const MB = bytes => +(bytes / 1048576).toFixed(1);
const heap = () => {global.gc(); global.gc(); return process.memoryUsage().heapUsed;};
const RUN = 'p1', MIN = 60000, H = 3600000, START = Date.now();
const words = ['агент', 'семья', 'город', 'тайна', 'дорога', 'ночь', 'война', 'любовь', 'побег', 'память', 'море', 'поезд'];
const textOf = (seed, length) => {let out = ''; for (let i = 0; out.length < length; i++) out += words[(seed * 7 + i * 3) % words.length] + ' '; return out.trim();};
const ascii = (seed, length) => ('k' + seed + 'abcdefghijklmnopqrstuvwxyz0123456789').repeat(Math.ceil(length / 40)).slice(0, length);

const world = await flowWorld({
  films: STATS ? Math.min(CATALOG, 500) : LOAD ? 1 : CATALOG, policy: true,
  extra: n => ({overview: textOf(n, OV), cast: Array.from({length: 4}, (_, i) => ({name: 'Актёр ' + ((n + i) % 900)})), posterPath: '/p' + n + '.jpg', genres: [{id: 18, name: 'Drama'}], notes: ascii(n, ASCII)}),
});
const {file, env, ctx, hooks} = world;
// The EPG-priority pause table is optional and inert when absent; it is not what this profile measures.
sql(file, 'DROP TABLE IF EXISTS discovery_epg_priority');
sql(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z')`);
const programme = Array.from({length: PROGRAMME}, (_, i) => ({id: 'tmdb_' + (i + 1), tmdbId: String(i + 1), title: 'Фильм ' + (i + 1), shows: [{channelId: 'c' + (i % 50), channel: 'Канал', start: START + i * MIN, end: START + i * MIN + 100 * MIN}]}));
for (let at = 0; at < PROGRAMME; at += 500) sql(file, 'INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ' + programme.slice(at, at + 500).map((film, k) => `('${RUN}','programme',${at + k},'${film.id}')`).join(','));
sql(file, `INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId: RUN, films: programme}).replace(/'/g, "''")}')`);
sql(file, `UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
await env.BUCKET.put('epg/published-generation.json', JSON.stringify({phase: 'published', programmeRunId: RUN}));
env.TMDB_API_READ_ACCESS_TOKEN = 'profile'; env.TMDB_REQUEST_INTERVAL_MS = 0;

let tmdbCalls = 0;
const respond = (value, status = 200) => new Response(JSON.stringify(value), {status});
const movieOf = id => ({id, title: 'Фильм ' + id, original_title: 'Фильм ' + id, release_date: (1950 + id % 70) + '-01-01', runtime: 100, genres: [{id: 18, name: 'Drama'}], overview: 'Описание ' + id, credits: {cast: [], crew: []}, translations: {translations: []}, alternative_titles: {titles: []}, poster_path: '/p' + id + '.jpg'});
ctx.fetch = async url => {
  tmdbCalls++; const u = new URL(String(url));
  if (TMDB_MATCH && u.pathname.includes('/search/movie')) {const m = /Фильм (\d+)/.exec(u.searchParams.get('query') || ''); return respond({page: 1, results: m ? [{id: Number(m[1]), title: 'Фильм ' + m[1], original_title: 'Фильм ' + m[1], release_date: (1950 + Number(m[1]) % 70) + '-01-01'}] : [], total_pages: 1});}
  if (TMDB_MATCH) {const m = /\/movie\/(\d+)/.exec(u.pathname); if (m) return respond(movieOf(Number(m[1])));}
  return respond(u.pathname.includes('/search/') ? {page: 1, results: [], total_pages: 1} : {}, u.pathname.includes('/search/') ? 200 : 404);
};
if (FULL) vm.runInContext('catalogIndexProjection=function(film){return film;}', ctx);   // the catalog is read in full, as before the projection

if (LOAD) fs.copyFileSync(LOAD, file);
else {
  // The ledger: ACTIVE observations; the first DECIDED carry a verified decision on catalog Film n, the rest are undecided candidates.
  const setup = {DB: d1Standin(file), BUCKET: env.BUCKET, discoveryLease: null};
  const taken = await Authority.acquireLease(setup, {programmeRunId: null});
  if (!taken.lease) throw new Error('lease: ' + JSON.stringify(taken));
  setup.discoveryLease = taken.lease;
  const item = i => ({key: 'фильм ' + i + '|' + (1950 + i % 70), title: 'Фильм ' + i, normalizedTitle: 'фильм ' + i, year: 1950 + i % 70, durations: [100], duration: 100,
    shows: Array.from({length: i % 7 === 0 ? 1 : 2}, (_, k) => ({channelId: 'c' + ((i + k) % 50), channel: 'Канал', start: START + ((i + 977 * k) % 4000) * MIN, end: START + ((i + 977 * k) % 4000) * MIN + 100 * MIN})),
    seenInLatestSnapshot: true, lastAiring: START + (i % 4000) * MIN, description: textOf(i, DESC), rawTitles: ['Фильм ' + i, 'х/ф Фильм ' + i, ...(RAWASCII ? [ascii(i, RAWASCII)] : [])], firstAiring: START - 24 * H, airings: 1, lastSeenProgrammeRunId: RUN});
  const rows = STATS ? Math.min(ACTIVE, 700) : ACTIVE;
  await Authority.ingestLedger(setup, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () {for (let i = 1; i <= rows; i++) yield item(i);})()});
  if (STATS) {
    const stats = (table, where) => sql(file, `SELECT COUNT(*) AS rows_n, CAST(AVG(LENGTH(CAST(payload_json AS BLOB))) AS INTEGER) AS bytes_avg, CAST(AVG(LENGTH(payload_json)) AS INTEGER) AS chars_avg FROM ${table} WHERE ${where}`)[0];
    console.log(JSON.stringify({catalog: stats('discovery_admission', "state='current'"), ledger: stats('discovery_observation', "residence='active'"), showRowsPerObservation: +(sql(file, 'SELECT COUNT(*) AS n FROM discovery_observation_show')[0].n / rows).toFixed(2)}));
    process.exit(0);
  }
  for (let at = 1; at <= DECIDED; at += 60) {   // 64 decisions per delta is the cap of the writer
    const keys = Array.from({length: Math.min(60, DECIDED - at + 1)}, (_, k) => at + k);
    const evidence = Object.fromEntries(sql(file, 'SELECT observation_key AS k, evidence_key AS e FROM discovery_observation WHERE observation_key IN (' + keys.map(n => "'" + item(n).key.replace(/'/g, "''") + "'").join(',') + ')').map(row => [row.k, row.e]));
    const delta = Object.fromEntries(keys.map(n => [item(n).key, {previous: null, next: {status: 'verified', filmId: 'tmdb_' + n, tmdbId: String(n), identitySource: 'tmdb_detail', anchor: [100], evidenceKey: evidence[item(n).key]}}]));
    const wrote = await Authority.writeDecisionDelta(setup, delta, {lease: taken.lease});
    if (wrote.written.length !== keys.length) throw new Error('decisions: ' + JSON.stringify(wrote).slice(0, 300));
  }
  await Authority.releaseLease(setup, taken.lease);
}
if (SAVE) {fs.copyFileSync(file, SAVE); console.error('fixture saved to', SAVE); process.exit(0);}

// --ondemand: the catalog read answers like D1: rows whose payload_json is a string created per call, from off-heap Buffers kept here.
if (ONDEMAND) {
  const stored = [];
  for (let at = 0; ; at += 200) {
    const rows = sql(file, `SELECT film_id, payload_json, canonical_identity, tmdb_id, media_kind FROM discovery_admission WHERE state='current' ORDER BY film_id LIMIT 200 OFFSET ${at}`);
    if (!rows.length) break;
    for (const row of rows) stored.push({film_id: row.film_id, canonical_identity: row.canonical_identity, tmdb_id: row.tmdb_id, media_kind: row.media_kind, buf: Buffer.from(row.payload_json, 'utf8')});
  }
  await env.DB.prepare('SELECT 1 AS x').first();
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = statement => {
    // Only the whole-payload read is served from the Buffers; a projected read (`json_extract` columns, AIR-746) is a different statement and goes to the stand-in's SQLite, as it goes to D1.
    if (!/^SELECT film_id, payload_json, canonical_identity, tmdb_id, media_kind FROM discovery_admission WHERE state='current' ORDER BY film_id/.test(statement)) return prepare(statement);
    const answer = {bind: () => answer, all: async () => ({results: stored.map(row => ({film_id: row.film_id, payload_json: row.buf.toString('utf8'), canonical_identity: row.canonical_identity, tmdb_id: row.tmdb_id, media_kind: row.media_kind}))})};
    return answer;
  };
}
const timeline = []; let sampling = false;
const flush = () => env.DB.prepare('SELECT 1 AS x').first();
if (FLUSH) hooks.query = async () => {if (sampling) return; sampling = true; await flush(); sampling = false;};
if (TIMELINE) hooks.query = async statement => {if (sampling) return; sampling = true; await flush(); timeline.push({live: heap(), next: String(statement).replace(/\s+/g, ' ').slice(0, 95)}); sampling = false;};
console.log(JSON.stringify({catalog: CATALOG, active: ACTIVE, decided: DECIDED, programme: PROGRAMME, mode: FULL ? 'full catalog objects' : 'catalog projection', baselineHeapMB: MB(heap())}));

for (let i = 1; i <= CHUNKS; i++) {
  const start = heap(), calls0 = tmdbCalls, statements0 = world.stats.queries + world.stats.batches, t = Date.now();
  let out = null, error = null;
  try {out = await ctx.advanceDiscovery(env, {caller: 'internal', chunkBudgetMs: BUDGET});} catch (e) {error = String(e?.code || e?.message).slice(0, 100);}
  const wall = Date.now() - t, retained = heap();
  console.log(JSON.stringify({chunk: i, wallMs: wall, startMB: MB(start), retainedMB: MB(retained), growthMB: MB(retained - start), stage: out?.stage, checked: out?.checked, touched: out?.touched, added: out?.added,
    remaining: out?.remaining, error, tmdbCalls: tmdbCalls - calls0, d1Statements: world.stats.queries + world.stats.batches - statements0}));
  if (TIMELINE) {
    let last = -1e9; const plateaus = [];
    for (const row of timeline) if (Math.abs(row.live - last) > 4 * 1048576) {plateaus.push({liveMB: MB(row.live), before: row.next}); last = row.live;}
    console.log(JSON.stringify({chunk: i, statements: timeline.length, maxLiveMB: MB(Math.max(...timeline.map(row => row.live))), plateaus}));
    timeline.length = 0;
  }
  if (out?.stage === 'busy' || out?.stage === 'error') break;
}
if (SIG) {
  const strip = value => Array.isArray(value) ? value.map(strip) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !/(^at$|At$|^hopId$|^generation$)/.test(key)).map(([key, item]) => [key, strip(item)])) : value;
  const parse = payload => {try {return strip(JSON.parse(payload));} catch {return payload;}};
  const decisions = sql(file, 'SELECT observation_key AS k, status, attempts, evidence_key, terminal_reason, tmdb_id, film_id, payload_json FROM discovery_decision ORDER BY observation_key').map(row => ({...row, payload_json: parse(row.payload_json)}));
  const admissions = sql(file, 'SELECT film_id, state, tmdb_id, canonical_identity, payload_json FROM discovery_admission ORDER BY film_id, state').map(row => ({...row, payload_json: parse(row.payload_json)}));
  const shows = sql(file, 'SELECT film_id, channel_id, start_ms, basis FROM published_epg_show ORDER BY film_id, channel_id, start_ms');
  const state = {decisions, admissions, shows, counts: {decisions: decisions.length, admissions: admissions.length, shows: shows.length}};
  fs.writeFileSync(SIG, JSON.stringify(state));
  console.log(JSON.stringify({signature: createHash('sha256').update(JSON.stringify(state)).digest('hex').slice(0, 16), counts: state.counts, tmdbCalls}));
}
if (SAVE_AFTER) fs.copyFileSync(file, SAVE_AFTER);
process.exit(0);
