// AIR-982 S5 (ADR 0270 decision 5, Accepted): the Admin Person UI over the merged S4 routes. The REAL client (src/admin/person-client.js), the REAL markup (src/admin/person-view.js) and the page script (public/admin.js) are
// driven over the REAL Admin routes, the real S4 readers and the real migration chain (tests/support/admin-person-ui-fixture.mjs), through a string-backed DOM. Proves: global Person search and browse with cursor paging and one
// row per human, every typed state rendered as its own state (ambiguous, unknown, redirected, conflict, absent, invalid, unavailable with person_search_index_unbuilt and person_authority_legacy, stale search cursor,
// stale filmography cursor after a split, a retired Film), the Person card (portrait with provenance, names, keys, records, redirects, enrichment), the paginated back-filmography with Films outside any programme and a link
// to the canonical Film, no write control anywhere, GET only, zero snapshot reads, zero provider traffic and zero database writes. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {buildWorld, variant, adminRoute, FILMS, TA, Y, H, K, N, RET, ZA, ZB, PORTRAIT} from './support/admin-person-ui-fixture.mjs';
import {exec, AT} from './support/person-search-fixture.mjs';

const {file, SURVIVOR, SOURCE, CSURV, ZSURV} = await buildWorld();
const live = adminRoute(file);
const requests = [];
const allMarkup = [];
const enc = encodeURIComponent;
const FILM_SEARCH = {contract: 'film-search/1', items: [], next: null, unavailable: [], workBound: false, indexLag: 0, work: {}};

const mutants = JSON.parse(process.env.PERSONPAGE_SOURCE_MAP || '{}');
const source = file => mutants[file] ?? file;
const sources = ['src/admin/client.js', 'src/admin/film-title-client.js', 'src/admin/person-client.js', 'src/admin/person-view.js', 'src/admin/person-owner-view.js', 'src/admin/person-owner-client.js', 'src/admin/person-merge-view.js', 'src/admin/person-merge-client.js', 'src/admin/person-name-client.js'].map(f => fs.readFileSync(source(f), 'utf8')).join('\n');
const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync(source('public/admin.js'), 'utf8').replace(/\nstartAdmin\(\);\s*$/, '\n');

// ---- a string-backed DOM: only what the Person group and the Person card touch ----
let results = '', detailBody = '', detailHidden = true;
const focused = [];
const loose = () => new Proxy(function () {}, {get: (t, key) => (key === 'hidden' || key === 'disabled' ? false : key === 'classList' ? {add() {}, remove() {}, toggle() {}, contains: () => false} : key === 'style' ? {} : key === 'textContent' || key === 'value' || key === 'innerHTML' ? '' : () => null), set: () => true, apply: () => null});
const nodes = new Map();
const GROUP = /<section class="admin-group" data-admin-group="person">[\s\S]*?<\/section>/;
const FILMS_SECTION = /<section class="admin-person-films"[\s\S]*?<\/section>/;
const region = (read, write, pattern) => (pattern.test(read()) ? {get outerHTML() { return read().match(pattern)[0]; }, set outerHTML(value) { write(read().replace(pattern, () => String(value))); }} : null);
const location = {href: 'https://admin.test/admin'};
const search = {value: '', addEventListener() {}, focus() {}, setAttribute() {}, form: {addEventListener() {}}};
const resultsNode = {get innerHTML() { return results; }, set innerHTML(value) { results = String(value); }, hidden: false, closest: () => null, addEventListener() {}, querySelector: () => null};
const detailNode = {get innerHTML() { return detailBody; }, set innerHTML(value) { detailBody = String(value); }, querySelector: () => null};
const detailWrap = {get hidden() { return detailHidden; }, set hidden(value) { detailHidden = Boolean(value); }, addEventListener() {}};
const document = {
  title: '', documentElement: {classList: {toggle() {}}},
  querySelector(selector) {
    if (selector === '#admin-results') return resultsNode;
    if (selector === '#admin-search') return search;
    if (selector === '#admin-detail-body') return detailNode;
    if (selector === '#admin-detail') return detailWrap;
    if (selector === '[data-admin-group="person"]') return region(() => results, v => { results = v; }, GROUP);
    if (selector === '[data-admin-person-films]') return region(() => detailBody, v => { detailBody = v; }, FILMS_SECTION);
    if (selector === '[data-admin-more="person"]') return /data-admin-more="person"/.test(results) ? {disabled: false, remove() {}} : null;
    if (selector === '[data-admin-person-films-more]') return /data-admin-person-films-more/.test(detailBody) ? {disabled: false} : null;
    const within = /^\[(data-admin-group="person"|data-admin-person-films)\] \[data-admin-id="(.+)"\]$/.exec(selector);
    if (within) {
      const id = within[2].replace(/\\(.)/g, '$1');
      const html = within[1].startsWith('data-admin-group') ? results : detailBody;
      return html.includes(`data-admin-id="${id.replace(/&/g, '&amp;')}"`) || html.includes(`data-admin-id="${id}"`) ? {focus() { focused.push(id); }} : null;
    }
    if (!nodes.has(selector)) nodes.set(selector, loose());
    return nodes.get(selector);
  },
  querySelectorAll() { return []; },
  addEventListener() {},
};
const history = {replaceState(_s, _t, url) { location.href = new URL(url, location.href).href; }, pushState(_s, _t, url) { location.href = new URL(url, location.href).href; }};
Object.defineProperty(location, 'search', {get: () => new URL(location.href).search});
let queueWorld = false;
let fetchRoute = (url, init) => live.handle(url, init);
const fetchImpl = async (input, init = {}) => {
  const url = new URL(String(input), 'https://admin.test');
  requests.push({method: init.method || 'GET', path: url.pathname + url.search});
  if (url.pathname === '/api/admin/film-search') return new Response(JSON.stringify(FILM_SEARCH), {status: 200});
  if (url.pathname === '/api/admin/overview' && !url.search && !queueWorld) return new Response(JSON.stringify({error: 'programme_unavailable'}), {status: 503});
  if (!url.pathname.startsWith('/api/admin/person-') && !url.pathname.startsWith('/api/admin/people') && url.pathname !== '/api/admin/overview' && url.pathname !== '/api/admin/films') throw new Error('unexpected request ' + url.pathname);
  // ADR 0273: the queues and the overview are live reads of the published programme (tests/admin-live-person-queues.mjs); this Person fixture has none, so they are answered here.
  if (queueWorld && url.pathname === '/api/admin/films') return new Response(JSON.stringify({items: [], nextCursor: null}), {status: 200});
  if (queueWorld && url.pathname === '/api/admin/overview') return new Response(JSON.stringify({queues: [], unavailableQueues: []}), {status: 200});
  if (queueWorld && url.pathname === '/api/admin/people') return new Response(JSON.stringify(queueWorld), {status: 200});
  return fetchRoute(url, init);
};
const window = {location, history, addEventListener() {}, matchMedia: null};
const context = vm.createContext({window, document, history, location, URL, URLSearchParams, Promise, JSON, Object, Array, Number, String, Map, Set, console, fetch: fetchImpl, AbortController, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), Response, Intl, Date, RegExp});
vm.runInContext(sources + '\n' + page, context);
const call = (name, ...args) => vm.runInContext(name, context)(...args);
const open = async search => { location.href = 'https://admin.test/admin/people' + search; await call('adminRender'); };
const record = html => { allMarkup.push(html); return html; };
const group = () => record(results.match(GROUP)?.[0] || '');
const card = () => record(detailBody);
const ids = html => [...html.matchAll(/data-admin-kind="person" data-admin-id="([^"]+)"/g)].map(m => m[1].replace(/&amp;/g, '&'));
const fetchJson = async path => { const response = await live.handle(path); return {status: response.status, body: await response.json()}; };

// ================= 1. browse: the whole canonical catalogue, one row per human, cursor paging, no snapshot =================
await open('');
{
  const html = group();
  assert.match(html, /data-admin-more="person"/, 'the first browse page is a full page with a continuation');
  assert.equal(ids(html).length, 25);
  assert.equal(new Set(ids(html)).size, 25, 'one result per human');
  assert.match(html, /data-admin-more="person"/);
  const first = ids(html);
  let pages = 1;
  while (/data-admin-more="person"/.test(group()) && pages < 12) { await call('onAdminMore', 'person'); pages += 1; }
  const all = ids(group());
  assert.equal(new Set(all).size, all.length, 'a repeated Person is never shown twice');
  // 60 bulk Persons + three merged humans (Clint, the contested pair, Zed: two records each, ONE Person each) + 7 single-record Persons: every admitted human exactly once
  assert.equal(all.length, 60 + 3 + 7);
  assert.equal(all.includes(SOURCE), false, 'the retired id of a merge is not its own result');
  assert.equal(all.includes(SURVIVOR), true);
  assert.deepEqual(all.slice(0, 25), first, 'continuation keeps the first page');
  assert.doesNotMatch(group(), /data-admin-more="person"/, 'no button after the last page');
  assert.doesNotMatch(group(), /data-admin-more=|<small>/, 'no counter, and no more button on an exhausted list');
  assert.ok(focused.length > 0, 'focus moves to the first new row after More');
}

// ================= 2. name search: relevance, the merged human once, the roles, the matched kind =================
await open('?q=' + enc('клинт'));
{
  const html = group();
  assert.deepEqual(ids(html), [SURVIVOR], 'a Person that is in no programme is found by its Russian name');
  assert.match(html, /Клинт Иствуд/);
  assert.match(html, /режиссёр/);
  assert.match(html, /актёр/);
  assert.doesNotMatch(html, /совпало|admin-status|data-merge-pick/, 'one quiet line: no match badge and no button on a row');
  assert.match(html, new RegExp(`href="/admin/people\\?q=${enc('клинт')}&amp;id=${enc(SURVIVOR).replace(/%/g, '%')}`), 'the row links to the Person card, keeping the query');
  await open('?q=eastwood');
  assert.deepEqual(ids(group()), [SURVIVOR], 'the original name finds the same human');
  await open('?q=' + enc('zzzzzz'));
  assert.match(group(), /data-admin-exhausted="true"/);
  assert.match(group(), /Никого не нашлось/);
  assert.equal(ids(group()).length, 0);
}

// ================= 3. typed id and key verdicts: redirected, unknown, roleId, key; none fails the page =================
{
  await open('?q=' + enc(SOURCE));
  let html = group();
  assert.match(html, /class="pl-name"/);
  assert.equal(html.replace(/(href|data-[\w-]+)="[^"]*"/g, '').includes(SOURCE), false, 'no id in the row text');
  assert.deepEqual(ids(html), [SURVIVOR], 'a retired id resolves to the surviving human');
  await open('?q=' + enc('person:tmdb_actor/424242'));
  html = group();
  assert.match(html, /data-admin-person-verdict="unknown"/);
  assert.equal(ids(html).length, 0, 'an unknown id is a typed row with no link');
  assert.doesNotMatch(html, /href=/);
  await open('?q=' + enc(H));
  assert.deepEqual(ids(group()), [H], 'a roleId bookmark still works');
  assert.match(group(), /Хон Гиль-дон/);
  await open('?q=tmdb_person:191');
  assert.deepEqual(ids(group()), [Y]);
}

// ---- the lag notice words the two kinds apart: "не показано" counts only rows that are not on the page ----
{
  const notice = (indexLag, indexDropped) => call('adminPersonGroup', {state: 'ready', rows: [], indexLag, indexDropped}, null, {}).match(/<p class="pl-note" data-admin-person-lag[^>]*>(.*?)<\/p>/)?.[1];
  assert.equal(notice(1, 0), 'Часть имён ещё обновляется: не все результаты могут быть показаны.');
  assert.equal(notice(2, 2), 'Часть имён ещё обновляется: не все результаты могут быть показаны.');
  assert.equal(notice(3, 1), 'Часть имён ещё обновляется: не все результаты могут быть показаны.');
  assert.equal(notice(0, 0), undefined);
  const view = call('adminPersonSearchView', {ok: true, body: {contract: 'person-search/1', items: [], indexLag: 3, indexDropped: 1}});
  assert.equal(view.indexDropped, 1, 'the client keeps the dropped count');
}

// ================= 4. typed search states are states, never an empty list =================
{
  // the typed envelope views, including the ones that need a state no fixture row can produce
  const view = body => call('adminPersonSearchView', {ok: false, status: 503, error: 'http_503', body});
  const ambiguous = call('adminPersonSearchView', {ok: true, status: 200, error: null, body: {contract: 'person-search/1', items: [{kind: 'identity', requested: {form: 'key', input: 'tmdb_person:1'}, verdict: 'ambiguous', http: 409, reason: 'key_held_by_several'}], next: null}});
  assert.equal(ambiguous.state, 'ready');
  assert.equal(ambiguous.items[0].verdict, 'ambiguous');
  assert.equal(ambiguous.items[0].id, null, 'an ambiguous key names no competing id');
  const row = call('adminPersonHit', ambiguous.items[0], {q: '', kind: 'film', id: '', queue: '', sort: ''});
  record(row);
  assert.match(row, /подходит несколько людей/);
  assert.doesNotMatch(row, /href=/);
  assert.equal(view({state: 'unavailable', reason: 'person_search_index_unbuilt', unaffected: ['id', 'key']}).state, 'unavailable');
  assert.equal(view({contract: 'person-search/1', error: {code: 'stale_cursor', reason: 'authority_moved'}}).state, 'stale_cursor');
  assert.equal(view({contract: 'person-search/1', error: {code: 'invalid_request', reason: 'query_too_long'}}).state, 'error');
  assert.deepEqual({...call('adminPersonSearchView', {ok: true, status: 200, error: null, body: {contract: 'film-search/1', items: []}})}, {state: 'error', code: 'bad_envelope', reason: null}, 'fail closed: a wrong envelope is an error, never an empty list');
  assert.equal(call('adminPersonSearchView', {ok: false, status: 0, error: 'network', body: null}).state, 'error');

  // the index is not built: the typed reason, the lookups that still work, and NO programme list
  const bare = adminRoute(variant(file, 'unbuilt', 'DROP TABLE person_search_state;'));
  fetchRoute = (url, init) => bare.handle(url, init);
  await open('?q=' + enc('клинт'));
  let html = group();
  assert.match(html, /data-admin-person-unavailable="person_search_index_unbuilt"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /Поиск людей по имени пока не работает/);
  assert.match(html, /Список людей из программы взамен не показывается/);
  assert.equal(ids(html).length, 0);
  await open('?q=tmdb_person:191');
  assert.deepEqual(ids(group()), [Y], 'a key lookup works while the index is unbuilt');
  await open('?kind=person&id=' + enc(Y));
  assert.match(card(), /data-admin-person-detail="found"/, 'the card works while the index is unbuilt');
  assert.match(card(), /data-admin-person-films="ready"/);
  assert.equal(bare.counters.snapshot, 0);

  // legacy authority: typed, in the group AND in the card
  const legacy = adminRoute(variant(file, 'legacy', "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;"));
  fetchRoute = (url, init) => legacy.handle(url, init);
  await open('?q=' + enc('клинт'));
  html = group();
  assert.match(html, /data-admin-person-unavailable="person_authority_legacy"/);
  assert.match(html, /Каталог людей ещё не готов/);
  assert.equal(ids(html).length, 0, 'no programme fallback');
  await open('?kind=person&id=' + enc(SURVIVOR));
  assert.match(card(), /data-admin-person-detail="unavailable"/);
  assert.match(card(), /Каталог людей ещё не готов/);
  assert.doesNotMatch(card(), /data-admin-person-films=/, 'no filmography is asked for a card that is not shown');
  assert.equal(legacy.counters.snapshot, 0);

  // a moved authority between two pages of the SAME search: the old cursor is a visible stop, the shown rows stay
  const movingFile = variant(file, 'moving');
  const moving = adminRoute(movingFile);
  fetchRoute = (url, init) => moving.handle(url, init);
  await open('');
  const shown = ids(group());
  assert.equal(shown.length, 25);
  exec(movingFile, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1;");
  await call('onAdminMore', 'person');
  html = group();
  assert.match(html, /data-admin-person-stale="true"/);
  assert.match(html, /Начать поиск заново/);
  assert.deepEqual(ids(html), shown, 'the rows already shown are kept');
  assert.doesNotMatch(html, /data-admin-more="person"/, 'the stale walk does not continue');
  const fresh = vm.runInContext('adminLive.person.notice', context);
  assert.equal(fresh, 'stale_cursor');
  fetchRoute = (url, init) => live.handle(url, init);
}

// ================= 5. the Person card: found, with portrait provenance, names, redirects =================
await open('?kind=person&id=' + enc(SURVIVOR));
{
  const html = card();
  assert.match(html, /data-admin-person-detail="found"/);
  assert.match(html, /<h2 id="admin-detail-title" tabindex="-1">Клинт Иствуд<\/h2>/);
  assert.doesNotMatch(html, /имя подтверждено|имя не проверено/, 'no badge');
  assert.match(html, new RegExp(`<img src="${PORTRAIT.replace(/[.]/g, '\\.')}" alt="Портрет: Клинт Иствуд" loading="lazy" decoding="async" referrerpolicy="no-referrer"`));
  assert.doesNotMatch(html, /figcaption|CC-BY/, 'TMDB portraits carry no licence line');
  assert.doesNotMatch(html.replace(/(href|src|data-[\w-]+)="[^"]*"/g, ''), /needs_attention|license_missing|no_ru_label|tmdb_actor|режим canonical/i, 'no code, id or enrichment state is shown');
  assert.match(html, /Clint Eastwood/, 'the original name is an alias');
  assert.match(html, /режиссёр/);
  assert.match(html, /data-owner-editor/, 'AIR-982 S6a: the owner editor is part of the canonical card');
  assert.equal(vm.runInContext('adminLive.personFilms.shown.length', context), 25, 'the first filmography page');
  assert.match(html, /<h3 id="admin-person-films-title">Фильмы<\/h3>/);
  assert.doesNotMatch(html, /программ/i);
  assert.match(html, /Показана часть фильмографии/);
  assert.match(html, /data-admin-person-films-more/);
  assert.match(html, /Первый фильм/);
  assert.doesNotMatch(html, /admin-status/, 'no status badge');
  assert.match(html, new RegExp(`href="/admin/films\\?id=${enc(FILMS[0])}"[^>]*data-admin-kind="film" data-admin-id="${FILMS[0].replace(/[/]/g, '\\/')}"`), 'a link to the canonical Film');
  assert.doesNotMatch(html, /в списке|показ(ы|ов) |в программе/i, 'nothing about showings or the watchlist');
  assert.equal((html.match(/<li><a class="pc-film"/g) || []).length, 25);
  assert.equal(live.counters.snapshot, 0);

  // the whole back-filmography, page by page: 50 distinct Films, none repeated, the last page says so
  focused.length = 0;
  let guard = 0;
  while (/data-admin-person-films-more/.test(detailBody) && guard++ < 10) await call('onAdminPersonFilmsMore');
  const all = [...detailBody.matchAll(/data-admin-kind="film" data-admin-id="([^"]+)"/g)].map(m => m[1].replace(/&#39;/g, "'"));
  assert.deepEqual(all, FILMS, 'every distinct Film once, in order, Films outside any programme included');
  assert.match(detailBody, /<h3 id="admin-person-films-title">Фильмы<\/h3>/);
  assert.match(detailBody, /Показана вся фильмография/);
  assert.doesNotMatch(detailBody, /data-admin-person-films-more/);
  assert.equal(focused.length, 1, 'focus moves to the first new Film of the page that was added');
  assert.equal(focused[0], FILMS[25]);
  assert.match(detailBody, /<span class="pc-film-role">режиссёр, актёр<\/span>/, 'a Film with both roles is one row with both roles');
  card();
}

// ================= 6. redirected, conflict, absent, invalid cards =================
{
  await open('?kind=person&id=' + enc(SOURCE));
  let html = card();
  assert.match(html, /data-admin-person-detail="redirected"/);
  assert.match(html, /data-admin-person-redirect/);
  assert.match(html, /объединили запрошенного/);
  await open('?kind=person&id=' + enc(CSURV));
  html = card();
  assert.match(html, /data-admin-person-detail="conflict"/);
  assert.match(html, /data-admin-person-name-conflict/);
  assert.match(html, /Спорный Первый/);
  assert.match(html, /Спорный Второй/);
  assert.match(html, /Есть другой вариант имени/);
  await open('?kind=person&id=' + enc(K));
  html = card();
  assert.match(html, /data-admin-person-detail="conflict"/);
  assert.doesNotMatch(html, /data-admin-person-key-conflict|Wikidata|Связи|спорные данные|data-owner-keys|data-owner-records|Другие имена/, 'ADR 0296 decision 7: keys, records and variants are not on the card');
  await open('?kind=person&id=' + enc(N));
  html = card();
  assert.match(html, /data-owner-value value=""/, 'a Person with no accepted name is titled by the original name and the field is empty');
  await open('?kind=person&id=' + enc('person:tmdb_actor/424242'));
  html = card();
  assert.match(html, /data-admin-person-detail="absent"/);
  assert.match(html, /Такого человека нет/);
  assert.doesNotMatch(html, /data-admin-person-films=/);
  await open('?kind=person&id=Clint');
  html = card();
  assert.match(html, /data-admin-person-detail="invalid"/);
  assert.match(html, /Запрос не распознан/);
  assert.equal(call('adminPersonDetailView', {ok: false, status: 409, error: 'http_409', body: {contract: 'admin-person-detail/1', verdict: 'ambiguous', reason: 'key_held_by_several', requestedId: 'tmdb_person:1'}}).verdict, 'ambiguous');
  html = record(call('adminPersonDetailPanel', {detail: call('adminPersonDetailView', {ok: false, status: 409, error: 'http_409', body: {contract: 'admin-person-detail/1', verdict: 'ambiguous', requestedId: 'tmdb_person:1'}}), films: null}, {q: '', kind: 'person', id: 'x', queue: '', sort: ''}));
  assert.match(html, /data-admin-person-detail="ambiguous"/);
  assert.match(html, /Подходит несколько людей/);
  assert.doesNotMatch(html, /href=/);
  html = record(call('adminPersonDetailPanel', {detail: call('adminPersonDetailView', {ok: false, status: 0, error: 'network', body: null}), films: null}, {q: '', kind: 'person', id: 'x', queue: '', sort: ''}));
  assert.match(html, /data-admin-person-detail="unavailable"/, 'a lost network is a typed unavailable card, not an empty one');
  // an unreadable portrait host is never loaded; an unusable portrait and a missing portrait are stated
  await open('?kind=person&id=' + enc(Y));
  assert.doesNotMatch(card(), /data-admin-person-portrait|лицензия не позволяет/, 'only a portrait that can be shown is on the card');
  assert.equal(call('adminPersonPortraitUrl', 'https://evil.example/x.jpg'), null);
  assert.equal(call('adminPersonPortraitUrl', 'https://image.tmdb.org/t/p/w500/a"onerror=x.jpg'), null);
  assert.equal(call('adminPersonPortraitUrl', 'javascript:alert(1)'), null);
}

// ================= 7. the filmography: a retired Film, and a membership that moved between pages (split) =================
{
  await open('?kind=person&id=' + enc(RET));
  const html = card();
  assert.match(html, /data-admin-person-films="typed"/);
  assert.match(html, /data-admin-person-films-stop="person_filmography_noncanonical"/);
  assert.match(html, /есть фильм, снятый с использования/);
  assert.match(html, /data-admin-person-films-restart/);
  assert.match(html, /data-admin-person-detail="found"/, 'the card itself stays');

  const walkFile = variant(file, 'walk');
  const walk = adminRoute(walkFile);
  fetchRoute = (url, init) => walk.handle(url, init);
  await open('?kind=person&id=' + enc(ZSURV));
  assert.match(card(), /data-admin-person-films="ready"/);
  assert.match(card(), /data-admin-person-films-more/, 'Zed has more than one page of Films');
  const rowsBefore = vm.runInContext('adminLive.personFilms.shown.length', context);
  const split = await walk.Members.splitPerson(walk.writeEnv(), {splitId: 's:walk', personId: ZSURV, expectedRevision: walk.rev(ZSURV), separate: [ZB], reverts: 'm:' + [ZA, ZB].join('+'), basis: 'split', at: AT});
  assert.ok(split);
  await call('onAdminPersonFilmsMore');
  const html2 = card();
  assert.match(html2, /data-admin-person-films-stop="person_cursor_stale"/);
  assert.match(html2, /слияние или разделение/);
  assert.match(html2, /Показана часть фильмографии: продолжение остановлено/);
  assert.equal((html2.match(/class="pc-film"/g) || []).length, rowsBefore, 'the rows already shown are kept, never a mixed page and never a complete list');
  assert.doesNotMatch(html2, /data-admin-person-films-more/);
  assert.doesNotMatch(html2, /Показана вся фильмография/);
  // the restart asks the first page again and shows the new membership
  const event = {target: {closest: selector => (selector === '[data-admin-person-films-restart]' ? {} : null)}, preventDefault() {}};
  await call('onAdminDetailClick', event);
  await vm.runInContext('adminLive.pending', context);
  assert.match(card(), /data-admin-person-films="ready"/);
  assert.doesNotMatch(card(), /person_cursor_stale/);
  assert.equal(walk.counters.snapshot, 0);
  fetchRoute = (url, init) => live.handle(url, init);
}

// ================= 8. queries and sort are part of the walk; a late page never lands in another query =================
{
  await open('');
  const old = vm.runInContext('adminLive.next.person', context);
  assert.ok(old);
  location.href = 'https://admin.test/admin/people?q=' + enc('page');
  await call('adminRender');
  assert.ok(vm.runInContext('adminLive.nextPersonKey', context).includes('page'), 'the cursor belongs to the query it was minted for');
  vm.runInContext('adminLive.nextPersonKey = JSON.stringify(["other","relevance"])', context);
  const before = requests.length;
  assert.equal(await call('onAdminMore', 'person'), null, 'a cursor of another query is dropped, never sent');
  assert.equal(requests.length, before);
  assert.equal(vm.runInContext('adminLive.next.person', context), null);
}


// ================= 8b. hostile text is escaped; look-alike portrait hosts never become <img> =================
{
  const evil = '<img src=x onerror=alert(1)>"\'&';
  const real = (await fetchJson('/api/admin/person-id/' + enc(SURVIVOR))).body;
  const hostile = value => (Array.isArray(value) ? value.map(hostile) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hostile(v)])) : typeof value === 'string' && !/^(admin-|person:|https:|tmdb|wikidata|canonical|legacy|found|ok|actor|director)/.test(value) ? evil : value);
  const body = reference => { const copy = hostile(JSON.parse(JSON.stringify(real))); copy.person.personId = real.person.personId; copy.person.records = real.person.records; copy.portrait = {...hostile(real.portrait), reference, status: real.portrait.status, source: evil}; return copy; };
  const render = reference => record(call('adminPersonDetailPanel', {detail: call('adminPersonDetailView', {ok: true, status: 200, error: null, body: body(reference)}), films: null}, {q: '', kind: 'person', id: 'x', queue: '', sort: ''}));
  const html = render('https://image.tmdb.org/t/p/w500/a.jpg');
  assert.doesNotMatch(html, /<img src=x|onerror=alert\(1\)>|"onerror/i, 'a hostile name, alias, key and portrait source never become markup');
  assert.ok((html.match(/&lt;img src=x onerror=alert\(1\)&gt;/g) || []).length >= 2, 'the hostile text is shown escaped in several fields');
  assert.equal((html.match(/<img\b/g) || []).length, 1, 'only the one portrait image');
  assert.match(html, /<img src="https:\/\/image\.tmdb\.org\/t\/p\/w500\/a\.jpg" alt="Портрет: &lt;img/);
  for (const bad of ['https://image.tmdb.org.evil.com/x.jpg', 'https://image.tmdb.org@evil.com/x.jpg', 'https://image.tmdb.org:444/x.jpg', 'https://user:pw@image.tmdb.org/x.jpg', 'HTTPS://image.tmdb.org/x.jpg', '//evil.com/x.jpg', 'http://image.tmdb.org/x.jpg', 'https://image.tmdb.org', 'https://commons.wikimedia.org/wiki/File:X.jpg', 'https://evil.com/https://image.tmdb.org/x.jpg', 'https://image.tmdb.org/x"onerror=1']) {
    assert.equal(call('adminPersonPortraitUrl', bad), null, bad);
    const out = render(bad);
    assert.equal((out.match(/<img\b/g) || []).length, 0, 'text branch, no image: ' + bad);
    assert.doesNotMatch(out, /data-admin-person-portrait/, 'a portrait that may not be shown is not on the card: ' + bad);
  }
  assert.equal(call('adminPersonPortraitUrl', 'https://upload.wikimedia.org/wikipedia/commons/a/a.jpg'), 'https://upload.wikimedia.org/wikipedia/commons/a/a.jpg');
}

// A hit on a former name is never a normal match (ADR 0270).
{
  const row = {id: 'person:x/1', name: 'Новое Имя', roles: ['actor'], canonicalPerson: true, verdict: 'found', matched: {kind: 'name', term: 'Старое <b>'}};
  assert.match(call('adminPersonHit', {...row, matchedStale: true}, {kind: 'person', id: ''}), /<small class="pl-former">совпало с прежним именем «Старое &lt;b&gt;»<\/small>/);
  assert.doesNotMatch(call('adminPersonHit', row, {kind: 'person', id: ''}), /прежним/);
}

// ================= 8b. AIR-1253: «Фильмы» and «Ты видел» beside the portrait, by the counter of the public Person page
{
  const body = await (await live.handle(new URL('https://admin.test/api/admin/person-id/' + enc(SURVIVOR)), {method: 'GET'})).json();
  assert.equal(body.person.counters.films, 50, 'distinct Films of both merged records');
  assert.equal(body.person.counters.watched, null, 'an authority that cannot be read is unknown, never zero');
  const facts = counters => call('adminPersonFacts', {roles: ['director', 'actor'], counters});
  assert.equal(facts({films: 9, watched: 6}), '<dl class="pc-credits"><div><dt>Роли</dt><dd>режиссёр, актёр</dd></div><div><dt>Фильмы</dt><dd>9</dd></div><div><dt>Ты видел</dt><dd>6</dd></div></dl>');
  assert.match(facts({films: 9, watched: 0}), /Ты видел<\/dt><dd>0</);
  assert.doesNotMatch(facts({films: null, watched: null}), /Фильмы|Ты видел/);
}

// ================= 9. the whole UI is read-only, GET-only, snapshot-free and offline =================
{
  // AIR-982 S6a: the owner editor block (plain buttons and one text field, tests/admin-person-owner-page.mjs) is the ONE write block of the card; everything outside it stays read-only.
  const OWNER_BLOCK = /<section class="pj-name"[\s\S]*?<\/section>|<section class="admin-merge-editor"[\s\S]*?<\/div><\/section>/g;
  for (const html of allMarkup.map(item => item.replace(OWNER_BLOCK, ''))) {
    assert.doesNotMatch(html, /<form|<input|<textarea|<select|contenteditable|method=|name="person-name|admin-name-form|data-title-review|<button type="submit"/i, 'no write control in the Person group or card');
    for (const button of html.match(/<button[^>]*>/g) || []) assert.match(button, /data-admin-more="person"|data-nameless-more|data-admin-person-restart|data-admin-person-films-(more|restart)/, 'only read-side buttons: ' + button);
  }
  assert.ok(allMarkup.length > 20);
  assert.ok(requests.every(request => request.method === 'GET'), 'GET only');
  assert.ok(requests.every(request => !/[?&]pin=/.test(request.path)), 'no snapshot pin on any Person read');
  assert.ok(requests.every(request => !/\/api\/admin\/people/.test(request.path)), 'the snapshot people routes are never called in canonical mode');
  for (const r of [live]) {
    assert.equal(r.counters.snapshot, 0, 'no snapshot read');
    assert.equal(r.counters.fetch, 0, 'no provider lookup, no network');
    assert.equal(r.stats.written, 0, 'zero database writes');
    assert.ok(r.counters.statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements reach the database');
  }
  // no programme scan and no legacy cache in the UI path
  for (const file of ['src/admin/person-client.js', 'src/admin/person-view.js']) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /\/api\/admin\/people|adminLoadSnapshot|programme\.json|localStorage|sessionStorage|caches\.|method:\s*'(POST|PUT|PATCH|DELETE)'/, file);
}
// ================= 10. an old quality-queue link opens the canonical Person card in «Люди» (AIR-1110) =================
{
  const before = requests.length;
  location.href = 'https://admin.test/admin?queue=localization-missing&kind=person&id=' + enc(TA);
  fetchRoute = (url, init) => live.handle(url, init);
  await call('adminRender');
  const html = card();
  assert.match(html, /data-admin-person-detail="found"/);
  assert.match(html, /data-owner-editor/);
  assert.match(html, /data-merge-editor/);
  assert.doesNotMatch(html, /admin-name-form|queue=/);
  assert.ok(requests.slice(before).every(request => !/queue=|\/api\/admin\/(people|films|overview)/.test(request.path)), 'no queue is read');
}

console.log('admin-person-page: ok');
