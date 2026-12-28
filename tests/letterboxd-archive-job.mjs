// AIR-1078 (ADR 0292 sections 3 to 5): the import job run as the BUILT Worker bundle holds it, on the real migration chain (SQLite D1 stand-in) with a synthetic archive of
// production size. No real title, code or rating; no request leaves the process: Letterboxd and TMDB are stubbed. AIR-1079: the admission of the films not in the catalog.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
import {zipArchive} from './fixtures/letterboxd-archive.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-archive-job-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const bundle = workerBundle();
fs.copyFileSync(bundle.workflow, path.join(root, 'workflow-entry.js'));
fs.writeFileSync(path.join(root, 'index.js'), fs.readFileSync(bundle.index, 'utf8') + '\nexport {LetterboxdArchiveJob, PersonalFacts, FilmRemovalOwner};\n');
const {default: worker, LetterboxdArchiveJob: job, PersonalFacts, FilmRemovalOwner} = await import(pathToFileURL(path.join(root, 'index.js')).href);

const STAMP = '2026-12-06T09:00:00.000Z', OLD = '2026-11-01T00:00:00.000Z', NEWER = '2026-12-22T00:00:00.000Z', AT = '2026-12-20T10:30:00.000Z';
const NAME = 'letterboxd-demo-user-2026-12-20-10-30-utc.zip';

// ---- the archive: FILMS films, the last UNKNOWN of them not in the catalog ----
const FILMS = 2200, UNKNOWN = 150, KNOWN = FILMS - UNKNOWN;
const code = i => 'c' + String(i).padStart(4, '0'), filmId = i => 'film:' + code(i);
const rating = i => ((i % 10) + 1) / 2;
const rated = i => i % 11 !== 0;
const day = i => '2026-' + String(1 + i % 10).padStart(2, '0') + '-' + String(1 + i % 27).padStart(2, '0');
const WATCHED = 'Date,Name,Year,Letterboxd URI';
const csv = (header, list) => header + '\n' + list.map(row => row.join(',')).join('\n') + '\n';
const all = Array.from({length: FILMS}, (_, index) => index);
const base = i => ['2026-01-05', 'Film ' + code(i), 2000, 'https://boxd.it/' + code(i)];
const diaryRows = [];
for (const i of all) {
  const row = (date, n) => ['2026-01-06', 'Film ' + code(i), 2000, 'https://boxd.it/d' + i + 'x' + n, rated(i) ? rating(i) : '', '', '', date];
  diaryRows.push(row(day(i), 1));
  if (i % 9 === 0) diaryRows.push(row(day(i), 2));
}
function archive({ratings = all.filter(rated), ratingOf = rating} = {}) {
  return new Uint8Array(zipArchive([
    {name: 'watched.csv', data: csv(WATCHED, all.map(base))},
    {name: 'ratings.csv', data: csv(WATCHED + ',Rating', ratings.map(i => [...base(i), ratingOf(i)]))},
    {name: 'diary.csv', data: csv(WATCHED + ',Rating,Rewatch,Tags,Watched Date', diaryRows)},
  ]));
}
const BYTES = archive();

// ---- Letterboxd and TMDB, stubbed: an unknown code answers 404 ----
const site = new Map(), documents = new Map(), calls = [];
let hook = null;
const headersOf = map => ({get: key => map[String(key).toLowerCase()] ?? null});
const http = (status, body = '', headers = {}) => ({status, ok: status >= 200 && status < 300, headers: headersOf(headers), async text() {return body;}, async json() {return JSON.parse(body);}});
function add(lid, tmdb, {title = 'Film ' + lid, year = 2000, type = 'movie', html} = {}) {
  const slug = 'film-' + lid.toLowerCase();
  site.set(lid, {slug, html: html ?? '<html><head><link rel="canonical" href="https://letterboxd.com/film/' + slug + '/"><link rel="shortlink" href="https://boxd.it/' + lid + '"><meta property="og:title" content="' + title + ' (' + year + ')"><meta property="og:url" content="https://letterboxd.com/film/' + slug + '/"><script type="application/ld+json">' + JSON.stringify({name: title, releasedEvent: [{'@type': 'PublicationEvent', startDate: String(year)}]}) + '</script></head><body class="film" data-tmdb-type="' + type + '" data-tmdb-id="' + tmdb + '"></body></html>'});
  documents.set(type + '/' + tmdb, JSON.stringify(type === 'tv' ? {id: Number(tmdb), name: title, original_name: title, first_air_date: year + '-05-01'} : {id: Number(tmdb), title, original_title: title, release_date: year + '-05-01'}));
}
const fetchImpl = async url => {
  url = String(url); calls.push(url);
  if (hook) {const hooked = await hook(url); if (hooked) return hooked;}
  const boxd = /^https:\/\/boxd\.it\/([A-Za-z0-9]+)$/.exec(url);
  if (boxd) {const item = site.get(boxd[1]); return item ? http(301, '', {location: 'https://letterboxd.com/film/' + item.slug + '/'}) : http(404);}
  const film = /^https:\/\/letterboxd\.com\/film\/([a-z0-9-]+)\/$/.exec(url);
  if (film) {const item = [...site.values()].find(entry => entry.slug === film[1]); return item ? http(200, item.html) : http(404);}
  const tm = /api\.themoviedb\.org\/3\/(movie|tv)\/(\d+)/.exec(url);
  return tm && documents.has(tm[1] + '/' + tm[2]) ? http(200, documents.get(tm[1] + '/' + tm[2])) : http(404);
};
globalThis.fetch = fetchImpl;
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-11-11T09:00:00.000Z');"
  + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;"
  + "UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + STAMP + "';";

// ---- the world ----
function world(known = KNOWN) {
  const file = path.join(root, 'w' + Math.random().toString(36).slice(2) + '.sqlite');
  migratedCopy(file);
  const sql = text => {const out = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 26}); if (out.status !== 0) throw new Error(out.stderr);};
  const rows = text => {const out = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8', maxBuffer: 1 << 26}); if (out.status !== 0) throw new Error(out.stderr); return out.stdout.trim() ? JSON.parse(out.stdout) : [];};
  sql(all.slice(0, known).map(i => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${filmId(i)}',2,NULL,'T','${STAMP}');INSERT INTO film_external_id VALUES ('${filmId(i)}','letterboxd','${code(i)}',1,0,NULL);`).join('\n')
    + ['A', 'B'].map(stage => `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','open',1,1,'${STAMP}');`).join('\n'));
  sql(OPEN);
  const created = [], statuses = new Map();
  const faults = {batch: null};
  const env = {
    DB: d1Standin(file, {maxBinds: 100, exprDepth: 100, compoundSelect: 5, onBatch: async statements => {if (faults.batch) await faults.batch(statements);}}),
    LETTERBOXD_ARCHIVE_IMPORT: 'on', TMDB_API_READ_ACCESS_TOKEN: 'fixture-token',
    LETTERBOXD_IMPORT_WORKFLOW: {create: async options => {created.push(options);}, get: async id => ({status: async () => ({status: statuses.get(id) ?? 'running'})})},
  };
  return {file, env, sql, rows, created, statuses, faults};
}
const count = (w, table, where = '1') => w.rows(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n;
// The Workflow step: results are memoized by name, as a replayed instance sees them.
const stepper = (memo = new Map()) => ({memo, sleeps: [], async sleep(name, ms) {this.sleeps.push(ms);}, do: async (name, fn) => {if (!memo.has(name)) memo.set(name, await fn()); return memo.get(name);}});
const dump = w => ['personal_fact', 'personal_floor', 'personal_rating_history', 'personal_viewing', 'letterboxd_film_code'].map(table => JSON.stringify(w.rows(`SELECT * FROM ${table} ORDER BY 1,2`)));
const start = (w, bytes = BYTES, fileName = NAME) => job.startImport(w.env, {fileName, bytes});

// ---- closed until the owner opens it: nothing is stored, started or read by the tick ----
{
  const w = world();
  for (const flag of [undefined, 'off', 'ON', 'true']) {
    w.env.LETTERBOXD_ARCHIVE_IMPORT = flag;
    assert.deepEqual(await start(w), {status: 503, body: {error: 'import_closed'}});
    assert.equal(await job.ensureImport({...w.env, DB: {prepare() {throw new Error('no read while closed');}}}), 'disabled');
  }
  assert.deepEqual([count(w, 'letterboxd_import_job'), w.created.length], [0, 0]);
}

// ---- the route: owner credentials, one active job, plain refusals ----
const URL_ = 'https://iptv.example/api/admin/letterboxd-archive/import';
const headers = {'Cf-Access-Jwt-Assertion': 'x.y.z', Origin: 'https://iptv.example', 'X-IPTV-Admin-Action': 'letterboxd_archive_apply'};
async function post(w, {bytes = BYTES, name = NAME, extra = {}} = {}) {
  const form = new FormData();
  form.set('archive', new Blob([bytes], {type: 'application/zip'}), name);
  const sent = new Response(form);
  const body = new Uint8Array(await sent.arrayBuffer());
  const response = await worker.fetch(new Request(URL_, {method: 'POST', headers: {...headers, 'Content-Type': sent.headers.get('Content-Type'), 'Content-Length': String(body.length), ...extra}, body}), {...w.env, BUCKET: {get: async () => null, put: async () => null}}, {waitUntil() {}});
  return {status: response.status, body: await response.json()};
}
const get = async (w, more = {}) => {
  const {Origin, ...browser} = headers;
  const response = await worker.fetch(new Request(URL_, {headers: {...browser, ...more}}), {...w.env, BUCKET: {get: async () => null, put: async () => null}}, {waitUntil() {}});
  return {status: response.status, body: await response.json()};
};

const w = world();
assert.equal((await post(w, {extra: {Origin: 'https://evil.example'}})).status, 403);
assert.equal((await post(w, {extra: {'X-IPTV-Admin-Action': 'x'}})).status, 403);
assert.equal((await get(w, {Origin: 'https://evil.example'})).status, 403);
// The upload gate (AIR-1081 moved it here): type, length, size, and one upload at a time.
assert.deepEqual(await post(w, {extra: {'Content-Type': 'application/zip'}}), {status: 415, body: {error: 'unsupported_media_type'}});
assert.deepEqual(await post(w, {extra: {'Content-Length': ''}}), {status: 411, body: {error: 'length_required'}});
assert.deepEqual(await post(w, {extra: {'Content-Length': String(11 * 1024 * 1024)}}), {status: 413, body: {error: 'archive_too_large'}});
{
  let held;
  const body = new ReadableStream({start(controller) {held = controller;}});
  const first = worker.fetch(new Request(URL_, {method: 'POST', headers: {...headers, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': '10'}, body, duplex: 'half'}), {...w.env, BUCKET: {get: async () => null, put: async () => null}}, {waitUntil() {}});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(await post(w), {status: 429, body: {error: 'preview_busy'}});
  held.close();
  assert.equal((await first).status, 400, 'the held upload ends as an invalid form and frees the slot');
}
assert.deepEqual((await get(w)).body, {enabled: true, lastImportedAt: '2026-11-08T13:55:00.000Z', job: null});
assert.deepEqual((await post(w, {name: 'export.zip'})).body, {error: 'export_time_missing', detail: null});
assert.equal((await post(w, {name: 'letterboxd-demo-user-2026-11-01-10-30-utc.zip'})).body.error, 'archive_older');
assert.equal(count(w, 'letterboxd_import_job'), 0, 'a refusal stores nothing');

// ---- what is already stored ----
const put = async (i, value, observedAt, source = 'letterboxd_film_page') => {
  const observation = await PersonalFacts.observe({factKey: filmId(i), fact: 'rating', value, observedAt, source, sourceRef: null});
  await PersonalFacts.writeObservation(w.env, {filmId: filmId(i), kind: 'rating', observation, sourceKey: 'test:' + i});
};
await put(1, 0.5, OLD);      // changed by the archive (rating(1) = 1)
await put(11, 3, OLD);       // film 11 has no row in ratings.csv: removed
await put(22, null, OLD);    // a stored empty rating: confirmed at the export time
await put(34, 5, NEWER);     // newer than the archive: kept
// The RSS read already stored one of the two viewings of film 9.
w.sql(`INSERT INTO personal_viewing VALUES ('${filmId(9)}','viewing:900','viewing_id','900','${day(9)}',1,1,NULL,'[null]','false',NULL,NULL,NULL,'[]','[]','${OLD}','${OLD}',1,1,'${OLD}');`);

const accepted = await post(w);
assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
assert.deepEqual([accepted.body.job.filmsTotal, w.created.length], [FILMS, 1]);
assert.equal((await post(w)).status, 409, 'one job at a time');
assert.equal(count(w, 'letterboxd_import_film'), FILMS);
assert.equal((await get(w)).body.job.state, 'running');

// An interrupted write batch rolls back whole; the instance dies and the tick starts a successor.
const payload = w.created[0].params;
let writes = 0;
w.faults.batch = async statements => {if (statements.some(item => /INSERT INTO personal_viewing/.test(item.text)) && ++writes === 3) throw new Error('D1_ERROR: lost');};
const first = stepper();
await assert.rejects(job.runImport(w.env, payload, first), /lost/);
w.faults.batch = null;
assert.equal(count(w, 'letterboxd_import_film', "state='done'"), 400, 'two chunks of 200 landed, the third did not');
const partial = w.rows('SELECT viewings_added,write_started_at FROM letterboxd_import_job')[0];
assert.ok(partial.viewings_added > 0 && partial.write_started_at);
assert.equal(w.rows('SELECT generated_at FROM letterboxd_import_watermark')[0].generated_at, AT, 'a job that started writing is the last imported one');
assert.equal(await job.ensureImport(w.env), 'fresh');
const later = Date.now() + 600000;
assert.equal(await job.ensureImport(w.env, {now: later}), 'alive', 'a running instance is left alone');
w.statuses.set(payload.jobId + '-0', 'errored');
assert.equal(await job.ensureImport(w.env, {now: later}), 'started');
assert.deepEqual(w.created.at(-1).params, {jobId: payload.jobId, instanceNo: 1});
assert.equal((await job.importStep(w.env, payload)).outcome, 'superseded', 'the dead instance writes nothing');

// The successor finishes; every step runs twice (a result lost after its commit) and nothing is written twice. A small budget forces hand-overs.
const perInstance = [];
let steps = 0;
for (let n = 0; n < 2000; n++) {
  const current = w.created.at(-1).params, before = w.env.DB.calls.statements + w.env.DB.calls.queries;
  const out = await job.runImport(w.env, current, stepper(), {budget: 40});
  perInstance.push(w.env.DB.calls.statements + w.env.DB.calls.queries - before);
  if (out.outcome === 'completed') break;
  assert.equal(out.outcome, 'started');
}
steps = perInstance.length;
assert.ok(steps > 1, 'the budget hands over to a successor');
assert.ok(Math.max(...perInstance) < 100, 'statements per instance: ' + perInstance);

const done = (await get(w)).body.job;
const removedCount = 1;
assert.equal(done.state, 'completed', JSON.stringify(done));
assert.deepEqual(done.newFilms, {total: UNKNOWN, done: UNKNOWN, added: 0});
assert.equal(done.filmsDone, FILMS);
const ratedKnown = all.slice(0, KNOWN).filter(rated).length;
// Films 1 and 34 had a stored rating: one changes, the newer one is kept.
assert.deepEqual([done.counts.ratingsAdded, done.counts.ratingsChanged, done.counts.ratingsRemoved, done.counts.watchedMarked], [ratedKnown - 2, 1, removedCount, KNOWN]);
const viewingsKnown = diaryRows.length - all.slice(KNOWN).reduce((sum, i) => sum + (i % 9 === 0 ? 2 : 1), 0);
assert.equal(done.counts.viewingsAdded, viewingsKnown - 1, 'the viewing the feed stored is not added again');
assert.equal(count(w, 'personal_viewing'), KNOWN + 1);
assert.equal(w.rows('SELECT SUM(viewings) AS n FROM personal_viewing')[0].n, viewingsKnown);
const value = i => w.rows(`SELECT value,observed_at,source FROM personal_fact WHERE film_id='${filmId(i)}' AND kind='rating'`)[0];
assert.deepEqual([value(1).value, value(11).value, value(11).observed_at, value(34).value], [1, null, AT, 5]);
assert.deepEqual(value(22), {value: null, observed_at: AT, source: 'letterboxd_export'}, 'the stored empty rating is confirmed at the export time');
assert.equal(count(w, 'personal_rating_history', `film_id='${filmId(22)}'`), 1, 'a confirmation adds no history');
assert.equal(w.rows(`SELECT prev_value FROM personal_rating_history WHERE film_id='${filmId(11)}' AND value IS NULL`)[0].prev_value, 3, 'a removal keeps the previous value');
assert.equal(count(w, 'letterboxd_import_film'), 0, 'the parsed rows are deleted');
assert.equal(done.unrecognised.filter(row => row.reason === 'film_unavailable').length, UNKNOWN);
assert.ok(done.unrecognised.every(row => /[а-я]/.test(row.message)));
assert.equal(count(w, 'letterboxd_film_code'), KNOWN);
console.log(`letterboxd archive job: ${FILMS} films, ${diaryRows.length} diary rows, ${steps} instances at budget 40, statements per instance ${perInstance.join(',')}, total ${w.rows('SELECT d1_statements AS n FROM letterboxd_import_job')[0].n}`);

// ---- the same archive again changes nothing ----
{
  const before = dump(w);
  assert.equal((await start(w)).status, 202);
  let out;
  for (let n = 0; n < 100 && out?.outcome !== 'completed'; n++) out = await job.runImport(w.env, w.created.at(-1).params, stepper());
  assert.equal(out.outcome, 'completed');
  assert.deepEqual(dump(w), before);
  const summary = (await get(w)).body.job;
  assert.deepEqual(Object.values(summary.counts), [0, 0, 0, 0, 0]);
}

// ---- two codes of one Film with different ratings: listed in plain words, no rating written ----
{
  w.sql(`INSERT INTO film_external_id VALUES ('${filmId(2)}','letterboxd','${code(3)}x',1,0,NULL);`);
  const bytes = new Uint8Array(zipArchive([
    {name: 'watched.csv', data: csv(WATCHED, [base(2)])},
    {name: 'ratings.csv', data: csv(WATCHED + ',Rating', [[...base(2), 1], ['2026-01-05', 'Film twin', 2000, 'https://boxd.it/' + code(3) + 'x', 5]])},
    {name: 'diary.csv', data: csv(WATCHED + ',Rating,Watched Date', [])},
  ]));
  const before = value(2);
  assert.equal((await start(w, bytes, 'letterboxd-demo-user-2026-12-21-10-30-utc.zip')).status, 202);
  await job.runImport(w.env, w.created.at(-1).params, stepper());
  const summary = (await get(w)).body.job;
  assert.deepEqual(summary.unrecognised.map(row => row.reason), ['ratings_disagree', 'ratings_disagree']);
  assert.deepEqual(value(2), before);
  assert.equal((await start(w)).body.error, 'archive_older');
}

// ---- a job that keeps dying ends as failed, and its rows are deleted ----
{
  const x = world();
  assert.equal((await start(x)).status, 202);
  x.sql("UPDATE letterboxd_import_job SET instance_no=200,paused_reason='restarts:60';");
  x.statuses.set(x.created[0].id, 'errored');
  assert.equal(await job.ensureImport(x.env, {now: Date.now() + 600000}), 'failed');
  assert.deepEqual(x.rows('SELECT state,failure_code,phase FROM letterboxd_import_job'), [{state: 'failed', failure_code: 'restarts_exhausted', phase: 'done:0'}]);
  assert.equal(count(x, 'letterboxd_import_film'), 0);
}
// ======== AIR-1079: the films not in the catalog ========
const small = codes => new Uint8Array(zipArchive([
  {name: 'watched.csv', data: csv(WATCHED, codes.map(([lid]) => ['2026-01-05', 'Film ' + lid, 2000, 'https://boxd.it/' + lid]))},
  {name: 'ratings.csv', data: csv(WATCHED + ',Rating', codes.filter(([, value]) => value !== null).map(([lid, value]) => ['2026-01-05', 'Film ' + lid, 2000, 'https://boxd.it/' + lid, value]))},
  {name: 'diary.csv', data: csv(WATCHED + ',Rating,Rewatch,Tags,Watched Date', codes.map(([lid], n) => ['2026-01-06', 'Film ' + lid, 2000, 'https://boxd.it/e' + n, '', '', '', '2026-03-04']))},
]));
const LATER = 'letterboxd-demo-user-2026-12-22-10-30-utc.zip';
const summaryOf = async w => (await job.readImportStatus(w.env)).job;
const stepOnce = async (w, more = {}) => job.importStep(w.env, w.created.at(-1).params, {fetchImpl, ...more});
const runToEnd = async (w, step = stepper()) => job.runImport(w.env, w.created.at(-1).params, step, {fetchImpl});
const films = w => w.rows('SELECT COUNT(*) AS n FROM film')[0].n;

// ---- success, TV, ambiguity, unproven, contested; watched without a rating; a repeat mints nothing ----
{
  const w = world(3);
  add('Ab1', '700001'); add('Ab2', '700002'); add('Tv1', '800001', {type: 'tv'}); add('Nob', '700009', {html: '<html><head></head><body class="film"></body></html>'});
  add('Two', '700001', {title: 'Film Ab1'});   // names the movie another code holds: ambiguous
  add('Con', '700003');
  w.sql(`INSERT INTO film_external_id VALUES ('${filmId(1)}','letterboxd','Con',0,0,NULL);`);
  const before = films(w);
  calls.length = 0;
  const bytes = small([['Ab1', 4.5], ['Ab2', null], ['Con', 3], ['Nob', 2], ['Tv1', 5], ['Two', 1]]);
  assert.equal((await start(w, bytes)).status, 202);
  const step = stepper();
  assert.equal((await runToEnd(w, step)).outcome, 'completed');
  const done = await summaryOf(w);
  assert.deepEqual(done.newFilms, {total: 5, done: 5, added: 3}, JSON.stringify(done));
  assert.equal(done.filmsDone, 6);
  assert.deepEqual(done.unrecognised.map(row => [row.name, row.reason]).sort(), [['Film Con', 'identity_contested'], ['Film Nob', 'identity_unproven'], ['Film Two', 'identity_ambiguous']]);
  assert.ok(!calls.some(url => url.endsWith('/Con')), 'a contested code is not a new film: nothing is asked about it');
  assert.equal(films(w), before + 3);
  assert.deepEqual(w.rows("SELECT code,film_id FROM letterboxd_film_code ORDER BY code"), [{code: 'Ab1', film_id: 'film:tmdb:700001'}, {code: 'Ab2', film_id: 'film:tmdb:700002'}, {code: 'Tv1', film_id: 'film:tmdb_tv:800001'}]);
  const facts = id => w.rows(`SELECT kind,value FROM personal_fact WHERE film_id='${id}' ORDER BY kind`).map(row => [row.kind, row.value]);
  assert.deepEqual(facts('film:tmdb:700001'), [['rating', 4.5], ['watched', 1]]);
  assert.deepEqual(facts('film:tmdb:700002'), [['watched', 1]], 'watched without a rating');
  assert.deepEqual(facts('film:tmdb_tv:800001'), [['rating', 5], ['watched', 1]]);
  assert.equal(count(w, 'personal_viewing'), 3);
  assert.deepEqual(step.sleeps.filter(ms => ms === job.PACE_MS).length, 5, 'one pause after each film that was asked about');
  calls.length = 0;
  assert.equal((await start(w, bytes, LATER)).status, 202);
  await runToEnd(w);
  assert.equal(films(w), before + 3, 'a repeat mints no second Film');
  assert.ok(!calls.some(url => /Ab1|Ab2|Tv1/.test(url)), 'an admitted film is not checked again');
  assert.equal(count(w, 'personal_viewing'), 3);
}

// ---- the page's own TMDB link is trusted (ADR 0277 Amendment 1); a refusal logs its specific reason ----
{
  const w = world(0);
  add('Sp1', '700201'); add('Sp2', '800201', {type: 'tv'}); add('Sp3', '700203');
  documents.set('movie/700201', JSON.stringify({id: 700201, title: 'Film Sp1: The Subtitle', original_title: 'Another spelling', release_date: '1983-05-01'}));
  documents.set('tv/800201', JSON.stringify({id: 800201, name: 'Another Name', original_name: 'Another Name', first_air_date: '1990-05-01'}));
  documents.set('movie/700203', JSON.stringify({id: 9, title: 'Film Sp3', release_date: '2000-05-01'}));
  const logged = [], log = console.log;
  console.log = line => {logged.push(String(line));};
  try {
    assert.equal((await start(w, small([['Sp1', 4], ['Sp2', 3], ['Sp3', 2]]))).status, 202);
    await runToEnd(w);
  } finally {console.log = log;}
  const done = await summaryOf(w);
  assert.deepEqual(done.newFilms, {total: 3, done: 3, added: 2}, JSON.stringify(done));
  assert.deepEqual(done.unrecognised.map(row => [row.name, row.reason]), [['Film Sp3', 'identity_unproven']]);
  const refusal = logged.filter(line => line.includes('"outcome":"refused"')).map(line => JSON.parse(line));
  assert.deepEqual(refusal.map(row => [row.code, row.reason, row.tmdb]), [['Sp3', 'detail_id_mismatch', '700203']]);
}

// ---- a series published as `movie` is admitted by its own TMDB button (ADR 0277 Amendment 2); each listed film says why and where to look ----
{
  const w = world(0);
  // The page of `add`, with its body replaced.
  const listed = (lid, tmdb, body, type = 'movie') => {
    add(lid, tmdb, {type});
    const item = site.get(lid);
    item.html = item.html.replace(/<body[^]*$/, '<body class="film" data-tmdb-type="movie"' + body + '</body></html>');
  };
  listed('Se1', '800301', ' data-tmdb-id="22211"><a href="https://www.themoviedb.org/tv/800301/" data-track-action="TMDB">TMDB</a>', 'tv');
  listed('No1', '700301', '>');
  listed('Du1', '700302', ' data-tmdb-id="700302"><a href="https://www.themoviedb.org/movie/5/" data-track-action="TMDB">TMDB</a>');
  assert.equal((await start(w, small([['Du1', 2], ['No1', 3], ['Se1', 4]]))).status, 202);
  await runToEnd(w);
  const done = await summaryOf(w);
  assert.deepEqual(w.rows('SELECT code,film_id FROM letterboxd_film_code'), [{code: 'Se1', film_id: 'film:tmdb_tv:800301'}]);
  assert.equal(w.rows("SELECT COUNT(*) AS n FROM film_external_id WHERE value='22211'")[0].n, 0, 'the contradicting data id is never used');
  assert.deepEqual(done.unrecognised.map(row => [row.name, row.reason, row.message, row.url]), [
    ['Film No1', 'identity_unproven', job.DETAIL_TEXT.no_tmdb_link, 'https://boxd.it/No1'],
    ['Film Du1', 'identity_unproven', job.DETAIL_TEXT.page_unreadable, 'https://boxd.it/Du1']]);
  assert.deepEqual(w.rows('SELECT reason FROM letterboxd_import_unrecognised ORDER BY code').map(row => row.reason), ['identity_unproven:page_unreadable', 'identity_unproven:no_tmdb_link']);
  // A row stored before the specific reason was kept still reads, with the coarse words.
  w.sql("UPDATE letterboxd_import_unrecognised SET reason='identity_unproven' WHERE code='Du1';");
  assert.equal((await summaryOf(w)).unrecognised.find(row => row.name === 'Film Du1').message, job.REASON_TEXT.identity_unproven);
}

// ---- a challenge pauses the job, the tick resumes it by itself; closing the flag stops the next step ----
{
  const w = world(0);
  add('Pa1', '700101'); add('Pa2', '700102');
  assert.equal((await start(w, small([['Pa1', 4], ['Pa2', 3]]))).status, 202);
  hook = url => url.includes('boxd.it/Pa1') ? http(403, '', {'cf-mitigated': 'challenge'}) : null;
  assert.equal((await runToEnd(w)).outcome, 'paused');
  let state = await summaryOf(w);
  assert.deepEqual([state.state, state.phase, state.pausedReason, state.newFilms.done, state.unrecognised.length], ['paused', 'admit', 'challenge', 0, 0]);
  assert.equal((await start(w)).status, 409, 'a paused job is still the active one');
  assert.equal(await job.ensureImport(w.env), 'paused');
  hook = null;
  assert.equal(await job.ensureImport(w.env, {now: Date.parse(state.resumeAfter) + 1000}), 'started');
  // closed: the step of the running job reads and writes nothing
  w.env.LETTERBOXD_ARCHIVE_IMPORT = 'off';
  const before = JSON.stringify(w.rows('SELECT * FROM letterboxd_import_job'));
  calls.length = 0;
  assert.deepEqual(await stepOnce(w), {done: true, outcome: 'closed', statements: 0});
  assert.deepEqual([JSON.stringify(w.rows('SELECT * FROM letterboxd_import_job')), calls.length], [before, 0]);
  w.env.LETTERBOXD_ARCHIVE_IMPORT = 'on';
  // the shared cooldown of the RSS and Watchlist reads holds the job too, without a request
  w.sql("INSERT OR REPLACE INTO upstream_coordination (id,mode,revision,updated_at) VALUES (1,'enforce',1,0);INSERT OR REPLACE INTO upstream_cooldown (scope,until_at,reason,retry_after_s,set_by,updated_at) VALUES ('letterboxd'," + (Date.now() + 3600000) + ",'rate_limited',NULL,'rss',0);");
  calls.length = 0;
  assert.equal((await runToEnd(w)).outcome, 'paused');
  state = await summaryOf(w);
  assert.deepEqual([state.pausedReason, calls.length], ['upstream_cooldown', 0]);
  assert.ok(Date.parse(state.resumeAfter) > Date.now() + 3000000);
  w.sql("UPDATE upstream_coordination SET mode='off';");
  // TMDB unavailable waits as well
  hook = url => url.includes('themoviedb') ? http(503) : null;
  assert.equal(await job.ensureImport(w.env, {now: Date.parse((await summaryOf(w)).resumeAfter) + 1000}), 'started');
  assert.equal((await runToEnd(w)).outcome, 'paused');
  assert.deepEqual([(await summaryOf(w)).pausedReason, (await summaryOf(w)).unrecognised], ['upstream_5xx', []]);
  hook = null;
  assert.equal(await job.ensureImport(w.env, {now: Date.parse((await summaryOf(w)).resumeAfter) + 1000}), 'started');
  assert.equal((await runToEnd(w)).outcome, 'completed');
  state = await summaryOf(w);
  assert.deepEqual([state.newFilms.added + state.unrecognised.length, state.pausedReason], [2, null], JSON.stringify(state));
}

// ---- the claim of a code moved to another Film between two imports: no second row with the same key ----
{
  const w = world(2);
  const bytes = small([[code(0), 4]]);
  assert.equal((await start(w, bytes)).status, 202);
  await runToEnd(w);
  w.sql(`DELETE FROM film_external_id WHERE value='${code(0)}';DELETE FROM film_external_id WHERE film_id='${filmId(1)}';INSERT INTO film_external_id VALUES ('${filmId(1)}','letterboxd','${code(0)}',1,0,NULL);`);
  assert.equal((await start(w, bytes, LATER)).status, 202);
  assert.equal((await runToEnd(w)).outcome, 'completed');
  assert.deepEqual(w.rows('SELECT film_id,viewing_key FROM personal_viewing'), [{film_id: filmId(0), viewing_key: 'day:code:' + code(0) + '|2026-03-04'}]);
  const done = await summaryOf(w);
  assert.deepEqual([done.counts.viewingsAdded, done.unrecognised.map(row => row.reason)], [0, ['viewing_on_other_film']]);
}

// ---- a feed viewing stored between the read and the write of a chunk refuses the chunk; the retry counts it once ----
{
  const w = world(1);
  assert.equal((await start(w, small([[code(0), 4]]))).status, 202);
  await stepOnce(w);
  let raced = false;
  w.faults.batch = async statements => {
    if (raced || !statements.some(item => /INSERT INTO personal_viewing/.test(item.text))) return;
    raced = true;
    w.sql(`INSERT INTO personal_viewing VALUES ('${filmId(0)}','viewing:901','viewing_id','901','2026-03-04',1,1,NULL,'[null]','false',NULL,NULL,NULL,'[]','[]','${OLD}','${OLD}',1,1,'${OLD}');`);
  };
  await assert.rejects(stepOnce(w), /CHECK constraint failed/);
  w.faults.batch = null;
  assert.equal((await runToEnd(w)).outcome, 'completed');
  assert.equal(w.rows('SELECT SUM(viewings) AS n FROM personal_viewing')[0].n, 1);
}
// ---- the pause between two films holds across an instance hand-over ----
{
  const w = world(0);
  add('Ho1', '700301'); add('Ho2', '700302'); add('Ho3', '700303');
  assert.equal((await start(w, small([['Ho1', 4], ['Ho2', 3], ['Ho3', 2]]))).status, 202);
  const trace = [];
  hook = url => {if (url.includes('boxd.it')) trace.push('ask'); return null;};
  for (let n = 0; n < 50 && (await summaryOf(w)).state !== 'completed'; n++) {
    const step = stepper();
    step.sleep = async () => trace.push('sleep');
    await job.runImport(w.env, w.created.at(-1).params, step, {fetchImpl, budget: 1});
  }
  hook = null;
  assert.ok(w.created.length > 3);
  assert.deepEqual(trace, ['ask', 'sleep', 'ask', 'sleep', 'ask', 'sleep']);
}

// ---- failing films never hold the others: listed once a source answered since, or after an hour; an outage lists nothing before that; a refused token pauses ----
const resume = async w => {
  assert.equal(await job.ensureImport(w.env, {now: Date.parse((await summaryOf(w)).resumeAfter) + 1000}), 'started');
  let out = 'started';
  for (let n = 0; n < 20 && out === 'started'; n++) out = (await runToEnd(w)).outcome;
  return out;
};
const failures = w => w.rows('SELECT code,attempts FROM letterboxd_import_film WHERE attempts>0 ORDER BY code').map(row => [row.code, row.attempts]);
const firstFailedAgo = (w, ms) => w.sql("UPDATE letterboxd_import_film SET identity_json=json_set(identity_json,'$.firstAt','" + new Date(Date.now() - ms).toISOString() + "') WHERE identity_json IS NOT NULL;");
const drive = async (w, turns) => {
  let outcome = (await runToEnd(w)).outcome;
  for (let n = 0; n < turns && outcome === 'paused'; n++) outcome = await resume(w);
  return outcome;
};
const job5 = async (codes, base) => {
  const w = world(0);
  codes.forEach((lid, n) => add(lid, String(base + n)));
  assert.equal((await start(w, small(codes.map(lid => [lid, 3])))).status, 202);
  return w;
};
const listedNames = async w => (await summaryOf(w)).unrecognised.map(row => row.name).sort();
for (const [name, fail] of [['tmdb 5xx', () => http(503)], ['tmdb timeout', () => {throw Object.assign(new Error('t'), {name: 'TimeoutError'});}], ['letterboxd 5xx', () => http(502)]]) {
  const tmdb = name.startsWith('tmdb');
  // broken films sorted first: the healthy ones are asked, then the broken ones are listed
  const codes = ['Br1', 'Br2', 'Br3', 'Br4', 'Br5'];
  const w = await job5(codes, 700401);
  hook = url => (tmdb ? /\/movie\/70040[123]\?/.test(url) : /boxd\.it\/Br[123]$/.test(url)) ? fail() : null;
  assert.equal(await drive(w, 30), 'completed', name);
  assert.deepEqual([(await summaryOf(w)).newFilms.added, await listedNames(w)], [2, ['Film Br1', 'Film Br2', 'Film Br3']], name);
  // sorted last: nothing answers after their first failure, so they wait out the hour, rotating, and are then listed
  const last = await job5(codes, 700411);
  hook = url => (tmdb ? /\/movie\/70041[345]\?/.test(url) : /boxd\.it\/Br[345]$/.test(url)) ? fail() : null;
  assert.equal(await drive(last, 11), 'paused', name);
  assert.deepEqual(failures(last), [['Br3', 4], ['Br4', 4], ['Br5', 4]], name + ': the failing films take turns');
  assert.equal(job.FILM_GIVE_UP_MS, 3600000);
  firstFailedAgo(last, job.FILM_GIVE_UP_MS - 60000);
  assert.equal(await resume(last), 'paused', name + ': not listed before the hour');
  firstFailedAgo(last, job.FILM_GIVE_UP_MS);
  let outcome = 'paused';
  for (let n = 0; n < 10 && outcome === 'paused'; n++) outcome = await resume(last);
  assert.equal(outcome, 'completed', name);
  assert.deepEqual([(await summaryOf(last)).newFilms.added, await listedNames(last)], [2, ['Film Br3', 'Film Br4', 'Film Br5']], name);
  hook = null;
}
{
  const w = await job5(['Ou1', 'Ou2', 'Ou3', 'Ou4', 'Ou5'], 700501);
  hook = url => url.includes('themoviedb') ? http(503) : null;
  assert.equal(await drive(w, 24), 'paused');
  assert.deepEqual([await listedNames(w), (await summaryOf(w)).pausedReason, failures(w).map(([, n]) => n)], [[], 'upstream_5xx', [5, 5, 5, 5, 5]]);
  const before = failures(w);
  hook = url => url.includes('themoviedb') ? http(401) : null;
  for (let n = 0; n < 4; n++) assert.equal(await resume(w), 'paused');
  assert.deepEqual([await listedNames(w), (await summaryOf(w)).pausedReason, failures(w)], [[], 'tmdb_unavailable', before]);
  hook = null;
  assert.equal(await resume(w), 'completed');
  assert.deepEqual([(await summaryOf(w)).newFilms.added, await listedNames(w)], [5, []]);
}
// a film found through a claim is no answer of a source
{
  const w = world(1);
  add('Cl1', '700601'); add('Cl2', '700602');
  assert.equal((await start(w, small([['Cl1', 3], ['Cl2', 3]]))).status, 202);
  hook = url => url.includes('/movie/700601') ? http(503) : null;
  await stepOnce(w); await stepOnce(w);
  w.sql(`DELETE FROM film_external_id WHERE film_id='${filmId(0)}' AND scheme='letterboxd';INSERT INTO film_external_id VALUES ('${filmId(0)}','letterboxd','Cl2',1,0,NULL);`);
  assert.equal(await job.ensureImport(w.env, {now: Date.parse((await summaryOf(w)).resumeAfter) + 1000}), 'started');
  await stepOnce(w);
  assert.equal(w.rows("SELECT film_id FROM letterboxd_import_film WHERE code='Cl2'")[0].film_id, filmId(0), 'found through the claim');
  assert.equal(w.rows("SELECT json_extract(identity_json,'$.answered') AS n FROM letterboxd_import_film WHERE code='Cl1'")[0].n, 0);
  hook = null;
}

// ---- a job that fails keeps how far it got ----
{
  const w = world(2);
  add('Fa1', '700201');
  assert.equal((await start(w, small([[code(0), 4], ['Fa1', 3]]))).status, 202);
  await stepOnce(w); await stepOnce(w);
  w.sql("UPDATE letterboxd_import_job SET paused_reason='restarts:60';");
  w.statuses.set(w.created.at(-1).id, 'errored');
  assert.equal(await job.ensureImport(w.env, {now: Date.now() + 600000}), 'failed');
  const done = await summaryOf(w);
  assert.deepEqual([done.state, done.phase, done.filmsTotal, done.filmsDone], ['failed', 'done', 2, 1], JSON.stringify(done));
}
// ---- AIR-1224: a Film the archive no longer holds loses its rating, watched mark and viewings; anything the archive could still hold keeps them ----
const EARLIER = '2026-12-01T00:00:00.000Z';
const mark = (w, id, {rating = 4, watched = true, viewing = true, at = EARLIER, lid = null} = {}) => {
  const fact = (kind, value) => `INSERT INTO personal_fact VALUES ('${id}','${kind}',${value},'${at}','letterboxd_diary',NULL,'test',NULL,'${'a'.repeat(64)}',NULL,1,'${at}');`;
  w.sql((rating === null ? '' : fact('rating', rating)) + (watched ? fact('watched', 1) : '')
    + (viewing ? `INSERT INTO personal_viewing VALUES ('${id}','viewing:${id.length}${Math.floor(Math.random() * 1e9)}','viewing_id','1','2026-11-30',1,1,4,'[4]','false',NULL,NULL,${lid ? `'${lid}'` : 'NULL'},'[]','[]','${at}','${at}',1,1,'${at}');` : ''));
};
const extra = (w, id, {lid = null, tmdb = null, title = 'T', year = 2000} = {}) => w.sql(`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'${title}','${STAMP}');`
  + `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('${id}',1,${year},'[]','{}','${STAMP}');`
  + (lid ? `INSERT INTO film_external_id VALUES ('${id}','letterboxd','${lid}',1,0,NULL);` : '') + (tmdb ? `INSERT INTO film_external_id VALUES ('${id}','tmdb','${tmdb}',1,0,NULL);` : ''));
const holds = (w, id) => [w.rows(`SELECT value FROM personal_fact WHERE film_id='${id}' AND kind='rating'`)[0]?.value ?? null, w.rows(`SELECT value FROM personal_fact WHERE film_id='${id}' AND kind='watched'`)[0]?.value ?? null, count(w, 'personal_viewing', `film_id='${id}'`)];
const KEPT = [4, 1, 1], CLEARED = [null, 0, 0];
{
  const w = world(3);
  extra(w, 'film:gone', {lid: 'Gone', title: 'White Noise', year: 2004});
  extra(w, 'film:after', {lid: 'Aftr'});                 // marked after the export: the feed
  extra(w, 'film:named', {lid: 'Named', title: 'Film Nob'});  // an entry nobody recognised has its name and year
  extra(w, 'film:linked', {lid: 'Link', tmdb: '700001'});     // an entry nobody recognised leads to its TMDB id
  extra(w, 'film:bare', {tmdb: '5'});                     // no Letterboxd code, the year of an unrecognised entry
  extra(w, 'film:bareold', {tmdb: '6', year: 1970});      // no Letterboxd code, no unrecognised entry of that time
  extra(w, 'film:contested', {});
  extra(w, 'film:diary', {lid: 'Old1'});                  // its viewing names a code of the archive
  w.sql("INSERT INTO film_external_id VALUES ('film:contested','letterboxd','Con',0,0,NULL);");
  for (const id of ['film:gone', 'film:named', 'film:linked', 'film:bare', 'film:bareold', 'film:contested', filmId(0)]) mark(w, id);
  mark(w, 'film:diary', {lid: code(0)});
  mark(w, 'film:after', {at: '2026-12-21T00:00:00.000Z'});
  add('Nob', '700009', {html: '<html><head></head><body class="film"></body></html>'});
  add('Ab1', '700001'); add('Two', '700001', {title: 'Film Ab1'});
  const bytes = small([[code(0), 4], ['Ab1', 4], ['Con', 3], ['Nob', 2], ['Two', 1]]);
  assert.equal((await FilmRemovalOwner.previewFilmRemoval(w.env, 'film:gone')).result, 'refused');
  assert.equal((await start(w, bytes)).status, 202);
  await stepOnce(w); await stepOnce(w);
  assert.deepEqual(holds(w, 'film:gone'), KEPT, 'nothing is removed before every film of the archive is dealt with');
  assert.equal((await runToEnd(w)).outcome, 'completed');
  assert.deepEqual(holds(w, 'film:gone'), CLEARED);
  assert.deepEqual(holds(w, 'film:bareold'), CLEARED, 'a mark made on the site goes too');
  for (const id of ['film:after', 'film:named', 'film:linked', 'film:bare', 'film:contested', 'film:diary']) assert.deepEqual(holds(w, id), KEPT, id);
  assert.equal(w.rows("SELECT prev_value FROM personal_rating_history WHERE film_id='film:gone' AND value IS NULL")[0].prev_value, 4, 'the history keeps the previous value');
  const prior = JSON.parse(w.rows("SELECT file FROM letterboxd_import_unrecognised WHERE item_key='marks:film:gone'")[0].file);
  assert.deepEqual([prior.rating, prior.watched, prior.viewings.length, prior.viewings[0].watched_date], [4, true, 1, '2026-11-30']);
  const done = await summaryOf(w);
  assert.deepEqual(done.marksRemoved.find(item => item.name === 'White Noise'), {name: 'White Noise', year: 2004, url: 'https://boxd.it/Gone', rating: 4, watched: true, viewings: 1});
  assert.equal(done.marksRemoved.length, 2);
  assert.equal(done.marksKept.length, 3);
  assert.equal(done.counts.ratingsRemoved, 2);
  assert.ok(done.unrecognised.every(row => !row.reason.startsWith('marks_')));
  assert.equal((await FilmRemovalOwner.previewFilmRemoval(w.env, 'film:gone')).result, 'ready', '«Убрать из каталога» works');
}
// More than one chunk, a lost write, and the same archive again.
{
  const w = world(1);
  const ids = Array.from({length: 250}, (_, i) => 'film:x' + i);
  w.sql(ids.map((id, i) => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'T','${STAMP}');INSERT INTO film_external_id VALUES ('${id}','letterboxd','x${i}',1,0,NULL);INSERT INTO personal_fact VALUES ('${id}','watched',1,'${EARLIER}','owner',NULL,'test',NULL,'${'b'.repeat(64)}',NULL,1,'${EARLIER}');`).join(''));
  // Marks learned after the export: counted as marked Films, never removed.
  w.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4900) INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) SELECT 'film:new'||i,2,NULL,'N','${STAMP}' FROM n;`);
  w.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4900) INSERT INTO personal_fact SELECT 'film:new'||i,'watched',1,'2026-12-21T00:00:00.000Z','owner',NULL,'test',NULL,'${'c'.repeat(64)}',NULL,1,'2026-12-21T00:00:00.000Z' FROM n;`);
  const bytes = small([[code(0), 4]]);
  assert.equal((await start(w, bytes)).status, 202);
  let lost = 0;
  w.faults.batch = async statements => {if (statements.some(item => /DELETE FROM personal_viewing/.test(item.text)) && ++lost === 2) throw new Error('D1_ERROR: lost');};
  const memo = stepper();
  await assert.rejects(runToEnd(w, memo), /lost/);
  w.faults.batch = null;
  assert.equal((await summaryOf(w)).marksRemoved.length, 100, 'what the first chunk removed is shown before the job ends, and after it fails');
  assert.equal((await runToEnd(w, memo)).outcome, 'completed');
  assert.equal(count(w, 'personal_fact', "film_id LIKE 'film:x%' AND value=1"), 0);
  assert.equal((await summaryOf(w)).marksRemoved.length, 250);
  assert.equal((await start(w, bytes, LATER)).status, 202);
  await runToEnd(w);
  assert.equal((await summaryOf(w)).marksRemoved, undefined);
}
// An archive that cannot prove absence removes nothing: a watched row that cannot be read, or none at all.
for (const [watched, why] of [[[base(0), ['2026-01-05', 'Broken', 2000, 'x']], 'unreadable_rows'], [[], 'no_watched']]) {
  const w = world(2);
  mark(w, filmId(1));
  const bytes = new Uint8Array(zipArchive([{name: 'watched.csv', data: csv(WATCHED, watched)}, {name: 'ratings.csv', data: csv(WATCHED + ',Rating', [[...base(0), 4]])}, {name: 'diary.csv', data: csv(WATCHED + ',Rating,Rewatch,Tags,Watched Date', [])}]));
  assert.equal((await start(w, bytes)).status, 202);
  assert.equal((await runToEnd(w)).outcome, 'completed');
  assert.deepEqual(holds(w, filmId(1)), KEPT);
  assert.equal((await summaryOf(w)).marksUnchecked, why);
}
// Too many Films missing, or the export of another account: nothing is removed. The watermark moves all the same.
for (const [absent, account, why] of [[51, null, 'too_many'], [50, null, undefined], [1, 'someone-else', 'account'], [1, 'Demo-User', undefined]]) {
  const w = world(1);
  if (account) w.env.LETTERBOXD_USERNAME = account;
  for (let i = 0; i < absent; i++) {extra(w, 'film:y' + i, {lid: 'y' + i}); mark(w, 'film:y' + i, {viewing: false});}
  assert.equal((await start(w, small([['Zz9', 4]]))).status, 202);
  add('Zz9', '700900', {html: '<html><head></head><body class="film"></body></html>'});
  assert.equal((await runToEnd(w)).outcome, 'completed');
  const done = await summaryOf(w);
  assert.equal(done.marksUnchecked, why, absent + ' ' + account);
  assert.deepEqual(holds(w, 'film:y0'), why ? [4, 1, 0] : [null, 0, 0]);
  if (why === 'too_many') assert.equal(done.marksUncheckedCount, 51);
  assert.equal(w.rows('SELECT generated_at FROM letterboxd_import_watermark')[0].generated_at, '2026-12-20T10:30:00.000Z');
}
console.log('letterboxd archive job: ok');
