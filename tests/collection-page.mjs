// AIR-1262: the collection page. The filters its sidebar sends, over the real migration chain on a sqlite D1 stand-in; the shared saved scenarios;
// the pure parts of public/collection-page.js; the document and assets of /collections/<id> in the built Worker. Offline; no network or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {STAGE_A_OPEN_SQL, ratedFactSql, watchedFactSql} from './stage-a-consumed.mjs';
import {loadBundle, SITE} from './get-write-audit-lib.mjs';
import * as C from '../src/collections-store.js';
import {readCollection} from '../src/collections-read.js';
import {collectionFilters, PAGE_FILTERS} from '../src/collections-api.js';

const AT = '2026-12-01T00:00:00.000Z';
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const AUTHORITY = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'" + AT + "');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','" + AT + "');"
  + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";

// a: watched and rated 4.5, drama, US, started, anticipated; b: watched without a rating, comedy, FR; c: unmarked, history under its TMDB name, no country.
const file = migrated();
const film = (id, year, genres, tmdb) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:${id}',1,'${id.toUpperCase()}','${AT}');`
  + `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:${id}',1,${year},'${JSON.stringify(genres)}','{}','${AT}');`
  + `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','tmdb','${tmdb}',1,0);`;
exec(file, AUTHORITY + STAGE_A_OPEN_SQL + film('a', 2000, ['Драма'], '1001') + film('b', 2001, ['Комедия'], '1002') + film('c', 2001, ['история'], '1003')
  + ratedFactSql('film:a', 4.5) + watchedFactSql('film:b')
  + "INSERT INTO film_production_country (film_id,country_code,position) VALUES ('film:a','US',0),('film:b','FR',0);"
  + "UPDATE started_authority SET mode='d1',generation=1 WHERE id=1;INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('tmdb_1001',1,NULL,NULL,1);"
  + `INSERT INTO film_anticipation (film_id,subscribed_at,subscribed_on) VALUES ('film:a','${AT}','${AT.slice(0, 10)}');`);
const env = {DB: d1Standin(file)};
await C.createCollection(env, {id: 'collection:1', name: 'Noir', at: AT});
await C.registerSource(env, {sourceKey: 's1', name: 'One', url: 'https://example.org/1', at: AT});
for (const id of ['a', 'b', 'c']) await C.addRecommendation(env, {collectionId: 'collection:1', filmId: 'film:' + id, sourceKey: 's1', at: AT});

const deps = {
  readTitles: async (e, ids) => ({titles: new Map(ids.map(id => [id, {value: id.slice(5).toUpperCase()}]))}),
  readProgramme: async () => ({state: 'complete', marks: new Map()}),
  // a: forecast 3.6 (although my rating is 4.5); c: 4.2; b: not proven.
  predictionRatings: async () => ({ratings: new Map([['film:a', 3.6], ['film:c', 4.2]]), unknown: new Set(['film:b'])}),
};
const read = (filters, extra = {}) => readCollection(env, {id: 'collection:1', filters}, {...deps, ...extra});
const ids = async filters => (await read(filters)).items.map(item => item.filmId.slice(5)).join('');
const before = JSON.stringify(['film_anticipation', 'started_mark', 'personal_fact', 'collection_recommendation'].map(table => sql(file, `SELECT * FROM ${table}`)));

assert.equal(await ids({genre: 'Драма'}), 'a');
assert.equal(await ids({genre: 'Исторический'}), 'c', 'one genre under its two stored names');
assert.equal(await ids({country: 'FR'}), 'b');
assert.equal(await ids({started: true}), 'a');
assert.equal(await ids({anticipated: true}), 'a');
assert.equal(await ids({prediction: '4'}), 'c', 'a forecast never stands for my rating, nor my rating for a forecast');
assert.equal(await ids({rating: '4'}), 'a');
assert.equal(await ids({rating: 'none'}), 'b');
assert.equal(await ids({rating: 'low'}), '');
assert.equal(await ids({genre: 'Драма', started: true, anticipated: true, prediction: '3.5'}), 'a', 'filters combine');
assert.equal((await read({prediction: '4'})).sources.prediction, 'incomplete');
await assert.rejects(read({prediction: '4'}, {predictionRatings: undefined}), error => error.code === 'collections_filter_unavailable');
// Progress, counts and the sidebar's choices are over all members, whatever is filtered; unfiltered reads ask no filter-only fact.
const plain = await read({}), narrowed = await read({country: 'FR'});
assert.deepEqual(narrowed.progress, plain.progress);
assert.deepEqual([narrowed.total, narrowed.members, plain.progress.watched], [1, 3, 2]);
assert.deepEqual(narrowed.facets, {years: [2001, 2000], genres: ['драма', 'история', 'комедия'], countries: ['FR', 'US']});
assert.deepEqual(Object.keys(plain.sources).sort(), ['programme', 'release', 'watchlist']);
exec(file, "UPDATE started_authority SET mode='r2',generation=2 WHERE id=1;");
await assert.rejects(read({started: true}), error => error.code === 'collections_filter_unavailable', 'an unread mark store is refused, not «nothing started»');
assert.equal(JSON.stringify(['film_anticipation', 'started_mark', 'personal_fact', 'collection_recommendation'].map(table => sql(file, `SELECT * FROM ${table}`))), before, 'reads write nothing');

// The names of a query: typed, and an unknown choice is refused.
assert.deepEqual(collectionFilters({started: 'true', anticipated: true, prediction: '4', rating: 'low', country: 'FR', year: '2001'}, PAGE_FILTERS),
  {year: 2001, started: true, anticipated: true, rating: 'low', prediction: '4', country: 'FR'});
for (const bad of [{prediction: '5'}, {rating: '7'}, {country: 'fr'}, {started: 'yes'}]) assert.throws(() => collectionFilters(bad, PAGE_FILTERS), error => error.code === 'collection_invalid');

// ---- the saved scenarios: one set for every collection, without the source and the order ----
const presets = vm.createContext({URLSearchParams, URL});
vm.runInContext(fs.readFileSync('src/filter-presets.js', 'utf8'), presets);
const stored = vm.runInContext('normalizePresetQuery', presets);
const collectionStored = vm.runInContext('normalizeCollectionPreset', presets);
assert.equal(stored('page=collection&watched=no'), null, 'never in the shared document');
assert.equal(collectionStored('page=collection&watched=no&programme=archive&watchlist=1&started=1&anticipated=1&release=released&rating=low&prediction=4.5&genre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0&year=1999&country=FR&source=s1&sort=new&q=x'),
  'page=collection&watched=no&programme=archive&watchlist=1&started=1&anticipated=1&release=released&rating=low&prediction=4.5&genre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0&year=1999&country=FR');
assert.equal(collectionStored('page=collection&watched=maybe&release=unknown&country=france'), 'page=collection');

// ---- the page module ----
const page = vm.createContext({URLSearchParams, Intl, Date});
const Page = vm.runInContext(fs.readFileSync('public/collection-page.js', 'utf8') + '\n;CollectionPage', page);
const filters = Page.readFilters('watched=no&watchlist=1&source=s1&sort=sources&release=unknown&year=abc');
assert.equal(Page.query(filters), 'watched=no&watchlist=1&source=s1&sort=sources', 'an unreadable value is dropped');
assert.equal(Page.apiQuery(filters, 24, 24), 'watched=false&watchlist=true&sourceKey=s1&sort=sources&direction=desc&offset=24&limit=24');
const count = (total, members, shown, filtered) => Page.countText({total, members}, shown, filtered).join(' · ');
assert.equal(count(56, 56, 56, false), '56 фильмов');
assert.equal(count(24, 56, 24, true), 'Найдено 24 из 56 фильмов');
assert.equal(count(24, 56, 20, true), 'Найдено 24 из 56 фильмов · Показано 20 из 24 найденных');
assert.equal(count(1, 21, 1, true), 'Найдено 1 из 21 фильма');
assert.match(count(0, 56, 0, true), /^Найдено 0 из 56 фильмов · Нет фильмов/);
assert.equal(count(0, 0, 0, false), 'В списке пока нет фильмов.');
const from = Page.provenanceHTML({sources: ['s1', 'bad'], manual: true}, new Map([['s1', {name: 'One<', url: 'https://example.org/1'}], ['bad', {name: 'Two', url: 'javascript:alert(1)'}]]));
assert.match(from, /<summary>[\s\S]*2 источника[\s\S]*<li><a href="https:\/\/example\.org\/1"[^>]*>One&lt;<\/a><\/li><li>Two<\/li><\/ul><\/details><span class="collection-manual">Добавлено мной/);
assert.doesNotMatch(Page.provenanceHTML({sources: [], manual: true}, new Map()), /<details/, 'no empty dropdown');
assert.doesNotMatch(from, /javascript:/);
assert.match(Page.progressHTML({state: 'unavailable', total: 3}, null), /неизвестен/);
assert.match(Page.progressHTML({state: 'known', watched: 1, total: 3, percent: 33}, {watched: 1, released: 1, unreleased: 0, unknown: 1, unreadRelease: 0}), /1 из 3<\/strong> · 33%[\s\S]*релиз неизвестен: 1/);

// ---- a list read again: the marks of the list reach the card, and the card facts are read again ----
{
  let member = {filmId: 'film:a', title: 'A', sources: [], manual: false, watched: false, watchlist: null, rating: null, programme: null}, rarity, drawn;
  const cardReads = [], nodes = new Map(), handlers = {};
  const node = () => ({dataset: {}, classList: {add() {}, remove() {}}, innerHTML: '', value: '', querySelector: () => node(), querySelectorAll: () => [], setAttribute() {}, focus() {}});
  const part = selector => {if (!nodes.has(selector)) nodes.set(selector, node()); return nodes.get(selector);};
  const ctx = vm.createContext({URLSearchParams, Intl, Date, Set, Map, setTimeout, clearTimeout, window: {scrollTo() {}},
    PageTitle: {set() {}, of: x => x}, CatalogSearch: {GENRES: []}, FilterUI: {paintSwitch() {}, paintReset() {}}, Countries: {name: x => x},
    fetch: async url => {
      const cards = url.startsWith('/api/guide/cards');
      if (cards) cardReads.push(url);
      return {status: 200, json: async () => cards ? {films: {'film:a': {rarity}}} : {collection: {name: 'N'}, items: [member], total: 1, members: 1, next: null, sources: {}}};
    }});
  const live = vm.runInContext(fs.readFileSync('public/collection-page.js', 'utf8') + '\n;CollectionPage', ctx);
  const root = {...node(), querySelector: part, addEventListener: (type, handler) => {handlers[type] = handler;}};
  live.show(root, {navigation: 'push', id: 'collection:1', url: new URL(SITE + '/collections/collection%3A1'), replace() {},
    hooks: {card: (data, show, now, options) => {drawn = {data, options}; return '';}}});
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  await settle();
  assert.deepEqual([drawn.options.watchlist, drawn.options.rating, drawn.data.rarity, cardReads.length], [false, null, undefined, 1]);
  member = {...member, watchlist: true, watched: true, rating: 4.5}; rarity = {status: 'rare'};
  handlers.click({target: {closest: selector => selector === '[data-collection-reset]' ? {} : null}});
  await settle();
  assert.deepEqual([drawn.options.watchlist, drawn.options.rating, drawn.data.rarity?.status, cardReads.length], [true, 4.5, 'rare', 2]);
}

// ---- the document and the assets ----
const bundle = await loadBundle();
const get = path => bundle.worker.fetch(new Request(SITE + path), {}, {waitUntil() {}});
const document = await get('/collections/collection%3A1');
assert.equal(document.status, 200);
assert.match(await document.text(), /id="collection-screen"/);
for (const path of ['/collection-page.js', '/collection-page.css', '/card-about.js']) assert.equal((await get(path)).status, 200, path);

// ---- the scenarios are a second document: a release that does not know `page=collection` never reads it ----
{
  const objects = new Map(); let revision = 0;
  const BUCKET = {
    async get(key) { const hit = objects.get(key); return hit ? {etag: hit.etag, httpEtag: `"${hit.etag}"`, json: async () => JSON.parse(hit.value)} : null; },
    async put(key, value, {onlyIf = {}} = {}) {
      const hit = objects.get(key);
      if (onlyIf.etagDoesNotMatch === '*' && hit || onlyIf.etagMatches && onlyIf.etagMatches !== hit?.etag) return null;
      const etag = String(++revision); objects.set(key, {value, etag}); return {etag, httpEtag: `"${etag}"`};
    },
  };
  const route = vm.createContext({Response, Request, Headers, URL, URLSearchParams, JSON, Date, Set, crypto: globalThis.crypto});
  vm.runInContext(fs.readFileSync('src/filter-presets.js', 'utf8'), route);
  const call = async (method, path, etag, body) => {
    const request = new Request('https://iptv.example' + path, {method, headers: etag ? {'If-Match': etag} : {}, ...(body ? {body: JSON.stringify(body)} : {})});
    const response = await route.filterPresetsRoute(request, {BUCKET}, new URL(request.url));
    return {status: response.status, etag: response.headers.get('ETag'), body: await response.json()};
  };
  const main = '/api/ui/filter-presets', own = '/api/ui/collection-presets';
  assert.equal((await call('POST', main, '"none"', {name: 'Главная', query: 'started=1'})).status, 201);
  const mainBytes = objects.get('ui/filter-presets.json').value;
  assert.equal((await call('POST', main, (await call('GET', main)).etag, {name: 'x', query: 'page=collection&watched=no'})).status, 400, 'the shared document refuses the page');
  assert.equal((await call('POST', own, '"none"', {name: 'x', query: 'started=1'})).status, 400);
  const created = await call('POST', own, '"none"', {name: 'Не смотрел', query: 'page=collection&watched=no'});
  assert.equal(created.status, 201);
  const id = created.body.presets[0].id;
  const renamed = await call('PATCH', `${own}/${id}`, created.etag, {name: 'Дальше'});
  assert.deepEqual([renamed.status, renamed.body.presets[0].query], [200, 'page=collection&watched=no']);
  assert.equal(objects.get('ui/filter-presets.json').value, mainBytes, 'the document an older release reads is byte for byte untouched');
  // The older reading rule: the pages it knows, and the whole document is refused on any other.
  const older = JSON.parse(mainBytes).presets.every(item => [null, 'guide', 'films', 'people'].includes(new URLSearchParams(item.query).get('page')));
  assert.equal(older, true);
  assert.equal(route.inspectPresetDocument(JSON.parse(mainBytes)).error, undefined);
  assert.match(route.inspectPresetDocument(JSON.parse(objects.get('ui/collection-presets.json').value)).error, /unreadable/, 'in the shared document it would have broken every page');
  assert.deepEqual([...objects.keys()].sort(), ['ui/collection-presets.json', 'ui/filter-presets.json']);
  assert.equal((await call('GET', main)).body.presets.length, 1);
  assert.equal((await call('DELETE', `${own}/${id}`, renamed.etag)).body.presets.length, 0);
}

console.log('collection-page: ok');
