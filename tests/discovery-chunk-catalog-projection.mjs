// AIR-746: the paged Discovery chunk reads a PROJECTION of the catalog (the fields its alias index, scorer and legacy alias scan read) instead of every Film in full, and reads the stored
// record of a Film only when it touches, gates or rewrites that Film. Local stand-ins only: a sqlite D1 stand-in, an in-memory R2 and a TMDB stub. Nothing here calls Cloudflare, TMDB or production.
//
//  1. The projection keeps exactly the fields the index needs, carries a mark that is neither enumerated nor serialized, and leaves a catalog that is not a projection (the R2 path) untouched.
//  2. A projected Film never reaches the admission gate or a record that is written back: the gate, `touchCanonicalFilm` and `catalogFilmFromDetail` refuse it.
//  3. `hydrateCatalogFilms` reads only the Films it is asked for, in one statement, and a Film the index knows but the read does not return stops the chunk on the typed `discovery_fence`.
//  4. The same chunks over the same data persist the same decisions, admissions (whole payloads) and show assignments with the projection as with full catalog objects (the behaviour before this
//     change), through the three paths a candidate takes: an index title match, a search hit on a Film already in the catalog, and a new Film. The projection is what the chunk actually read.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {flowWorld, sql} from './prediction-d1-flow-lib.mjs';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';

const RUN = 'p1', MIN = 60000, START = Date.now();
const words = ['агент', 'семья', 'город', 'тайна', 'дорога', 'ночь', 'война', 'любовь'];
const text = (seed, length) => {let out = ''; for (let i = 0; out.length < length; i++) out += words[(seed * 7 + i * 3) % words.length] + ' '; return out.trim();};
const year = n => 1960 + n % 40;

// 1. The projection.
{
  const world = await flowWorld({films: 1, policy: true});
  const {ctx} = world;
  const full = {id: 'tmdb_7', tmdbId: '7', canonicalIdentity: 'tmdb:7', title: 'T', original: 'O', aliases: ['A'], year: 2001, runtime: 99, movieTitles: ['M'], overview: 'x'.repeat(500), genres: ['Drama'], actors: [{id: 'a'}], shows: [{start: 1}], poster: '/p.jpg'};
  const projected = vm.runInContext('catalogIndexProjection', ctx)(full);
  assert.deepEqual(Object.keys(projected).sort(), ['aliases', 'canonicalIdentity', 'id', 'movieTitles', 'original', 'runtime', 'title', 'tmdbId', 'year'], 'only the index fields');
  assert.equal(JSON.stringify(projected).includes('overview'), false);
  assert.equal(JSON.stringify(projected), JSON.stringify(Object.fromEntries(Object.entries(projected))), 'the mark is not serialized');
  assert.equal(Object.keys(projected).length, 9, 'the mark is not enumerated');
  assert.equal(vm.runInContext('isCatalogIndexProjection', ctx)(projected), true);
  assert.equal(vm.runInContext('isCatalogIndexProjection', ctx)({...projected}), false, 'a copy is not a projection (a spread drops the mark): a record built from it is not passed off as stored');
  assert.equal(vm.runInContext('isCatalogIndexProjection', ctx)(full), false);
  assert.equal(vm.runInContext('catalogIndexProjection', ctx)(null), null);
  // A catalog that is not a projection (the R2 document path) is used as it is: nothing to read.
  const plain = {tmdb_7: full};
  let statements = 0; world.hooks.query = () => {statements++;};
  assert.equal(await ctx.hydrateCatalogFilms(world.env, plain, ['tmdb_7', 'tmdb_missing']), 0);
  assert.equal(statements, 0, 'no read for a catalog that is not a projection');
  assert.equal(plain.tmdb_7, full);
}

// 2 and 3. A projected Film is never gated or written back; hydration reads only what it is asked for.
{
  const world = await flowWorld({films: 40, policy: true, extra: n => ({overview: text(n, 300), genres: ['Drama'], actors: [{id: 'a' + n}]})});
  const {ctx, env} = world;
  sql(world.file, 'DROP TABLE IF EXISTS discovery_epg_priority');
  const project = vm.runInContext('catalogIndexProjection', ctx);
  const loaded = (await Authority.routeRead(env, 'epg/discovered-films.json', {project})).value;
  assert.equal(Object.keys(loaded).length, 40);
  assert.equal(loaded.tmdb_3.overview, undefined, 'the catalog read kept no payload');
  assert.throws(() => ctx.touchCanonicalFilm(loaded.tmdb_3, {title: 'x'}, RUN, true, false), /discovery_catalog_film_not_hydrated/, 'a projected Film is not touched');
  assert.throws(() => ctx.catalogFilmFromDetail({id: 3, title: 'x', release_date: '2001-01-01'}, {title: 'x'}, loaded.tmdb_3, RUN, 'tmdb_3'), /discovery_catalog_film_not_hydrated/, 'a record is not built from a projection');
  const gateInput = [env, {programmeRunId: RUN}, {key: 'k', durations: [100], duration: 100}, {acceptedTmdbId: '3', status: 'accepted', considered: []}, {}, loaded, Date.now()];
  assert.throws(() => ctx.gateScoredCandidate(...gateInput), /discovery_catalog_film_not_hydrated/, 'the gate is not run on a projection');
  // Hydration: one statement, only the named Films, in full.
  const seen = []; world.hooks.query = text => {seen.push(String(text));};
  assert.equal(await ctx.hydrateCatalogFilms(env, loaded, ['tmdb_3', 'tmdb_5', 'tmdb_3', 'not_in_the_catalog']), 2);
  assert.equal(seen.length, 1, 'one statement for the whole set: ' + seen.join(' | '));
  assert.match(seen[0], /FROM discovery_admission WHERE state='current' AND film_id IN/);
  assert.equal(loaded.tmdb_3.overview.length > 100, true, 'the stored record, whole');
  assert.equal(loaded.tmdb_5.genres[0], 'Drama');
  assert.equal(loaded.tmdb_4.overview, undefined, 'a Film that was not asked for stays a projection');
  assert.equal(await ctx.hydrateCatalogFilms(env, loaded, ['tmdb_3']), 0, 'a Film already read is not read again');
  assert.doesNotThrow(() => ctx.touchCanonicalFilm(loaded.tmdb_3, {title: 'x', shows: []}, RUN, true, false), 'a hydrated Film is touched');
  // A Film the index knows and the read does not return: the typed fence, never a partial record.
  sql(world.file, "UPDATE discovery_admission SET state='superseded' WHERE film_id='tmdb_9'");
  await assert.rejects(() => ctx.hydrateCatalogFilms(env, loaded, ['tmdb_9']), error => error.code === 'discovery_fence');
  assert.equal(loaded.tmdb_9.overview, undefined, 'and the entry was not replaced');
  // The by-id reader keeps the identity check of the whole-catalog read.
  sql(world.file, "UPDATE discovery_admission SET canonical_identity='tmdb:999' WHERE film_id='tmdb_11'");
  await assert.rejects(() => Authority.readAdmissionRecords(env, ['tmdb_11']), error => error.code === 'discovery_unavailable');
}

// 4. The same chunks, the same persisted state, with the projection and with full catalog objects.
const CATALOG = 120, DECIDED = 40;
const bodyOf = n => ({overview: text(n, 400), genres: ['Drama'], actors: Array.from({length: 3}, (_, i) => ({id: 'tmdb_actor/' + (n + i), name: 'Актёр ' + (n + i)})), directors: [], poster: '/p' + n + '.jpg', shows: [{start: START}], ...(n >= 101 && n <= 106 ? {title: 'Фильм ' + n, original: 'Фильм ' + n} : {})});
// Undecided observations: A (a catalog Film carries the very title: an index match), B (the search finds a Film that is in the catalog under another title), C (a Film the catalog lacks).
const A = [101, 102, 103, 104, 105, 106], B = [161, 162, 163, 164, 165, 166], C = [1001, 1002, 1003, 1004, 1005, 1006];   // B: 'Кино 161' is found by the search as TMDB 61, a Film the catalog holds under another title
// The undecided observations come first, so their airings are the nearest and the chunk selects them.
const observations = [
  ...A.map(n => ({n, title: 'Фильм ' + n})), ...B.map(n => ({n, title: 'Кино ' + n})), ...C.map(n => ({n, title: 'Новинка ' + n})),
  ...Array.from({length: DECIDED}, (_, i) => ({n: i + 1, title: 'Решённый ' + (i + 1), decided: true})),
];
const tmdbTitle = id => id >= 61 && id <= 66 ? 'Кино ' + (id + 100) : id >= 1001 ? 'Новинка ' + id : id >= 101 && id <= 106 ? 'Фильм ' + id : 'tmdb_' + id;
const tmdbYear = id => year(id >= 61 && id <= 66 ? id + 100 : id);

const strip = value => Array.isArray(value) ? value.map(strip) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !/(^at$|At$|^hopId$|^generation$)/.test(key)).map(([key, item]) => [key, strip(item)])) : value;
const parse = textValue => {try {return strip(JSON.parse(textValue));} catch {return textValue;}};

async function run(projection) {
  const world = await flowWorld({films: CATALOG, policy: true, extra: bodyOf});
  const {file, env, ctx, hooks} = world;
  sql(file, 'DROP TABLE IF EXISTS discovery_epg_priority');
  if (!projection) vm.runInContext('catalogIndexProjection=function(film){return film;}', ctx);       // what the chunk did before: every Film in full
  const reads = {catalog: [], records: []};
  ctx.DiscoveryAuthority = {...Authority,
    routeRead: async (target, key, options) => {const routed = await Authority.routeRead(target, key, options); if (key === 'epg/discovered-films.json' && routed.handled) reads.catalog.push({project: typeof options?.project === 'function', sample: Object.values(routed.value)[0]}); return routed;},
    readAdmissionRecords: async (target, ids) => {const found = await Authority.readAdmissionRecords(target, ids); reads.records.push([...new Set(ids)].length); return found;}};
  sql(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z')`);
  const members = Array.from({length: CATALOG}, (_, i) => `('${RUN}','programme',${i},'tmdb_${i + 1}')`).join(',');
  sql(file, 'INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ' + members);
  const programme = {runId: RUN, films: Array.from({length: CATALOG}, (_, i) => ({id: 'tmdb_' + (i + 1), tmdbId: String(i + 1), title: 'tmdb_' + (i + 1), shows: []}))};
  sql(file, `INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify(programme).replace(/'/g, "''")}')`);
  sql(file, `UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
  await env.BUCKET.put('epg/published-generation.json', JSON.stringify({phase: 'published', programmeRunId: RUN}));
  env.TMDB_API_READ_ACCESS_TOKEN = 'test'; env.TMDB_REQUEST_INTERVAL_MS = 0;
  const response = (value, status = 200) => new Response(JSON.stringify(value), {status});
  let tmdbCalls = 0;
  ctx.fetch = async url => {
    tmdbCalls++; const u = new URL(String(url));
    if (u.pathname.includes('/search/movie')) {
      const q = u.searchParams.get('query') || '', m = /^(Кино|Новинка|Фильм) (\d+)$/.exec(q);
      const id = m ? (m[1] === 'Кино' ? Number(m[2]) - 100 : Number(m[2])) : null;
      return response({page: 1, results: id ? [{id, title: q, original_title: q, release_date: tmdbYear(id) + '-01-01'}] : [], total_pages: 1});
    }
    const m = /\/movie\/(\d+)/.exec(u.pathname);
    if (m) {const id = Number(m[1]); return response({id, title: tmdbTitle(id), original_title: tmdbTitle(id), release_date: tmdbYear(id) + '-01-01', runtime: 100, genres: [{id: 18, name: 'Drama'}], overview: 'Описание ' + id, credits: {cast: [], crew: []}, translations: {translations: []}, alternative_titles: {titles: []}});}
    return response({}, 404);
  };
  const setup = {DB: d1Standin(file), BUCKET: env.BUCKET, discoveryLease: null};
  const taken = await Authority.acquireLease(setup, {programmeRunId: null});
  assert.ok(taken.lease, JSON.stringify(taken));
  setup.discoveryLease = taken.lease;
  const item = (o, index) => {
    const start = START + (index + 1) * MIN * 20, y = year(o.n);
    return {key: o.title.toLowerCase() + '|' + y, title: o.title, normalizedTitle: o.title.toLowerCase(), year: y, durations: [100], duration: 100,
      shows: [{channelId: 'c' + (index % 5), channel: 'Канал', start, end: start + 100 * MIN}, ...(index % 3 ? [{channelId: 'd' + (index % 5), channel: 'Канал', start: start + 5000 * MIN, end: start + 5000 * MIN + 100 * MIN}] : [])],
      seenInLatestSnapshot: true, lastAiring: start, description: text(o.n, 120), rawTitles: [o.title, 'х/ф ' + o.title], firstAiring: START - 3600000, airings: 1, lastSeenProgrammeRunId: RUN};
  };
  await Authority.ingestLedger(setup, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () {for (const [index, o] of observations.entries()) yield item(o, index);})()});
  const decided = observations.filter(o => o.decided);
  for (let at = 0; at < decided.length; at += 60) {
    const slice = decided.slice(at, at + 60), keys = slice.map(o => item(o, observations.indexOf(o)).key);
    const evidence = Object.fromEntries(sql(file, "SELECT observation_key AS k, evidence_key AS e FROM discovery_observation WHERE observation_key IN (" + keys.map(k => "'" + k.replace(/'/g, "''") + "'").join(',') + ")").map(r => [r.k, r.e]));
    const delta = Object.fromEntries(slice.map((o, i) => [keys[i], {previous: null, next: {status: 'verified', filmId: 'tmdb_' + o.n, tmdbId: String(o.n), identitySource: 'tmdb_detail', anchor: [100], evidenceKey: evidence[keys[i]]}}]));
    const wrote = await Authority.writeDecisionDelta(setup, delta, {lease: taken.lease});
    assert.equal(wrote.written.length, slice.length);
  }
  await Authority.releaseLease(setup, taken.lease);
  const outcomes = [];
  for (let chunk = 0; chunk < 6; chunk++) {
    const out = await ctx.advanceDiscovery(env, {caller: 'internal', chunkBudgetMs: 300000});
    outcomes.push({stage: out?.stage, checked: out?.checked, added: out?.added, touched: out?.touched, error: out?.error || null});
    if (out?.stage === 'busy' || out?.stage === 'error') break;
  }
  const decisions = sql(file, "SELECT observation_key AS k, status, attempts, evidence_key, terminal_reason, tmdb_id, film_id, payload_json FROM discovery_decision ORDER BY observation_key").map(r => ({...r, payload_json: parse(r.payload_json)}));
  const admissions = sql(file, "SELECT film_id, state, tmdb_id, canonical_identity, payload_json FROM discovery_admission ORDER BY film_id, state").map(r => ({...r, payload_json: parse(r.payload_json)}));
  const shows = sql(file, 'SELECT film_id, channel_id, start_ms, basis FROM published_epg_show ORDER BY film_id, channel_id, start_ms');
  return {outcomes, decisions, admissions, shows, reads, tmdbCalls};
}

const projected = await run(true), whole = await run(false);
const progress = outcomes => outcomes.reduce((sum, o) => sum + (o.checked || 0), 0);
assert.deepEqual(projected.outcomes.map(o => o.error), projected.outcomes.map(() => null), 'no chunk failed: ' + JSON.stringify(projected.outcomes));
assert.ok(progress(projected.outcomes) >= 12, 'the chunks resolved candidates of every path: ' + JSON.stringify(projected.outcomes));
const added = projected.outcomes.reduce((sum, o) => sum + (o.added || 0), 0);
assert.equal(added, C.length, 'the new Films were added, the others were not: ' + JSON.stringify(projected.outcomes));
assert.equal(projected.admissions.filter(row => row.state === 'current').length, CATALOG + added, 'the catalog grew by the added Films');
assert.deepEqual(projected.outcomes, whole.outcomes, 'the same chunk outcomes');
assert.deepEqual(projected.decisions, whole.decisions, 'the same decisions');
assert.deepEqual(projected.admissions, whole.admissions, 'the same admissions, whole payloads');
assert.deepEqual(projected.shows, whole.shows, 'the same show assignments');
assert.equal(projected.tmdbCalls, whole.tmdbCalls, 'the same TMDB calls');
for (const row of projected.admissions.filter(r => r.state === 'current')) {
  assert.ok(typeof row.payload_json.overview === 'string' || typeof row.payload_json.synopsis === 'string', row.film_id + ' keeps its synopsis');
  assert.ok(Array.isArray(row.payload_json.genres) && Array.isArray(row.payload_json.actors), row.film_id + ' keeps its genres and people');
}
// The projection is what the chunk read, and only a few Films were read in full.
assert.ok(projected.reads.catalog.length >= 1 && projected.reads.catalog.every(read => read.project), 'the catalog was read with the projection');
assert.equal(projected.reads.catalog[0].sample.overview, undefined, 'and the rows it returned carry no payload');
assert.ok(whole.reads.catalog[0].sample.overview !== undefined, 'the comparison run holds every Film in full');
const hydrated = projected.reads.records.reduce((sum, count) => sum + count, 0);
assert.ok(hydrated > 0 && hydrated < projected.outcomes.length * (CATALOG / 2), 'a bounded set of Films was read in full: ' + JSON.stringify(projected.reads.records));
assert.ok(projected.reads.records.length >= 2, 'a Film found by the search is read when it is found: ' + JSON.stringify(projected.reads.records));
assert.ok(projected.admissions.some(row => row.film_id === 'tmdb_61' && /Кино 161/.test(JSON.stringify(row.payload_json))), 'the search hit on a catalog Film was rewritten on its stored record');
console.log('discovery chunk catalog projection ok', JSON.stringify({chunks: projected.outcomes.length, added, hydrated, byIdReads: projected.reads.records.length}));
