import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// The Admin page script (public/admin.js) with the client module, driven through its own render and event handlers over a small string-backed DOM.
// It proves the DOM transitions of the canonical Film traversal: an empty first page that continues, a terminal empty page, the sort control that survives an empty group,
// a query or order change while More is pending, a repeated Film, and exhaustion. Offline. Leftover `?search=canonical` bookmarks still load the catalogue.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {get} from './support/admin-canonical-fixture.mjs';

const real = await get('/api/admin/film-search?sort=alphabetical&limit=5');
const rows = real.body.items.filter(item => item.kind !== 'identity');
assert.ok(rows.length >= 3, 'the fixture corpus supplies real Film rows');
const env = (items, next) => ({contract: 'film-search/1', items, next: next || null, unavailable: [], workBound: false, indexLag: null, work: {}});

const client = ['src/admin/client.js', 'src/admin/person-client.js', 'src/admin/person-view.js'].map(f => fs.readFileSync(f, 'utf8')).join('\n');
const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');
assert.notEqual(page.trim().slice(-12), 'startAdmin();', 'the page start is not run by the test');

let results = '';
const loose = () => new Proxy(function () {}, {get: (t, key) => (key === 'hidden' || key === 'disabled' ? false : key === 'classList' ? {add() {}, remove() {}, toggle() {}, contains: () => false} : key === 'style' ? {} : key === 'textContent' || key === 'value' || key === 'innerHTML' ? '' : () => null), set: () => true, apply: () => null});
const NOTE = /<p class="muted admin-continues"[^>]*>[^<]*<\/p>/;
const noteNode = () => (NOTE.test(results) ? {
  remove() { results = results.replace(NOTE, ''); },
  set textContent(value) { results = results.replace(/(<p class="muted admin-continues"[^>]*>)[^<]*(<\/p>)/, `$1${value}$2`); },
  setAttribute(name, value) { results = results.replace('class="muted admin-continues"', `class="muted admin-continues" ${name}="${value}"`); },
} : null);
const buttonNode = kind => (results.includes(`data-admin-more="${kind}"`) ? {
  disabled: false,
  remove() { results = results.replace(new RegExp(`<button[^>]*data-admin-more="${kind}"[^>]*>[^<]*</button>`), ''); },
} : null);
const location = {href: 'https://admin.test/admin?search=canonical'};
const nodes = new Map();
const group = '[data-admin-group="film"]';
const resultsNode = {
  get innerHTML() { return results; },
  set innerHTML(value) { results = String(value); },
  hidden: false,
  insertAdjacentHTML(position, markup) { results += markup; },
  closest: () => null, addEventListener() {}, querySelector: () => null,
};
const search = {value: '', addEventListener() {}, focus() {}, setAttribute() {}, form: {addEventListener() {}}};
const document = {
  title: '', documentElement: {classList: {toggle() {}}},
  querySelector(selector) {
    if (selector === '#admin-results') return resultsNode;
    if (selector === '#admin-search') return search;
    if (selector === `${group} .admin-continues`) return noteNode();
    if (selector.startsWith('[data-admin-more=')) return buttonNode(/"(\w+)"/.exec(selector)[1]);
    if (selector === `${group} .admin-group-items`) return resultsNode;
    if (selector === `${group} h3 small`) return /<h3>Фильмы <small>/.test(results) ? {set textContent(value) { results = results.replace(/(<h3>Фильмы <small>)[^<]*(<\/small>)/, `$1${value}$2`); }} : null;
    if (!nodes.has(selector)) nodes.set(selector, loose());
    return nodes.get(selector);
  },
  querySelectorAll(selector) { if (selector === '[data-admin-more]') { const b = buttonNode('film'); return b ? [b] : []; } return []; },
  addEventListener() {},
};
const history = {replaceState(_s, _t, url) { location.href = new URL(url, location.href).href; }, pushState(_s, _t, url) { location.href = new URL(url, location.href).href; }};
let script = [];
const fetchImpl = async input => {
  const url = new URL(String(input), 'https://admin.test');
  if (!url.pathname.includes('film-search')) return new Response(JSON.stringify({error: 'programme_unavailable'}), {status: 503});
  const next = script.shift();
  if (next === undefined) throw new Error('unscripted film-search ' + url.search);
  return new Response(JSON.stringify(typeof next === 'function' ? await next(url) : next), {status: 200});
};
const window = {location, history, addEventListener() {}, matchMedia: null};
Object.defineProperty(location, 'search', {get: () => new URL(location.href).search});
const context = vm.createContext({window, document, history, location, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, console, fetch: fetchImpl, AbortController, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), Response});
vm.runInContext(client + '\n' + page, context);
const call = (name, ...args) => vm.runInContext(name, context)(...args);
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
const count = () => (results.match(/data-admin-id=/g) || []).length;
const open = async (q, sort, pages) => {
  location.href = 'https://admin.test/admin?search=canonical' + (q ? '&q=' + encodeURIComponent(q) : '') + (sort ? '&sort=alphabetical' : '');
  search.value = q;
  script = pages;
  await call('adminRender');
};
const hasSort = () => /data-admin-sort/.test(results);
const hasMore = () => /data-admin-more="film"/.test(results);
const [a, b, c, d] = rows;

// 1. an empty first page that continues is "still searching", then a terminal empty page is a final "no match"; the sort control and no stale instruction survive
await open('zzz', '', [env([], 'c1')]);
assert.match(results, /поиск продолжается/);
assert.equal(hasMore(), true);
assert.equal(hasSort(), true, 'the sort control is there while the traversal continues');
script = [env([], null)];
await call('onAdminMore', 'film');
assert.equal(hasMore(), false, 'the button is gone when the traversal is exhausted');
assert.doesNotMatch(results, /нажмите «Показать ещё»/, 'the press-More instruction does not outlive the button');
assert.match(results, /data-admin-exhausted="true"/);
assert.match(results, /Совпадений нет: обход завершён/);
assert.equal(hasSort(), true, 'the sort control stays after an exhausted empty traversal');
assert.equal(count(), 0);

// 2. an empty first page, then rows: the note goes, rows and count appear, the cursor is consumed
await open('zzz', '', [env([], 'c1')]);
script = [env([a, b], 'c2')];
await call('onAdminMore', 'film');
assert.doesNotMatch(results, /admin-continues/);
assert.equal(count(), 2);
assert.match(results, /<h3>Фильмы <small>2\+<\/small>/);
// 3. a repeated Film on a later page is not shown twice, exhaustion removes the button and ends the count
script = [env([b, c], null)];
await call('onAdminMore', 'film');
assert.equal(count(), 3, 'the repeated Film is dropped by film.id');
assert.equal(hasMore(), false);
assert.match(results, /<h3>Фильмы <small>3<\/small>/);
assert.equal(hasSort(), true);

// 4. a query change while More is pending: the old page is never appended and no old cursor or button survives
await open('aaa', '', [env([a], 'c1')]);
let release;
script = [() => new Promise(resolve => { release = () => resolve(env([d], 'c9')); })];
const pendingMore = call('onAdminMore', 'film');
await settle();
search.value = 'bbb';
call('onAdminSearch');
assert.equal(hasMore(), false, 'the old button is removed the moment the query changes, even before the debounce fires');
release();
await pendingMore;
await settle();
assert.equal(count(), 1, 'the late old page is not mixed into the new query');
assert.equal(hasMore(), false);
assert.equal(call('onAdminMore', 'film') instanceof Promise, true);
assert.equal(vm.runInContext('adminLive.next.film', context), null, 'no old cursor survives the query change');

// 5. a sort change while More is pending, then the new order is read from the start
await open('aaa', '', [env([a], 'c1')]);
script = [() => new Promise(resolve => { release = () => resolve(env([d], 'c9')); })];
const pendingMore2 = call('onAdminMore', 'film');
await settle();
script.push(env([c], null));
const select = {value: 'alphabetical'};
call('onAdminSort', {target: {closest: () => select}});
assert.equal(hasMore(), false, 'the button of the old order is gone at once');
release();
await pendingMore2;
await settle();
assert.match(location.href, /sort=alphabetical/);
assert.equal(count(), 1, 'only the first page of the new order is shown');
assert.match(results, new RegExp(`data-admin-id="${(c.filmId || c.id)}"`), 'the row is the new order\'s');
assert.doesNotMatch(location.href, /search=canonical/, 'the page no longer writes the leftover dual-path parameter');
console.log('admin-canonical-page: ok');
