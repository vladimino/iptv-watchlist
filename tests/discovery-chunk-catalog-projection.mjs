// AIR-746: the paged Discovery chunk reads a PROJECTION of the catalog (the fields its alias index, scorer and legacy alias scan read) instead of every Film in full, and reads the stored
// record of a Film only when it touches, gates or rewrites that Film. Local stand-ins only: a sqlite D1 stand-in, an in-memory R2 and a TMDB stub. Nothing here calls Cloudflare, TMDB or production.
//
//  1. The projection keeps exactly the fields the index needs, carries a mark that is neither enumerated nor serialized, and leaves a catalog that is not a projection (the R2 path) untouched.
//  2. A projected Film never reaches the admission gate or a record that is written back: the gate, `touchCanonicalFilm` and `catalogFilmFromDetail` refuse it.
//  3. The read of a Film in full carries the fence of the writes: one statement, a lost lease is the typed `discovery_lease`, a moved gate (a catalog load, another programme, a held authority) or a Film that
//     is gone is the typed `discovery_fence`.
//  4. The rules that make that read a sufficient fence: every writer of `discovery_admission` needs the lease that is current, so a holder that is not the lease row's is refused and writes nothing.
//  5. The same chunks over the same data persist the same decisions, admissions (whole payloads) and show assignments with the projection as with full catalog objects (the behaviour before this change),
//     through the three paths a candidate takes; the title-match Films are read in the first by-id read, and the projection is what the chunk actually read.
//  6. A real chunk interrupted between the projection, the read in full and the write: a Film gone, a lease lost, a catalog load, a held authority. The outcome is typed and nothing the chunk derived is written.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {flowWorld, sql} from './prediction-d1-flow-lib.mjs';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';

const RUN = 'p1', MIN = 60000, START = Date.now();
const words = ['агент', 'семья', 'город', 'тайна', 'дорога', 'ночь', 'война', 'любовь'];
const text = (seed, length) => {let out = ''; for (let i = 0; out.length < length; i++) out += words[(seed * 7 + i * 3) % words.length] + ' '; return out.trim();};
const year = n => 1960 + n % 40;
const code = error => error?.code ?? null;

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
  assert.equal(await ctx.hydrateCatalogFilms(world.env, plain, ['tmdb_7', 'tmdb_missing'], {id: 'unused'}), 0);
  assert.equal(statements, 0, 'no read for a catalog that is not a projection');
  assert.equal(plain.tmdb_7, full);
}

// 2 and 3. A projected Film is never gated or written back; the read in full carries the fence of the writes.
{
  const world = await flowWorld({films: 40, policy: true, extra: n => ({overview: text(n, 300), genres: ['Drama'], actors: [{id: 'a' + n}]})});
  const {ctx, env, file} = world;
  sql(file, 'DROP TABLE IF EXISTS discovery_epg_priority');
  const taken = await Authority.acquireLease({DB: d1Standin(file), BUCKET: env.BUCKET, discoveryLease: null}, {programmeRunId: null});
  assert.ok(taken.lease, JSON.stringify(taken));
  const lease = taken.lease;
  const project = vm.runInContext('catalogIndexProjection', ctx);
  const load = async () => (await Authority.routeRead(env, 'epg/discovered-films.json', {project})).value;
  const loaded = await load();
  assert.equal(Object.keys(loaded).length, 40);
  assert.equal(loaded.tmdb_3.overview, undefined, 'the catalog read kept no payload');
  assert.throws(() => ctx.touchCanonicalFilm(loaded.tmdb_3, {title: 'x'}, RUN, true, false), /discovery_catalog_film_not_hydrated/, 'a projected Film is not touched');
  assert.throws(() => ctx.catalogFilmFromDetail({id: 3, title: 'x', release_date: '2001-01-01'}, {title: 'x'}, loaded.tmdb_3, RUN, 'tmdb_3'), /discovery_catalog_film_not_hydrated/, 'a record is not built from a projection');
  const gateInput = [env, {programmeRunId: RUN}, {key: 'k', durations: [100], duration: 100}, {acceptedTmdbId: '3', status: 'accepted', considered: []}, {}, loaded, Date.now()];
  assert.throws(() => ctx.gateScoredCandidate(...gateInput), /discovery_catalog_film_not_hydrated/, 'the gate is not run on a projection');
  // One statement, only the named Films, in full.
  const seen = []; world.hooks.query = statement => {seen.push(String(statement));};
  assert.equal(await ctx.hydrateCatalogFilms(env, loaded, ['tmdb_3', 'tmdb_5', 'tmdb_3', 'not_in_the_catalog'], lease), 2);
  assert.equal(seen.length, 1, 'one statement for the whole set: ' + seen.join(' | '));
  assert.match(seen[0], /FROM discovery_admission WHERE state='current' AND film_id IN/);
  assert.match(seen[0], /lease_ok/);
  assert.equal(loaded.tmdb_3.overview.length > 100, true, 'the stored record, whole');
  assert.equal(loaded.tmdb_5.genres[0], 'Drama');
  assert.equal(loaded.tmdb_4.overview, undefined, 'a Film that was not asked for stays a projection');
  assert.equal(await ctx.hydrateCatalogFilms(env, loaded, ['tmdb_3'], lease), 0, 'a Film already read is not read again');
  assert.doesNotThrow(() => ctx.touchCanonicalFilm(loaded.tmdb_3, {title: 'x', shows: []}, RUN, true, false), 'a hydrated Film is touched');
  world.hooks.query = null;
  const refuses = async (label, expected, change, restore) => {
    const fresh = await load();
    change();
    await assert.rejects(() => ctx.hydrateCatalogFilms(env, fresh, ['tmdb_9'], lease), error => code(error) === expected, label);
    assert.equal(fresh.tmdb_9.overview, undefined, label + ': the entry was not replaced');
    restore();
  };
  const original = sql(file, 'SELECT lease_id, expires_at FROM discovery_lease WHERE id=1')[0];
  await refuses('a Film that is gone', 'discovery_fence', () => sql(file, "UPDATE discovery_admission SET state='superseded' WHERE film_id='tmdb_9'"), () => sql(file, "UPDATE discovery_admission SET state='current' WHERE film_id='tmdb_9'"));
  await refuses('another holder of the lease', 'discovery_lease', () => sql(file, "UPDATE discovery_lease SET lease_id='another-hop' WHERE id=1"), () => sql(file, `UPDATE discovery_lease SET lease_id='${original.lease_id}' WHERE id=1`));
  await refuses('an expired lease', 'discovery_lease', () => sql(file, 'UPDATE discovery_lease SET expires_at=1 WHERE id=1'), () => sql(file, `UPDATE discovery_lease SET expires_at=${original.expires_at} WHERE id=1`));
  await refuses('a catalog load in progress', 'discovery_fence', () => sql(file, "UPDATE discovery_transfer SET state='loading' WHERE id=1"), () => sql(file, "UPDATE discovery_transfer SET state='committed' WHERE id=1"));
  await refuses('a held authority', 'discovery_fence', () => sql(file, "UPDATE discovery_authority SET cutover='held' WHERE id=1"), () => sql(file, "UPDATE discovery_authority SET cutover='open' WHERE id=1"));
  await refuses('another programme', 'discovery_fence', () => sql(file, "UPDATE discovery_authority SET programme_run_id='another-run' WHERE id=1"), () => sql(file, 'UPDATE discovery_authority SET programme_run_id=NULL WHERE id=1'));
  // The read keeps the identity check of the whole-catalog read, and needs a lease.
  sql(file, "UPDATE discovery_admission SET canonical_identity='tmdb:999' WHERE film_id='tmdb_11'");
  await assert.rejects(() => Authority.readAdmissionRecords(env, ['tmdb_11'], {lease}), error => code(error) === 'discovery_unavailable');
  await assert.rejects(() => Authority.readAdmissionRecords({...env, discoveryLease: null}, ['tmdb_12'], {}), error => code(error) === 'discovery_lease');
  assert.equal((await Authority.readAdmissionRecords(env, ['tmdb_12', 'tmdb_13'], {lease})).size, 2, 'and it reads when the fence holds');
  await Authority.releaseLease({DB: d1Standin(file), BUCKET: env.BUCKET, discoveryLease: null}, lease);
}

// 4. The exclusivity the read relies on: a writer of `discovery_admission` that does not hold the current lease is refused and writes nothing.
{
  const world = await flowWorld({films: 12, policy: true, extra: n => ({overview: text(n, 200), genres: ['Drama'], actors: []})});
  const {env, file} = world;
  sql(file, 'DROP TABLE IF EXISTS discovery_epg_priority');
  const holder = await Authority.acquireLease({DB: d1Standin(file), BUCKET: env.BUCKET, discoveryLease: null}, {programmeRunId: null});
  assert.ok(holder.lease, JSON.stringify(holder));
  const impostor = {id: 'impostor-hop'};
  const stored = () => JSON.stringify(sql(file, 'SELECT film_id, state, payload_json FROM discovery_admission ORDER BY film_id, state'));
  const generation = () => sql(file, 'SELECT generation FROM discovery_authority WHERE id=1')[0].generation;
  const before = stored(), generationBefore = generation();
  const film = {...JSON.parse(sql(file, "SELECT payload_json FROM discovery_admission WHERE film_id='tmdb_3'")[0].payload_json), overview: 'rewritten by a holder that is not the lease row\'s'};
  const attempts = {
    upsertAdmissions: () => Authority.upsertAdmissions(env, {tmdb_3: film}, {lease: impostor}),
    replaceCatalog: () => Authority.replaceCatalog(env, {tmdb_3: film}, {lease: impostor}),
    supersedeAdmissions: () => Authority.supersedeAdmissions(env, ['tmdb_3'], {lease: impostor}),
    applyPosters: () => Authority.applyPosters(env, [{filmId: 'tmdb_3', tmdbId: '3', poster: 'https://image.example/p.jpg'}], {lease: impostor}),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    let outcome = null;
    try {outcome = await attempt();} catch (error) {outcome = {threw: code(error) || String(error.message)};}
    const refused = ['discovery_fence', 'discovery_lease'].includes(outcome?.threw) || (Array.isArray(outcome?.written) && outcome.written.length === 0) || outcome?.superseded === 0 || /changed|lease|fence/.test(JSON.stringify(outcome));
    assert.ok(refused, name + ' by a holder that is not the lease row\'s was not refused: ' + JSON.stringify(outcome));
    assert.equal(stored(), before, name + ' wrote an admission');
    assert.equal(generation(), generationBefore, name + ' moved the generation');
  }
  // The holder the lease row names can write.
  const written = await Authority.upsertAdmissions(env, {tmdb_3: film}, {lease: holder.lease});
  assert.deepEqual(written.written, ['tmdb_3']);
  assert.notEqual(stored(), before);
}

// 5 and 6. A real chunk: the same results, and interrupted between the projection, the read in full and the write.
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
const decisionsOf = file => sql(file, 'SELECT observation_key AS k, status, attempts, evidence_key, terminal_reason, tmdb_id, film_id, payload_json FROM discovery_decision ORDER BY observation_key').map(r => ({...r, payload_json: parse(r.payload_json)}));
const admissionsOf = file => sql(file, 'SELECT film_id, state, tmdb_id, canonical_identity, payload_json FROM discovery_admission ORDER BY film_id, state').map(r => ({...r, payload_json: parse(r.payload_json)}));

async function build(projection) {
  const world = await flowWorld({films: CATALOG, policy: true, extra: bodyOf});
  const {file, env, ctx} = world;
  sql(file, 'DROP TABLE IF EXISTS discovery_epg_priority');
  if (!projection) vm.runInContext('catalogIndexProjection=function(film){return film;}', ctx);       // what the chunk did before: every Film in full
  const reads = {catalog: [], records: []};
  ctx.DiscoveryAuthority = {...Authority,
    routeRead: async (target, key, options) => {const routed = await Authority.routeRead(target, key, projection || !options?.fields ? options : {...options, fields: undefined});   // the comparison run reads every Film in full: no SQL projection either (AIR-746)
      if (key === 'epg/discovered-films.json' && routed.handled) reads.catalog.push({project: typeof options?.project === 'function', sample: Object.values(routed.value)[0]}); return routed;},
    readAdmissionRecords: async (target, ids, context) => {reads.records.push([...new Set(ids)]); return Authority.readAdmissionRecords(target, ids, context);}};
  sql(file, `INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z')`);
  sql(file, 'INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ' + Array.from({length: CATALOG}, (_, i) => `('${RUN}','programme',${i},'tmdb_${i + 1}')`).join(','));
  const programme = {runId: RUN, films: Array.from({length: CATALOG}, (_, i) => ({id: 'tmdb_' + (i + 1), tmdbId: String(i + 1), title: 'tmdb_' + (i + 1), shows: []}))};
  sql(file, `INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify(programme).replace(/'/g, "''")}')`);
  sql(file, `UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
  await env.BUCKET.put('epg/published-generation.json', JSON.stringify({phase: 'published', programmeRunId: RUN}));
  env.TMDB_API_READ_ACCESS_TOKEN = 'test'; env.TMDB_REQUEST_INTERVAL_MS = 0;
  const response = (value, status = 200) => new Response(JSON.stringify(value), {status});
  const counters = {tmdbCalls: 0};
  ctx.fetch = async url => {
    counters.tmdbCalls++; const u = new URL(String(url));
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
    const start = START + (index + 1) * MIN * 20, y = o.year ?? year(o.n);
    return {key: o.title.toLowerCase() + '|' + y, title: o.title, normalizedTitle: o.title.toLowerCase(), year: y, durations: [100], duration: 100,
      shows: [{channelId: 'c' + (index % 5), channel: 'Канал', start, end: start + 100 * MIN}, ...(index % 3 ? [{channelId: 'd' + (index % 5), channel: 'Канал', start: start + 5000 * MIN, end: start + 5000 * MIN + 100 * MIN}] : [])],
      seenInLatestSnapshot: true, lastAiring: start, description: text(o.n, 120), rawTitles: [o.title, 'х/ф ' + o.title], firstAiring: START - 3600000, airings: 1, lastSeenProgrammeRunId: RUN};
  };
  await Authority.ingestLedger(setup, {programmeRunId: RUN, handoff: true, lease: taken.lease, items: (async function* () {for (const [index, o] of observations.entries()) yield item(o, index);})()});
  const decided = observations.filter(o => o.decided);
  for (let at = 0; at < decided.length; at += 60) {
    const slice = decided.slice(at, at + 60), keys = slice.map(o => item(o, observations.indexOf(o)).key);
    const evidence = Object.fromEntries(sql(file, 'SELECT observation_key AS k, evidence_key AS e FROM discovery_observation WHERE observation_key IN (' + keys.map(k => "'" + k.replace(/'/g, "''") + "'").join(',') + ')').map(r => [r.k, r.e]));
    const delta = Object.fromEntries(slice.map((o, i) => [keys[i], {previous: null, next: {status: 'verified', filmId: 'tmdb_' + o.n, tmdbId: String(o.n), identitySource: 'tmdb_detail', anchor: [100], evidenceKey: evidence[keys[i]]}}]));
    const wrote = await Authority.writeDecisionDelta(setup, delta, {lease: taken.lease});
    assert.equal(wrote.written.length, slice.length);
  }
  await Authority.releaseLease(setup, taken.lease);
  return {world, file, env, ctx, hooks: world.hooks, reads, counters};
}
const chunk = w => w.ctx.advanceDiscovery(w.env, {caller: 'internal', chunkBudgetMs: 300000});

// 5. The same results with the projection and with full catalog objects.
async function run(projection) {
  const w = await build(projection);
  const outcomes = [];
  for (let i = 0; i < 6; i++) {
    const out = await chunk(w);
    outcomes.push({stage: out?.stage, checked: out?.checked, added: out?.added, touched: out?.touched, error: out?.error || null});
    if (out?.stage === 'busy' || out?.stage === 'error') break;
  }
  return {outcomes, decisions: decisionsOf(w.file), admissions: admissionsOf(w.file), shows: sql(w.file, 'SELECT film_id, channel_id, start_ms, basis FROM published_epg_show ORDER BY film_id, channel_id, start_ms'), reads: w.reads, tmdbCalls: w.counters.tmdbCalls};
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
const hydrated = projected.reads.records.reduce((sum, ids) => sum + ids.length, 0);
assert.ok(hydrated > 0 && hydrated < projected.outcomes.length * (CATALOG / 2), 'a bounded set of Films was read in full');
// The first read covers the cheap pass AND the Films the alias index matches by title (the candidates of path A): ids, not the text of an iterator.
const first = projected.reads.records[0];
assert.ok(first.every(id => /^tmdb_\d+$/.test(id)), 'the first read names Films by id: ' + JSON.stringify(first));
for (const n of A) assert.ok(first.includes('tmdb_' + n), 'the first read names the title match tmdb_' + n + ': ' + JSON.stringify(first));
for (const n of B) assert.equal(first.includes('tmdb_' + (n - 100)), false, 'a Film only the search finds is not in the first read');
assert.ok(projected.reads.records.slice(1).some(ids => ids.some(id => B.map(n => 'tmdb_' + (n - 100)).includes(id))), 'a Film found by the search is read when it is found');
assert.ok(projected.admissions.some(row => row.film_id === 'tmdb_61' && /Кино 161/.test(JSON.stringify(row.payload_json))), 'the search hit on a catalog Film was rewritten on its stored record');

// 6. A real chunk, interrupted. The change runs once, just before the first statement that matches `when`.
const FIRST_READ = /lease_ok.*FROM discovery_admission WHERE state='current' AND film_id IN/, FIRST_WRITE = /INSERT INTO discovery_admission/;   // the read in full of the chunk carries `lease_ok`
async function interrupted(when, change) {
  const w = await build(true);
  const before = {admissions: admissionsOf(w.file), decisions: decisionsOf(w.file)};
  let fired = false;
  w.hooks.query = statement => {const textValue = String(statement); if (!fired && when.test(textValue)) {fired = true; change(w, textValue);}};
  let out = null, thrown = null;
  try {out = await chunk(w);} catch (error) {thrown = error;}
  assert.equal(fired, true, 'the interruption point was reached: ' + when);
  return {w, before, out, thrown, after: {admissions: admissionsOf(w.file), decisions: decisionsOf(w.file)}};
}
// The typed outcome of an interrupted chunk, as the existing recovery reads it: a fence is a short revalidating `partial` (`failureKind: fence`), a lost lease ends the hop with the lease error, an authority that is
// not open is the unavailable error (the chunk fails closed and the R2 ledger is not served).
const kind = result => result.thrown ? code(result.thrown)
  : result.out?.failureKind === 'fence' && result.out.fenceRevalidation === true && result.out.retryAt ? 'discovery_fence'
  : ['discovery_lease', 'resolver lease lost'].includes(result.out?.error) ? 'discovery_lease' : (result.out?.error ?? 'none');
const describe = result => JSON.stringify({thrown: result.thrown?.message, stage: result.out?.stage, error: result.out?.error, failureKind: result.out?.failureKind, fenceBasis: result.out?.fenceBasis});
const idsOf = textValue => [...textValue.matchAll(/'(tmdb_\d+)'/g)].map(m => m[1]);
const unchanged = (result, label, except = []) => {
  const keep = rows => rows.filter(row => !except.includes(row.film_id));
  assert.deepEqual(keep(result.after.admissions), keep(result.before.admissions), label + ': no admission was written');
  assert.deepEqual(result.after.decisions, result.before.decisions, label + ': no decision was written');
};
// A Film gone between the projection and the read in full.
{
  let gone = null;
  const r = await interrupted(FIRST_READ, (w, statement) => {gone = idsOf(statement)[0]; sql(w.file, `UPDATE discovery_admission SET state='superseded' WHERE film_id='${gone}'`);});
  assert.equal(kind(r), 'discovery_fence', 'a Film gone is the typed fence: ' + describe(r));
  unchanged(r, 'a Film gone', [gone]);
}
// The lease lost between the projection and the read in full.
{
  const r = await interrupted(FIRST_READ, w => sql(w.file, "UPDATE discovery_lease SET lease_id='another-hop' WHERE id=1"));
  assert.equal(kind(r), 'discovery_lease', 'a lost lease is the typed lease error: ' + describe(r));
  unchanged(r, 'a lost lease before the read');
}
// A catalog load in progress between the projection and the read in full.
{
  const r = await interrupted(FIRST_READ, w => sql(w.file, "UPDATE discovery_transfer SET state='loading' WHERE id=1"));
  assert.equal(kind(r), 'discovery_fence', 'a catalog load is the typed fence: ' + describe(r));
  assert.equal(r.out.fenceBasis, 'authority_loading', 'and it is recognised as the load: ' + describe(r));
  unchanged(r, 'a catalog load before the read');
}
// A held authority, before the read in full and before the write: the chunk fails closed.
for (const when of [FIRST_READ, FIRST_WRITE]) {
  const r = await interrupted(when, w => sql(w.file, "UPDATE discovery_authority SET cutover='held' WHERE id=1"));
  assert.equal(kind(r), 'discovery_unavailable', 'a held authority is not served: ' + describe(r));
  unchanged(r, 'a held authority at ' + when);
}
// The lease lost between the read in full and the write: the write is refused and nothing the chunk derived is persisted.
{
  const r = await interrupted(FIRST_WRITE, w => sql(w.file, "UPDATE discovery_lease SET lease_id='another-hop' WHERE id=1"));
  assert.equal(kind(r), 'discovery_lease', 'a lease lost before the write is typed: ' + describe(r));
  unchanged(r, 'a lease lost before the write');
}
// A record replaced between the projection and the read in full (by a holder that is not the lease row's, outside the Worker's rules): the chunk builds on the record it read, not on the projection's snapshot.
{
  let replaced = null;
  const r = await interrupted(FIRST_READ, (w, statement) => {
    replaced = idsOf(statement)[0];
    const row = sql(w.file, `SELECT payload_json FROM discovery_admission WHERE film_id='${replaced}' AND state='current'`)[0];
    const film = {...JSON.parse(row.payload_json), poster: 'https://image.example/replaced.jpg'};
    sql(w.file, `UPDATE discovery_admission SET payload_json='${JSON.stringify(film).replace(/'/g, "''")}' WHERE film_id='${replaced}' AND state='current'`);
  });
  const stored = r.after.admissions.find(row => row.film_id === replaced && row.state === 'current');
  assert.equal(stored?.payload_json?.poster, 'https://image.example/replaced.jpg', 'the replaced record was not reverted to the projection\'s snapshot');
}
// 7. ADR 0304: in the paged chunk a same-title catalog Film of another year does not stop the TMDB search.
{
  observations.splice(0, observations.length, {n: 101, title: 'Фильм 101', year: 1933});
  const w = await build(true);
  const searches = [];
  w.ctx.fetch = async url => {
    const u = new URL(String(url));
    if (u.pathname.includes('/search/movie')) {searches.push(u.searchParams.get('query')); return new Response(JSON.stringify({total_pages: 1, results: [{id: 2101, title: 'Фильм 101', original_title: 'Фильм 101', release_date: '1933-01-01'}]}));}
    return new Response(JSON.stringify({id: 2101, title: 'Фильм 101', original_title: 'Фильм 101', release_date: '1933-01-01', runtime: 100, genres: [{id: 18, name: 'Drama'}], overview: 'Описание', credits: {cast: [], crew: []}, translations: {translations: []}, alternative_titles: {titles: []}}));
  };
  await chunk(w);
  assert.deepEqual(searches, ['Фильм 101']);
  assert.deepEqual(decisionsOf(w.file).map(row => [row.status, row.tmdb_id]), [['verified', '2101']]);
}
// 8. ADR 0304: the paged chunk admits no new Film on a runtime outside max(10 minutes, 12%).
{
  const w = await build(true);
  w.ctx.fetch = async url => new Response(JSON.stringify(new URL(String(url)).pathname.includes('/search/movie')
    ? {total_pages: 1, results: [{id: 2101, title: 'Фильм 101', original_title: 'Фильм 101', release_date: '1933-01-01'}]}
    : {id: 2101, title: 'Фильм 101', original_title: 'Фильм 101', release_date: '1933-01-01', runtime: 120, genres: [{id: 18, name: 'Drama'}], overview: 'Описание', credits: {cast: [], crew: []}, translations: {translations: []}, alternative_titles: {titles: []}}));
  await chunk(w);
  assert.deepEqual(decisionsOf(w.file).map(row => [row.status, row.payload_json.reason]), [['needs_verification', 'new_film_runtime_mismatch']]);
  assert.equal(admissionsOf(w.file).some(row => row.film_id === 'tmdb_2101'), false);
}
console.log('discovery chunk catalog projection ok', JSON.stringify({chunks: projected.outcomes.length, added, hydrated, byIdReads: projected.reads.records.length, firstRead: first.length}));
