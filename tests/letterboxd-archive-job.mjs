// AIR-1078 (ADR 0292 sections 3 to 5): the import job run as the BUILT Worker bundle holds it, on the real migration chain (SQLite D1 stand-in) with a synthetic archive of
// production size. No real title, code or rating; no request leaves the process.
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
fs.writeFileSync(path.join(root, 'index.js'), fs.readFileSync(bundle.index, 'utf8') + '\nexport {LetterboxdArchiveJob, PersonalFacts};\n');
const {default: worker, LetterboxdArchiveJob: job, PersonalFacts} = await import(pathToFileURL(path.join(root, 'index.js')).href);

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

// ---- the world ----
function world() {
  const file = path.join(root, 'w' + Math.random().toString(36).slice(2) + '.sqlite');
  migratedCopy(file);
  const sql = text => {const out = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 26}); if (out.status !== 0) throw new Error(out.stderr);};
  const rows = text => {const out = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8', maxBuffer: 1 << 26}); if (out.status !== 0) throw new Error(out.stderr); return out.stdout.trim() ? JSON.parse(out.stdout) : [];};
  sql(all.slice(0, KNOWN).map(i => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${filmId(i)}',2,NULL,'T','${STAMP}');INSERT INTO film_external_id VALUES ('${filmId(i)}','letterboxd','${code(i)}',1,0,NULL);`).join('\n')
    + ['A', 'B'].map(stage => `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','open',1,1,'${STAMP}');`).join('\n'));
  const created = [], statuses = new Map();
  const faults = {batch: null};
  const env = {
    DB: d1Standin(file, {maxBinds: 100, exprDepth: 100, compoundSelect: 5, onBatch: async statements => {if (faults.batch) await faults.batch(statements);}}),
    LETTERBOXD_ARCHIVE_IMPORT: 'on',
    LETTERBOXD_IMPORT_WORKFLOW: {create: async options => {created.push(options);}, get: async id => ({status: async () => ({status: statuses.get(id) ?? 'running'})})},
  };
  return {file, env, sql, rows, created, statuses, faults};
}
const count = (w, table, where = '1') => w.rows(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n;
// The Workflow step: results are memoized by name, as a replayed instance sees them.
const stepper = (memo = new Map()) => ({memo, do: async (name, fn) => {if (!memo.has(name)) memo.set(name, await fn()); return memo.get(name);}});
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
for (let n = 0; n < 20; n++) {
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
assert.deepEqual(done.newFilms, {total: UNKNOWN, added: 0});
assert.equal(done.filmsDone, KNOWN);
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
assert.equal(done.unrecognised.filter(row => row.reason === 'not_in_catalog').length, UNKNOWN);
assert.ok(done.unrecognised.every(row => /[а-я]/.test(row.message)));
assert.equal(count(w, 'letterboxd_film_code'), KNOWN);
console.log(`letterboxd archive job: ${FILMS} films, ${diaryRows.length} diary rows, ${steps} instances at budget 40, statements per instance ${perInstance.join(',')}, total ${w.rows('SELECT d1_statements AS n FROM letterboxd_import_job')[0].n}`);

// ---- the same archive again changes nothing ----
{
  const before = dump(w);
  assert.equal((await start(w)).status, 202);
  const again = w.created.at(-1).params;
  const out = await job.runImport(w.env, again, stepper());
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
  x.sql("UPDATE letterboxd_import_job SET instance_no=59;");
  x.statuses.set(x.created[0].id, 'errored');
  assert.equal(await job.ensureImport(x.env, {now: Date.now() + 600000}), 'failed');
  assert.deepEqual(x.rows('SELECT state,failure_code FROM letterboxd_import_job'), [{state: 'failed', failure_code: 'restarts_exhausted'}]);
  assert.equal(count(x, 'letterboxd_import_film'), 0);
}
console.log('letterboxd archive job: ok');
