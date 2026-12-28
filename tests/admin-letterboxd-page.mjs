// The /admin/letterboxd page (ADR 0292 section 1): its bundle runs against a DOM stand-in and its requests go to the BUILT Worker's import route on the real
// migration chain. Covers the three screens, the closed flag, a plain sentence for every code the route can answer, and that nothing is kept in the browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {bundleAdmin} from '../src/admin/bundle.js';
import {workerBundle} from './worker-bundle.mjs';
import {zipArchive} from './fixtures/letterboxd-archive.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';

const html = fs.readFileSync('public/admin-letterboxd.html', 'utf8');
const page = fs.readFileSync('public/admin-letterboxd.js', 'utf8');
const client = fs.readFileSync('src/admin/letterboxd-import-client.js', 'utf8');
const view = fs.readFileSync('src/admin/letterboxd-import-view.js', 'utf8');
const bundle = bundleAdmin([client, view, page]);
const build = fs.readFileSync('build.mjs', 'utf8');

// ---- static boundary ----
for (const id of ['import-loading', 'import-pick', 'import-form', 'import-file', 'import-choose', 'import-submit', 'import-file-name', 'import-last', 'import-error', 'import-job']) assert.match(html, new RegExp('id="' + id + '"'), id);
assert.match(html, /<h1>Импорт из Letterboxd<\/h1>/);
assert.match(html, /Скачай архив: Letterboxd → Settings → Data → Export your data/);
assert.match(html, /accept="\.zip,application\/zip"/);
assert.doesNotMatch(html, /\/api\/|fetch\(|Предпросмотр|партия|R2|UTC/i);
assert.doesNotMatch(bundle, /localStorage|sessionStorage|indexedDB|caches\.|document\.cookie|Authorization|Bearer|history\.(push|replace)State|Cf-Access|\/preview|\/apply|identity-step/);
assert.equal((bundle.match(/\bfetch\(/g) || []).length, 1, 'one request site');
for (const file of ['letterboxd-import-client.js', 'letterboxd-import-view.js']) assert.ok(build.includes('src/admin/' + file), file);
assert.doesNotMatch(build, /letterboxd-archive-(client|view)\.js/, 'the old section is not served');

// ---- the Worker ----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-archive-page-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const built = workerBundle();
fs.copyFileSync(built.workflow, path.join(root, 'workflow-entry.js'));
fs.writeFileSync(path.join(root, 'index.js'), fs.readFileSync(built.index, 'utf8') + '\nexport {LetterboxdArchiveJob};\n');
const {default: worker, LetterboxdArchiveJob: job} = await import(pathToFileURL(path.join(root, 'index.js')).href);
const STAMP = '2026-12-06T09:00:00.000Z';
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-11-11T09:00:00.000Z');"
  + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;"
const file = path.join(root, 'w.sqlite');
migratedCopy(file);
const seeded = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + ['A', 'B'].map(stage => `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','open',1,1,'${STAMP}');`).join('\n') + OPEN + '\nCOMMIT;', encoding: 'utf8'});
assert.equal(seeded.status, 0, seeded.stderr);
const env = {DB: d1Standin(file), BUCKET: {get: async () => null, put: async () => null}, LETTERBOXD_IMPORT_WORKFLOW: {create: async () => {}, get: async () => ({status: async () => ({status: 'running'})})}};
const fakeFetch = async (input, init) => {
  const sent = init.body ? new Response(init.body) : null, body = sent ? new Uint8Array(await sent.arrayBuffer()) : undefined;
  const headers = {...init.headers, 'Cf-Access-Jwt-Assertion': 'x.y.z', ...(sent ? {Origin: 'https://iptv.test', 'Content-Type': sent.headers.get('content-type'), 'Content-Length': String(body.length)} : {})};
  return worker.fetch(new Request('https://iptv.test' + input, {method: init.method, headers, body}), env, {waitUntil() {}});
};

// ---- DOM stand-in ----
function open(fetchImpl = fakeFetch) {
  const nodes = new Map(), timers = [];
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {hidden: false, innerHTML: '', textContent: '', value: '', disabled: false, files: [], listeners: {}, focus() {}, click() {}, addEventListener(type, fn) {this.listeners[type] = fn;}});
    return nodes.get(selector);
  };
  const context = vm.createContext({document: {querySelector: node}, window: {addEventListener() {}}, fetch: fetchImpl, FormData, Intl, Date, setTimeout: fn => {timers.push(fn); return timers.length;}, clearTimeout() {}});
  vm.runInContext(bundle, context);
  const run = code => vm.runInContext(code, context);
  return {node, run, timers, settle: () => run('importLive.pending'),
    choose(bytes, name) {node('#import-file').files = [new File([bytes], name)]; node('#import-file').listeners.change();},
    press: () => run('onImportSubmit({preventDefault(){}})')};
}

const csv = (header, list) => header + '\n' + list.map(row => row.join(',')).join('\n') + '\n';
const HEAD = 'Date,Name,Year,Letterboxd URI';
const base = code => ['2026-01-05', 'Film <' + code + '>', 2000, 'https://boxd.it/' + code];
const bytes = (ratings = [[...base('aa1'), 4]]) => new Uint8Array(zipArchive([
  {name: 'watched.csv', data: csv(HEAD, [base('aa1')])},
  {name: 'ratings.csv', data: csv(HEAD + ',Rating', ratings)},
  {name: 'diary.csv', data: csv(HEAD + ',Rating,Rewatch,Tags,Watched Date', [['2026-01-06', 'Nowhere', 1999, 'https://boxd.it/d1', '', '', '', '2026-01-05']])},
]));
const NAME = 'letterboxd-demo-user-2026-12-20-10-30-utc.zip';

// 1. Closed: the form says so and cannot send.
{
  const p = open(); await p.settle();
  assert.equal(p.node('#import-pick').hidden, false);
  assert.equal(p.node('#import-job').hidden, true);
  assert.equal(p.node('#import-error').textContent, 'Импорт пока не включён.');
  assert.equal(p.node('#import-last').textContent, 'Последний загруженный архив: 8 ноября 2026');
  p.choose(bytes(), NAME);
  assert.equal(p.node('#import-submit').disabled, true);
  assert.equal(p.timers.length, 0);
}
env.LETTERBOXD_ARCHIVE_IMPORT = 'on';

// 2. Refusals are one plain sentence and leave the form.
const p = open(); await p.settle();
assert.equal(p.node('#import-error').hidden, true);
assert.equal(p.node('#import-submit').disabled, true, 'nothing chosen');
for (const [data, name, sentence] of [
  [bytes(), 'export.zip', 'Нужен файл с исходным именем от Letterboxd.'],
  [bytes(), 'letterboxd-demo-user-2026-11-01-10-30-utc.zip', 'Этот архив старее уже загруженного, скачай свежий.'],
  [new Uint8Array([1, 2, 3]), NAME, 'Архив повреждён или в нём нет оценок.'],
  [bytes([[...base('aa1'), 'x']]), NAME, 'Архив повреждён или в нём нет оценок.'],
]) {
  p.choose(data, name);
  assert.equal(p.node('#import-submit').disabled, false);
  await p.press();
  assert.equal(p.node('#import-error').textContent, sentence, name);
  assert.equal(p.node('#import-pick').hidden, false);
}

// 3. Accepted: the progress screen, read again while the job runs.
p.choose(bytes(), NAME);
await p.press();
assert.equal(p.node('#import-pick').hidden, true);
assert.match(p.node('#import-job').innerHTML, /Импортируем\. Страницу можно закрыть\./);
assert.match(p.node('#import-job').innerHTML, /<dt>Оценки и история просмотров<\/dt><dd>идёт<\/dd>/);
assert.equal(p.timers.length, 1);
// Another tab that tries meanwhile is shown the running job.
const other = open(); await other.settle();
assert.match(other.node('#import-job').innerHTML, /Импортируем/);

// 4. Paused, then a lost read keeps the screen.
const setJob = text => assert.equal(sqliteSync(['-bail', file], {input: text + ';', encoding: 'utf8'}).status, 0);
setJob("UPDATE letterboxd_import_job SET state='paused',paused_reason='forbidden',resume_after='2027-01-01T00:00:00.000Z',phase='admit',new_films_total=5,new_films_done=2");
await p.run('importRefresh()');
assert.match(p.node('#import-job').innerHTML, /Пауза, продолжим сами\./);
assert.match(p.node('#import-job').innerHTML, /<dt>Проверяем фильмы<\/dt><dd>2 из 5<\/dd>/);
assert.match(p.node('#import-job').innerHTML, /aria-valuenow="43"><span style="width:43%">/);
assert.doesNotMatch(p.node('#import-job').innerHTML, /forbidden|admit/, 'no code reaches the screen');
{
  const lost = open(async () => {throw new Error('offline');}); await lost.settle();
  assert.match(lost.node('#import-error').textContent, /Нет связи с сервером/);
}
setJob("UPDATE letterboxd_import_job SET state='running',paused_reason=NULL,resume_after=NULL,phase='identify',new_films_total=0,new_films_done=0");

// 5. Done: the counts and the unrecognised list, escaped, then the form again on request.
const id = (await (await fakeFetch('/api/admin/letterboxd-archive/import', {method: 'GET', headers: {'X-IPTV-Admin-Action': 'letterboxd_archive_apply'}})).json()).job.id;
const memo = new Map();
await job.runImport(env, {jobId: id, instanceNo: 0}, {async sleep() {}, do: async (name, fn) => {if (!memo.has(name)) memo.set(name, await fn()); return memo.get(name);}}, {fetchImpl: async () => new Response('', {status: 404})});
await p.run('importRefresh()');
const done = p.node('#import-job').innerHTML;
assert.match(done, /Успешно импортировано/);
for (const label of ['Оценки добавлены', 'Оценки изменены', 'Оценки сняты', 'Отмечено просмотренными', 'Просмотры добавлены', 'Новые фильмы']) assert.ok(done.includes('<dt>' + label + '</dt>'), label);
assert.match(done, /Не удалось распознать: 2<\/p><details><summary>Показать список<\/summary>/);
assert.match(done, /Film &lt;aa1&gt; \(2000\)/);
assert.doesNotMatch(done, /<aa1>|film_unavailable|identity_/);
assert.equal(done.match(/<a href="https:\/\/boxd\.it\/[A-Za-z0-9]+" target="_blank" rel="noopener noreferrer">Открыть в Letterboxd<\/a>/g).length, 1, 'a link only where the archive gave the film its code');
p.node('#import-job').listeners.click({target: {closest: () => true}});
assert.equal(p.node('#import-pick').hidden, false);
assert.equal(p.node('#import-job').hidden, true);

// A failed job returns to the form with what to do.
setJob("UPDATE letterboxd_import_job SET state='failed',failure_code='restarts_exhausted'");
{
  const failed = open(); await failed.settle();
  assert.equal(failed.node('#import-pick').hidden, false);
  assert.equal(failed.node('#import-error').textContent, 'Импорт прервался и не закончился. Загрузи тот же архив ещё раз.');
}

// One that had already removed marks says from which Films; the unchecked reasons are plain words (AIR-1224).
{
  const {importFailedHtml} = vm.runInNewContext(view + ';({importFailedHtml})', {Intl, Date});
  const html = importFailedHtml({marksRemoved: [{name: 'Film <x>', year: 2004, rating: 4, watched: true, viewings: 1}], marksUnchecked: 'too_many', marksUncheckedCount: 120});
  assert.match(html, /Импорт прервался[\s\S]*не хватает слишком многих фильмов \(120\)[\s\S]*отметки сняты: 1[\s\S]*Film &lt;x&gt; \(2004\)/);
  assert.match(importFailedHtml({marksUnchecked: 'account'}), /другого аккаунта Letterboxd/);
}

// ---- the bar: 5% for the ratings, the rest by films checked, never backwards ----
const {importProgressHtml} = vm.runInNewContext(view + ';({importProgressHtml})', {Intl, Date});
const bar = (phase, filmsDone, checked, checks, filmsTotal = 1000) => Number(importProgressHtml({state: 'running', phase, filmsTotal, filmsDone, newFilms: {total: checks, done: checked}}).match(/aria-valuenow="(\d+)"/)[1]);
const run = [bar('identify', 0, 0, 0), bar('write', 0, 0, 238), bar('write', 381, 0, 238), bar('write', 762, 0, 238), bar('admit', 762, 0, 238), bar('admit', 801, 39, 238), bar('admit', 881, 119, 238), bar('admit', 1000, 238, 238), bar('done', 1000, 238, 238)];
assert.deepEqual(run, [0, 0, 2, 5, 5, 20, 52, 100, 100]);
assert.deepEqual([bar('write', 0, 0, 0), bar('write', 500, 0, 0), bar('write', 1000, 0, 0)], [0, 2, 100], 'nothing to check');
assert.equal(bar('write', 0, 0, 238, 238), 5, 'no known film');

// ---- every code the route can answer has its own words or the retry sentence, and no code is shown ----
const texts = vm.runInNewContext(view + ';({importErrorText,IMPORT_ERROR_TEXT,IMPORT_RETRY_TEXT})', {Intl, Date});
const engine = fs.readFileSync('src/domain/letterboxd-archive-import.js', 'utf8');
const refusals = [...engine.matchAll(/refused\('([a-z_]+)'/g)].map(match => match[1]);
assert.ok(refusals.includes('ratings_empty') && refusals.length >= 8);
for (const code of [...refusals, 'import_closed', 'personal_unavailable', 'archive_too_large', 'preview_busy', 'access_denied', 'invalid_form', 'storage_unavailable']) assert.ok(Object.hasOwn(texts.IMPORT_ERROR_TEXT, code), code);
for (const code of ['import_failed', 'import_status_failed', 'unexpected_answer', 'toString']) assert.equal(texts.importErrorText(code), texts.IMPORT_RETRY_TEXT, code);
console.log('admin letterboxd page ok');
