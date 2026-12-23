// AIR-857 (ADR 0248 decisions 6 to 8, 13 and 14; E5e, offline part): the Admin snapshot consumes no show field, so its later switch is to stop reading the assigned shows, not to read them by Film.
// The later switch is applied here to a temporary copy of `src`; the running Worker and the switched one are both BUILT (build.mjs) and asked the same requests on the same synthetic database.
// Every difference is listed: the content digest inside the pin, and an answer instead of a 503 when only the assigned shows cannot be read. Nothing here calls Cloudflare, R2, TMDB or production D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {Probe} from './get-write-audit-lib.mjs';
import {freshBuild, workerBundle} from './worker-bundle.mjs';
import {d1Standin} from './d1-standin.mjs';
import {exportArchive} from './fixtures/letterboxd-archive.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import {readAvailabilityByFilm} from '../src/availability-reader.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-admin-availability-'));
process.on('exit', () => { try { fs.rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ } });
const H = 3600000, NOW = Date.parse('2026-12-22T19:00:00.000Z'), AT = '2026-12-22T17:00:00.000Z';
const RUN = '33333333-3333-4333-8333-333333333333', OLD = '22222222-2222-4222-8222-222222222222', NEXT = '44444444-4444-4444-8444-444444444444';
const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(NOW); } static now() { return NOW; } };

// ---- 1. The later switch: one line of one file ----
const READ = 'src/admin/read.js';
const FROM = "const body=typeof PublishedEpg.readCompletedProgramme==='function'?await PublishedEpg.readCompletedProgramme(env,run):await PublishedEpg.readDocument(env,run,'programme');";
const TO = "const body=await PublishedEpg.readDocument(env,run,'programme');";
const replaceOnce = (text, from, to) => { assert.equal(text.split(from).length, 2, 'exactly one anchor: ' + from.slice(0, 80)); return text.replace(from, () => to); };
let variants = 0;
// A bundle of the repository with some source files changed. `edits` maps a path to [[from, to], ...].
async function variant(edits) {
  const tree = path.join(root, 'tree-' + (variants++)); fs.mkdirSync(tree);
  for (const entry of fs.readdirSync('.')) if (!['src', 'dist', '.git', '.claude', 'docs', 'tests'].includes(entry)) fs.symlinkSync(path.resolve(entry), path.join(tree, entry));
  fs.cpSync('src', path.join(tree, 'src'), {recursive: true});
  for (const [file, pairs] of Object.entries(edits)) fs.writeFileSync(path.join(tree, file), pairs.reduce((text, [from, to]) => replaceOnce(text, from, to), fs.readFileSync(file, 'utf8')));
  return {worker: (await import(pathToFileURL(path.join(freshBuild(root, tree), 'server/index.js')).href)).default};
}
const running = {worker: (await import(pathToFileURL(workerBundle().index).href)).default};
const switched = await variant({[READ]: [[FROM, TO]]});
const probes = {running: Probe(running), switched: Probe(switched)};

// ---- 2. The world: every case of the by-film contract beside a published programme with its own sealed shows ----
const people = {mira: {id: 'actor/mira-sol', name: 'Мира Соль', original: 'Mira Sol'}, jon: {id: 'director/jon-vale', name: 'Jon Vale', original: 'Jon Vale'}};
const show = (channel, start, end = start + 2 * H) => ({channelId: channel, channel: channel.toUpperCase(), start, end, epgTitle: 'epg'});
const film = (n, title, extra = {}) => ({id: 'L' + n, tmdbId: String(100 + n), title, original: title, titleRu: title, titleStatus: 'verified', year: 2000 + n, runtime: 100, genres: ['Drama'], directors: [people.jon], actors: [people.mira], metadataAt: AT, shows: [], availableUntil: null, ...extra});
const FILMS = [
  film(1, 'Member', {shows: [show('c1', NOW - 5 * H)], availableUntil: new Date(NOW + 67 * H).toISOString()}),
  film(2, 'Unknown End', {shows: [show('c1', NOW - 20 * H, null)]}),
  film(3, 'Never Shown'),
  film(4, 'Stale Binding'),
  film(5, 'Redirected', {titleStatus: 'provisional'}),
  film(6, 'Conflicting'),
  film(7, 'Capped'),
  film(8, 'Unbound', {titleRu: null, titleStatus: null}),
  film(9, 'No Tmdb', {tmdbId: null, genres: [], directors: [], actors: [], metadataAt: null, synopsis: 'text', shows: [show('c9', NOW - 7 * H)], availableUntil: new Date(NOW + 65 * H).toISOString()}), // shown, with a metadata text of unknown age: a show time must never stand in for it
];
const programme = (run, films = FILMS) => ({runId: run, updatedAt: AT, watchlistCount: films.length, films, people: {directors: [people.jon], actors: [people.mira]}, stats: {}});
const q = value => value == null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replace(/'/g, "''") + "'";
const assigned = (filmId, channel, start, {run = RUN, end = start + 2 * H, canon = null, lid = null, tmdb = null} = {}) =>
  `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES (${[run, filmId, channel, start, end, channel.toUpperCase(), null, 'discovery', 'obs-' + channel + start, lid, tmdb, canon].map(q).join(',')})`;
const ASSIGNED = [
  assigned('L1', 'd1', NOW - 30 * H, {canon: 'film:1', lid: 'L1', tmdb: '101'}),
  assigned('L2', 'd2', NOW - 2 * H, {end: null, canon: 'film:2', lid: 'L2'}),
  assigned('L4', 'd4', NOW - 4 * H, {canon: 'film:4', lid: 'L1'}), // bound to Film 4, its source now belongs to Film 1
  assigned('L5', 'd5', NOW - 5 * H, {canon: 'film:5-old', lid: 'L5'}), // written before the merge
  assigned('L6', 'd6', NOW - 6 * H, {canon: 'film:6', tmdb: '106'}), // 106 has a conflicting second holder
  ...Array.from({length: 60}, (_, i) => assigned('L7', 'e' + i, NOW - 60 * H + i * H, {canon: 'film:7', lid: 'L7'})),
  assigned('L8', 'd8', NOW - 8 * H, {lid: 'L8'}), // never bound
  assigned('tmdb_777', 'd9', NOW - 9 * H, {canon: 'film:777', tmdb: '777'}), // not a member: `catalogFilms` of the completed read
];
const CARRIED = assigned('tmdb_555', 'f1', NOW - 10 * H, {run: OLD, canon: 'film:555', tmdb: '555'}); // only in the previous generation: the Finds carry-over
const migrations = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort().map(name => fs.readFileSync('migrations/' + name, 'utf8'));
const base = path.join(root, 'base.sqlite'); { const db = d1Standin(base); for (const text of migrations) db.sql(text); db.sql('SELECT 1'); }
let worlds = 0;
async function world({rows = [...ASSIGNED, CARRIED], films = FILMS, replayed = false} = {}) {
  const dbFile = path.join(root, 'w-' + (worlds++) + '.sqlite'); fs.copyFileSync(base, dbFile);
  const db = d1Standin(dbFile);
  const claim = (id, scheme, value, conflicting = 0) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,${conflicting})`;
  for (const statement of [
    "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1", "UPDATE film_person_baseline SET state='verified' WHERE id=1",
    "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1", "UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
    "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1", "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1",
    "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1", "UPDATE watchlist_authority SET mode='d1' WHERE id=1",
    "UPDATE discovery_authority SET mode='d1',cutover='open' WHERE id=1", "UPDATE published_epg_authority SET mode='d1',cutover='open' WHERE id=1",
    ...[...FILMS.map(item => 'film:' + item.id.slice(1)), 'film:5-old', 'film:6-other', 'film:777', 'film:555'].flatMap(id => [`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)})`, `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)})`]),
    ...FILMS.flatMap(item => [claim('film:' + item.id.slice(1), 'letterboxd', item.id), ...(item.tmdbId ? [claim('film:' + item.id.slice(1), 'tmdb', item.tmdbId)] : [])]),
    claim('film:6-other', 'tmdb', '106', 1), claim('film:777', 'tmdb', '777'), claim('film:555', 'tmdb', '555'),
    `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:5-old','film:5',${q(AT)})`,
  ]) db.sql(statement);
  const env = {DB: db, AVAILABILITY_SOURCE_REFS: 'on'};
  await PublishedEpg.publishGeneration(env, {programmeRunId: OLD, phase: 'published', expectedProgrammeRunId: null, programme: programme(OLD), watchlist: {updatedAt: AT, films: []}}, {now: NOW - 24 * H});
  await PublishedEpg.publishGeneration(env, {programmeRunId: RUN, phase: 'published', expectedProgrammeRunId: OLD, programme: programme(RUN, films), watchlist: {updatedAt: AT, films: []}}, {now: NOW - H});
  db.sql(`UPDATE published_epg_generation SET created_at='2026-12-21T17:00:00.000Z',discovery_replayed_at=${q(AT)} WHERE programme_run_id=${q(OLD)}`);
  db.sql(`UPDATE published_epg_generation SET created_at=${q(AT)}${replayed ? ',discovery_replayed_at=' + q(AT) : ''} WHERE programme_run_id=${q(RUN)}`);
  db.sql(`UPDATE published_epg_show SET canonical_film_id='film:'||substr(film_id,2) WHERE film_id IN ('L1','L2')`); // the sealed rows, as the binder leaves them
  for (const row of rows) db.sql(row);
  const snapshot = new Map(Object.entries({
    'enrichment/profile/current.json': {version: 1, profileHash: 'p', updatedAt: AT, profile: {}}, 'metadata.json': {},
    'programme.json': programme(RUN, films), ['epg/generations/' + RUN + '/programme.json']: programme(RUN, films), 'epg/published-generation.json': {phase: 'published', programmeRunId: RUN},
  }).map(([key, value]) => [key, {text: JSON.stringify(value), customMetadata: {}}]));
  return {name: 'admin', spec: {d1: {mirrors: 'none'}, seeded: false}, dbFile, snapshot, env, sql: text => db.sql(text)};
}
async function ask(which, scenario, request, options = {}) {
  const out = await probes[which].run(scenario, request, options);
  return {status: out.status, body: out.body ? JSON.parse(out.body) : null, texts: out.texts, writes: [...out.r2, ...out.d1], reads: out.r2Reads, error: out.error};
}
// The pin (and every cursor and pin built on it) carries one SHA-256 of the programme bytes, `programmeEtag`. It is hex, so it reads the same at every level of encoding: this one value is masked and nothing else.
const pinParts = pin => pin.split('|').map(decodeURIComponent);
const digestOf = async (which, scenario) => { const digest = pinParts((await ask(which, scenario, SNAPSHOT_ROUTE)).body.pin)[3]; assert.match(digest, /^[0-9a-f]{64}$/); return digest; };
const comparable = (body, digest) => JSON.parse(JSON.stringify(body).split(digest).join('<programme digest>'));
const AVAILABILITY_KEY = /^(shows|availableUntil|catalogFilms|epgLastAiring|showsProgrammeRunId|onAir|appearsAt|archiveUntil|availability)$/;
function availabilityKeys(value, at = '') {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => [...(!Array.isArray(value) && AVAILABILITY_KEY.test(key) ? [at + '.' + key] : []), ...availabilityKeys(item, at + '.' + key)]);
}

// The overview is a live read since AIR-1025; the legacy `people` search stands for the snapshot route that takes a query.
const SNAPSHOT_ROUTE = '/api/admin/people?q=' + encodeURIComponent('мира');
// Every route that loads the Admin snapshot.
const json = (method, body, headers = {}) => ({method, headers: {'Content-Type': 'application/json', Origin: 'https://iptv.vladimino.workers.dev', 'Cf-Access-Jwt-Assertion': 'owner', ...headers}, body: JSON.stringify(body)});
const FILM_QUEUES = ['localization-missing', 'localization-provisional', 'localization-conflict', 'identity-unresolved', 'identity-ambiguous', 'identity-rejected', 'metadata-missing', 'metadata-stale', 'metadata-failed', 'external-id-conflict'];
const archive = async () => {
  const data = new FormData();
  data.append('archive', new File([exportArchive([{code: 'L1', name: 'Member', year: 2001, watched: true, rating: 4}, {code: 'L7', name: 'Capped', year: 2007, watched: true}, {code: 'zz', name: 'Nowhere', year: 1999, watched: true}])], 'letterboxd-demo-user-2026-12-20-08-15-utc.zip', {type: 'application/zip'}));
  const packed = new Request('https://encode.test/', {method: 'POST', body: data}), bytes = new Uint8Array(await packed.arrayBuffer());
  return ['/api/admin/letterboxd-archive/preview', {method: 'POST', headers: {'Content-Type': packed.headers.get('content-type'), 'Content-Length': String(bytes.byteLength), Origin: 'https://iptv.vladimino.workers.dev'}, body: bytes}];
};
const ARCHIVE = await archive();
const ROUTES = [
  '/api/admin/overview',
  ...FILM_QUEUES.map(code => '/api/admin/films?queue=' + code), '/api/admin/films?queue=localization-provisional&q=red', '/api/admin/films?queue=metadata-missing&limit=1',
  ...FILMS.map(item => '/api/admin/films/' + encodeURIComponent('film:' + item.id)), '/api/admin/films/film%3Atmdb_777',
  '/api/admin/people?queue=localization-missing', '/api/admin/people?q=' + encodeURIComponent('мира'), '/api/admin/people/person%3Aactor%2Fmira-sol',
  ...FILMS.map(item => '/api/admin/film-id/' + item.id), '/api/admin/film-id/film%3A5-old', '/api/admin/film-id/tmdb_106', '/api/admin/film-id/tmdb_777',
  '/api/admin/health', '/api/admin/limbo', '/api/admin/limbo?attention=now', '/api/admin/limbo?kind=film&limit=2', '/api/admin/identity-work',
  ARCHIVE,
  ['/api/admin/films/L1/title-review', json('POST', {filmId: 'film:L1', requestId: 'req-1', mode: 'manual', value: 'Название', expectedVersion: 'title-review:1:stale'}, {'X-IPTV-Admin-Action': 'film_title_review'})],
];
const labelOf = route => Array.isArray(route) ? 'POST ' + route[0] : route;

try {
  // ---- 3. The fixture really holds the cases: the by-film reader types each, and the completed programme differs from the sealed one ----
  const main = await world();
  {
    const read = await readAvailabilityByFilm(main.env, ['film:1', 'film:2', 'film:3', 'film:4', 'film:5-old', 'film:6', 'film:7', 'film:8'], {nowMs: NOW});
    assert.deepEqual(read.films.map(item => [item.filmId, item.coverage, item.reasons]), [
      ['film:1', 'known_only', []], ['film:2', 'known_only', []], ['film:3', 'known_only', []], ['film:4', 'incomplete', ['stale_binding']], ['film:5-old', 'known_only', []],
      ['film:6', 'incomplete', ['stale_binding']], ['film:7', 'incomplete', ['cap_exhausted']], ['film:8', 'incomplete', ['unbound_rows']],
    ]);
    const completed = await PublishedEpg.readCompletedProgramme(main.env, RUN), sealed = await PublishedEpg.readDocument(main.env, RUN, 'programme');
    assert.deepEqual(completed.catalogFilms.map(item => item.id).sort(), ['tmdb_555', 'tmdb_777'], 'an assigned Film and a carried Film');
    assert.equal(completed.films.find(item => item.id === 'L7').shows.length, 60);
    // The two reads differ in these three fields and nothing else.
    const bare = body => ({...body, catalogFilms: undefined, films: body.films.map(({shows, availableUntil, ...rest}) => rest)});
    assert.deepEqual(bare(completed), bare(sealed));
    assert.notDeepEqual(completed.films, sealed.films);
  }

  // ---- 4. Per-route parity on the same facts ----
  const answers = new Map(), digest = {running: await digestOf('running', main), switched: await digestOf('switched', main)};
  for (const route of ROUTES) {
    const label = labelOf(route), before = await ask('running', main, route), after = await ask('switched', main, route);
    assert.equal(after.status, before.status, label + ' ' + JSON.stringify(before.body).slice(0, 200));
    assert.notEqual(before.status, 599, label + ' ' + before.error);
    assert.deepEqual(comparable(after.body, digest.switched), comparable(before.body, digest.running), label + ': the same answer');
    assert.deepEqual(after.writes, before.writes, label);
    assert.deepEqual(after.reads, before.reads, label + ': the same R2 reads');
    assert.deepEqual(availabilityKeys(before.body), [], label + ': the running answer carries no availability field');
    answers.set(label, {before, after});
  }
  const got = label => answers.get(label).before;
  assert.equal(got('/api/admin/overview').status, 200); assert.equal(got('/api/admin/overview').body.counts.films, FILMS.length, 'a Film without a show and a capped Film are counted alike');
  assert.equal(got('/api/admin/films/film%3AL7').status, 200); assert.equal(got('/api/admin/films/film%3Atmdb_777').status, 404, 'a Film that is only assigned was never an Admin snapshot record');
  assert.equal(got('/api/admin/health').status, 200); assert.equal(got('/api/admin/limbo').status, 200); assert.equal(got('/api/admin/identity-work').status, 200);
  assert.equal(got('POST /api/admin/letterboxd-archive/preview').status, 200); assert.equal(got('POST /api/admin/films/L1/title-review').status, 409);

  // A cursor of one Worker serves its next page, and a real owner title write ends the same in both.
  for (const which of ['running', 'switched']) {
    const first = await ask(which, main, '/api/admin/limbo?limit=1'); assert.equal(first.status, 200); assert.ok(first.body.nextCursor, 'more than one page');
    const next = await ask(which, main, '/api/admin/limbo?limit=1&cursor=' + encodeURIComponent(first.body.nextCursor));
    assert.equal(next.status, 200); assert.notDeepEqual(next.body.items, first.body.items);
  }
  {
    const version = got('/api/admin/films/film%3AL2').body.item.titleReview.version;
    const write = which => ask(which, main, ['/api/admin/films/L2/title-review', json('POST', {filmId: 'film:L2', requestId: 'req-2', mode: 'manual', value: 'Неизвестный конец', expectedVersion: version, basis: 'карточка проката'}, {'X-IPTV-Admin-Action': 'film_title_review'})]);
    const before = await write('running'), after = await write('switched');
    assert.equal(before.status, 200, JSON.stringify(before.body)); assert.equal(before.body.changed, true); assert.ok(before.writes.length > 0);
    assert.deepEqual(after.body, before.body); assert.deepEqual(after.writes, before.writes);
  }

  // ---- 5. Every difference ----
  // (a) The pin's content digest covers the bytes read. Every other part is equal.
  {
    const {before, after} = answers.get(SNAPSHOT_ROUTE), [a, b] = [pinParts(before.body.pin), pinParts(after.body.pin)];
    assert.notEqual(a[3], b[3]); assert.deepEqual(a.filter((_, i) => i !== 3), b.filter((_, i) => i !== 3));
    // With no assigned row the two reads are the same bytes, so even the digest is equal.
    const plain = await world({rows: []});
    assert.equal((await ask('switched', plain, SNAPSHOT_ROUTE)).body.pin, (await ask('running', plain, SNAPSHOT_ROUTE)).body.pin);
    // A show assigned after the page was opened: today the held pin is refused although nothing on the page changed; after the switch it still holds.
    const held = {running: before.body.pin, switched: after.body.pin}, later = await world({rows: [...ASSIGNED, CARRIED, assigned('L3', 'z1', NOW - 3 * H, {canon: 'film:3', lid: 'L3'})]});
    const again = which => ask(which, later, SNAPSHOT_ROUTE + '&pin=' + encodeURIComponent(held[which]));
    assert.deepEqual([(await again('running')).status, (await again('switched')).status], [409, 200]);
    assert.deepEqual((await again('switched')).body, after.body, 'the answer under the held pin did not change');
    // The end of the carry-over (the replay of the pinned run) is the same difference.
    const done = await world({replayed: true}), carried = which => ask(which, done, SNAPSHOT_ROUTE + '&pin=' + encodeURIComponent(held[which]));
    assert.deepEqual([(await carried('running')).status, (await carried('switched')).status], [409, 200]);
    // A changed document, and a new publication, are refused by both.
    const edited = await world({films: FILMS.map(item => item.id === 'L3' ? {...item, title: 'Edited', titleRu: 'Edited'} : item)});
    const moved = await world(); await PublishedEpg.publishGeneration(moved.env, {programmeRunId: NEXT, phase: 'published', expectedProgrammeRunId: RUN, programme: programme(NEXT), watchlist: {updatedAt: AT, films: []}}, {now: NOW});
    for (const which of ['running', 'switched']) for (const scenario of [edited, moved]) assert.equal((await ask(which, scenario, SNAPSHOT_ROUTE + '&pin=' + encodeURIComponent(held[which]))).status, 409, which);
  }
  // (b) The three statements of the assigned shows are gone; every other statement is the same, in the same order.
  const SHOW_READS = [/pragma_table_info\('published_epg_generation'\)/, /AS carry\b/, /FROM published_epg_show s? ?WHERE/];
  // Health is a live read (AIR-1028): neither the programme document nor a show of the assigned rows.
  assert.ok(!answers.get('/api/admin/health').before.texts.some(text => /published_epg_document|published_epg_show/.test(text)), 'health reads no programme document and no show');
  for (const route of [SNAPSHOT_ROUTE, '/api/admin/films/film%3AL7']) {
    const {before, after} = answers.get(route), isShow = text => SHOW_READS.some(pattern => pattern.test(text));
    assert.equal(before.texts.filter(isShow).length, 3, route + ': carry probe, carry pick, assigned rows');
    assert.deepEqual(after.texts, before.texts.filter(text => !isShow(text)), route);
  }
  // Limbo and identity work are live reads (AIR-1030): neither the programme document nor a show of the assigned rows.
  assert.ok(!answers.get('/api/admin/limbo').before.texts.some(text => /published_epg_document|published_epg_show/.test(text)), 'limbo reads no programme document and no show');
  // (c) An unreadable show read no longer closes Admin; it is never turned into an answer about shows, because no answer has any.
  const failing = (scenario, pattern) => ({env: {DB: d1Standin(scenario.dbFile, {rewrite: sql => pattern.test(sql) ? 'SELECT nope FROM nowhere' : sql})}});
  for (const pattern of SHOW_READS) assert.deepEqual([(await ask('running', main, SNAPSHOT_ROUTE, failing(main, pattern))).status, (await ask('switched', main, SNAPSHOT_ROUTE, failing(main, pattern))).status], [503, 200], String(pattern));
  // The programme itself keeps its typed refusals: unreadable, absent, held, moving during the read.
  const same = async (label, status, error, scenario, options = () => ({}), route = SNAPSHOT_ROUTE) => {
    for (const which of ['running', 'switched']) { const out = await ask(which, scenario, route, options()); assert.deepEqual([out.status, out.body.error], [status, error], label + ' ' + which); }
  };
  await same('document unreadable', 503, 'storage_unavailable', main, () => failing(main, /FROM published_epg_document/));
  { const none = await world(); none.sql(`DELETE FROM published_epg_document WHERE programme_run_id='${RUN}'`); await same('document absent', 503, 'programme_unavailable', none); }
  { const held = await world(); held.sql("UPDATE published_epg_authority SET cutover='held' WHERE id=1"); await same('marker held', 503, 'storage_unavailable', held); }
  // The fence is re-read after the document: a publication during both attempts is a refusal, during the first only a clean second read.
  for (const [times, status] of [[2, 503], [1, 200]]) for (const which of ['running', 'switched']) {
    const scenario = await world(), writer = d1Standin(scenario.dbFile); let left = times;
    const out = await ask(which, scenario, SNAPSHOT_ROUTE, {env: {DB: d1Standin(scenario.dbFile, {onQuery: async text => { if (/FROM published_epg_document/.test(text) && left-- > 0) writer.sql('UPDATE published_epg_authority SET generation=generation+1 WHERE id=1'); }})}});
    assert.equal(out.status, status, which + ' moved ' + times); if (status === 503) assert.equal(out.body.error, 'programme_unavailable');
  }

  // ---- 6. No consumer reads the shows of the sealed document either: without them, or with garbage in them, every answer is the same ----
  for (const [label, shows] of [['no show fields', null], ['garbage', {shows: 'garbage', availableUntil: 7, epgLastAiring: {}}]]) {
    const blind = await world();
    const body = programme(RUN, FILMS.map(({shows: _s, availableUntil: _u, ...rest}) => ({...rest, ...shows})));
    blind.sql(`UPDATE published_epg_document SET payload_json=${q(JSON.stringify(body))} WHERE programme_run_id='${RUN}' AND kind='programme' AND ordinal=0`);
    const own = await digestOf('switched', blind);
    for (const route of ROUTES) {
      const {after} = answers.get(labelOf(route)), out = await ask('switched', blind, route);
      assert.equal(out.status, after.status, label + ' ' + labelOf(route));
      assert.deepEqual(comparable(out.body, own), comparable(after.body, digest.switched), label + ' ' + labelOf(route));
    }
  }

  // ---- 7. Reachability after the switch: with the completed read poisoned and `authoritativeSnapshot` gone, every Admin snapshot route still answers the same ----
  const EPG = 'src/published-epg.js', source = fs.readFileSync(EPG, 'utf8');
  const POISON = ['export async function readCompletedProgramme(env,programmeRunId){', "export async function readCompletedProgramme(env,programmeRunId){\n throw failed('published_epg_unavailable');"];
  const dead = source.slice(source.indexOf('export async function authoritativeSnapshot(env){')).split('\n}')[0] + '\n}';
  const poisoned = await variant({[READ]: [[FROM, TO]], [EPG]: [POISON, [dead, '']]}), alive = await variant({[EPG]: [POISON]});
  probes.poisoned = Probe(poisoned); probes.alive = Probe(alive);
  for (const route of ROUTES) {
    const {after} = answers.get(labelOf(route)), out = await ask('poisoned', main, route);
    assert.equal(out.status, after.status, 'poisoned ' + labelOf(route)); assert.deepEqual(out.body, after.body, 'poisoned ' + labelOf(route));
  }
  assert.equal((await ask('alive', main, SNAPSHOT_ROUTE)).status, 503, 'the poison does reach the running Worker');

  // ---- 8. The Admin and Monitor reads this card does not switch ----
  // Other domains answer the same from both Workers.
  for (const route of ['/api/admin/channels', '/api/admin/posters', '/api/admin/settings', '/api/admin/prediction-recovery?film=L1', '/api/monitor/status', '/api/admin/film-search?q=member']) {
    const [before, after] = [await ask('running', main, route), await ask('switched', main, route)];
    assert.equal(before.status, 200, route + ' ' + before.error); assert.deepEqual([after.status, after.body, after.texts.length], [before.status, before.body, before.texts.length], route);
  }
  // The shows on the Admin Film card come from the browser's own typed Film read, not from an Admin route.
  assert.match(fs.readFileSync('src/admin/client.js', 'utf8'), /\/api\/catalog\/film-id\//);
  // The Predictions diagnostic still loads the completed programme (its bridge ends with the queue document), but its Admin answer says nothing about shows.
  {
    const some = await ask('running', main, '/api/admin/prediction-recovery?film=L1'), none = await ask('running', await world({rows: []}), '/api/admin/prediction-recovery?film=L1');
    assert.equal(some.status, 200); assert.deepEqual(availabilityKeys(some.body), []);
    const {pin: _a, ...a} = some.body, {pin: _b, ...b} = none.body; assert.deepEqual(a, b);
  }
} finally { probes.running.restore(); }

// ---- 9. The inventory, as a guard: which Admin source names a show field, and nobody calls `authoritativeSnapshot` ----
{
  const files = fs.readdirSync('src', {recursive: true}).filter(name => name.endsWith('.js')).map(name => 'src/' + String(name).split(path.sep).join('/'));
  const admin = files.filter(name => name.startsWith('src/admin/'));
  const naming = pattern => admin.filter(name => pattern.test(fs.readFileSync(name, 'utf8'))).sort();
  // `.shows` in these files is an observation slot of Discovery, the copy of a view, or the per-channel count; none is the availability of a Film.
  assert.deepEqual(naming(/\.shows\b/), ['src/admin/channels.js', 'src/admin/discovery-recovery-view.js', 'src/admin/discovery-recovery.js', 'src/admin/identity-group-view.js', 'src/admin/identity-group.js', 'src/admin/identity-revoke-view.js']);
  assert.deepEqual(naming(/availableUntil|catalogFilms|epgLastAiring|showsProgrammeRunId|assignedShowsSignature/), []);
  assert.deepEqual(naming(/readCompletedProgramme/), [READ], 'the one bridge of the Admin snapshot');
  assert.deepEqual(naming(/loadJSON\(env,'programme\.json'\)/), ['src/admin/discovery-recovery.js'], 'the queue refresh of the policy-exclude command: the Predictions bridge');
  assert.deepEqual(naming(/FROM published_epg_show/), ['src/admin/channels.js'], 'show presence by channel');
  const callers = [...files, 'build.mjs', ...fs.readdirSync('scripts', {recursive: true}).filter(name => /\.m?js$/.test(name)).map(name => 'scripts/' + name)].filter(name => /authoritativeSnapshot/.test(fs.readFileSync(name, 'utf8')));
  assert.deepEqual(callers, ['src/published-epg.js'], '`authoritativeSnapshot` has a definition and no caller');
}
console.log('admin availability consumer: ' + ROUTES.length + ' snapshot requests equal before and after the switch, ok');
