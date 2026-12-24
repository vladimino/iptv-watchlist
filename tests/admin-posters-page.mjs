// The /admin/posters page (AIR-816): the page bundle runs against a DOM stand-in over stubbed answers of GET /api/admin/posters. It only reads, shows the three classes of a
// missing poster apart, shows «неизвестно» instead of zero for anything the server did not confirm, and offers no poster run any more.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {bundleAdmin} from '../src/admin/bundle.js';
import {unknownPosterCoverage} from '../src/canonical-poster-read.js';

const text = file => fs.readFileSync(file, 'utf8');
const html = text('public/admin-posters.html'), page = text('public/admin-posters.js'), css = text('public/admin.css'), build = text('build.mjs');
const bundle = bundleAdmin([text('src/admin/client.js'), text('src/admin/posters-client.js'), page]);

// Static boundary.
const ids = ['posters-snapshot-text', 'posters-loading', 'posters-error', 'posters-coverage', 'posters-gaps', 'posters-recheck'];
for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), id);
assert.match(html, /<script src="\/admin-posters\.js"><\/script>/);
assert.match(html, /<a href="\/admin\/posters" aria-current="page" data-return-carry>Постеры<\/a>/);
for (const other of ['admin', 'admin-limbo']) assert.match(text(`public/${other}.html`), /<a href="\/admin\/posters"[^>]*>Постеры<\/a>/, other);
assert.doesNotMatch(html, /<form|<input|<select|id="posters-run"/, 'no run control');
assert.doesNotMatch(page, /\bfetch\(/, 'the page reaches the API only through the client');
assert.doesNotMatch(bundle, /method:\s*['"](?:POST|PUT|PATCH|DELETE)|\/api\/enrichment|themoviedb|localStorage/);
assert.match(build, /assets\['\/admin-posters\.js'\]=\{body:bundleAdmin\(\[fs\.readFileSync\('src\/admin\/client\.js','utf8'\),fs\.readFileSync\('src\/admin\/posters-client\.js','utf8'\),fs\.readFileSync\('public\/admin-posters\.js','utf8'\)\]\)/);
for (const name of new Set([...(html + page).matchAll(/class="([^"$]*?posters-[^"$]*)/g)].flatMap(match => match[1].split(/\s+/)).filter(name => name.startsWith('posters-') && !['posters-coverage', 'posters-kpi-unknown'].includes(name)))) assert.ok(css.includes('.' + name), 'styled: ' + name);

const nodes = new Map(ids.map(id => ['#' + id, {innerHTML: '', textContent: '', hidden: false, disabled: false, listeners: [], addEventListener(type, fn) {this.listeners.push([type, fn]);}}]));
const requests = [];
let answer;
const context = vm.createContext({URLSearchParams, Intl, Date, JSON, Object, Number, String, Promise, Error, encodeURIComponent,
  document: {querySelector: selector => {assert.ok(nodes.has(selector), selector); return nodes.get(selector);}},
  fetch: async (url, init) => {requests.push([init?.method || 'GET', url, init?.credentials]); if (answer instanceof Error) throw answer; return new Response(JSON.stringify(answer.body), {status: answer.status || 200});}});
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const coverage = () => nodes.get('#posters-coverage').innerHTML, gaps = () => nodes.get('#posters-gaps').innerHTML;
const values = () => [...coverage().matchAll(/posters-kpi-value">([^<]*)</g)].map(match => match[1]);
const reread = async next => {answer = next; for (const [type, fn] of nodes.get('#posters-recheck').listeners) if (type === 'click') fn(); await settle();};

// 1. Opening the page is one GET; the four figures, the reasons and the linked, escaped samples.
const read = {schemaVersion: 2, observedAt: '2026-12-22T10:00:00.000Z', contract: 'canonical-poster-coverage/v1', complete: true, problems: [], films: 100, withPoster: 90, withoutPoster: 10, awaitingCore: 7, noPosterAtSource: 0, unproved: 3,
  reasons: {awaitingCore: {anchors_due: 2, core_due: 5}, noPosterAtSource: {}, unproved: {value_not_displayable: 1, brand_new: 2}},
  sample: {awaitingCore: [{filmId: 'film:tmdb:1', reason: 'core_due', title: 'Маяк <b>'}], noPosterAtSource: [], unproved: [{filmId: 'film:x&y', reason: 'value_not_displayable', title: null}]}};
answer = {body: read};
vm.runInContext(bundle, context);
await settle();
assert.deepEqual(requests, [['GET', '/api/admin/posters', 'same-origin']]);
assert.deepEqual(values(), ['90', '7', '0', '3'], 'a confirmed zero is shown as zero');
assert.match(coverage(), /из 100 фильмов каталога/);
assert.doesNotMatch(coverage(), /posters-kpi-unknown|posters-warning|posters-stale/);
assert.match(gaps(), /Ещё не обогащены: 7<\/h3>[\s\S]*метаданные в очереди обогащения<\/dt><dd>5<[\s\S]*ждёт первой проверки источников<\/dt><dd>2</, 'reasons by count');
assert.match(gaps(), /<h3>Нет в источнике: 0<\/h3>/);
assert.match(gaps(), /<a class="posters-tmdb" href="\/admin\?kind=film&amp;id=film%3Atmdb%3A1">Маяк &lt;b&gt;<\/a> — метаданные в очереди обогащения/);
assert.match(gaps(), /id=film%3Ax%26y">film:x&amp;y<\/a>/, 'no title: the canonical id');
assert.match(gaps(), /неизвестная причина \(brand_new\)/);
assert.match(nodes.get('#posters-snapshot-text').textContent, /22\.12\.2026, 11:00 Madrid/);
assert.equal(nodes.get('#posters-loading').hidden, true);assert.equal(nodes.get('#posters-error').hidden, true);

// 2. Unknown is never zero, whatever else the answer says.
await reread({body: {...unknownPosterCoverage('film_person_not_open'), observedAt: '2026-12-22T10:05:00.000Z'}});
assert.deepEqual(values(), Array(4).fill('неизвестно'));
assert.match(coverage(), /Покрытие неизвестно: каталог фильмов сейчас закрыт для чтения\./);
assert.equal((gaps().match(/: неизвестно<\/h3>/g) || []).length, 3);
await reread({body: {...read, complete: false, problems: []}});
assert.deepEqual(values(), Array(4).fill('неизвестно'), 'numbers of an incomplete read are not shown');
await reread({body: {...read, awaitingCore: null}});
assert.deepEqual(values(), ['90', 'неизвестно', '0', '3']);

// 3. A failed re-read keeps the last figures, marked as old.
await reread({body: read});
await reread({status: 503, body: {error: 'storage_unavailable'}});
assert.equal(nodes.get('#posters-error').hidden, false);assert.match(nodes.get('#posters-error').textContent, /Хранилище не ответило/);
assert.match(coverage(), /Это прошлое чтение: новое не удалось/);assert.deepEqual(values(), ['90', '7', '0', '3']);
await reread(new Error('offline'));
assert.match(nodes.get('#posters-error').textContent, /Сервер недоступен/);assert.equal(nodes.get('#posters-recheck').disabled, false);
await reread({body: read});
assert.equal(nodes.get('#posters-error').hidden, true);assert.doesNotMatch(coverage(), /прошлое чтение/);
assert.ok(requests.every(([method, url]) => method === 'GET' && url === '/api/admin/posters'));

console.log('Admin posters page: one GET, three classes apart, reasons and safe film links, unknown never zero, stale re-read, no run control');
