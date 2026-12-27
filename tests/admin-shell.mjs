// The /admin page on the live read API: the page bundle runs against a DOM stand-in, its fetch goes to the Worker bundle
// over an R2 stand-in with a published generation. Covers the search and queue state in the URL, history, the detail
// view, pagination, and the three distinct states the owner must tell apart: empty, error, stale snapshot.
import fs from 'node:fs';
import vm from 'node:vm';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import {installAdminDictionaryFixture} from './film-metadata-fixture.mjs';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {bundleAdmin} from '../src/admin/bundle.js';
import {scoped,scopedImports} from '../scripts/bundle-scope.mjs';
import {standinLiveReader} from './support/admin-live-standin.mjs';

const html = fs.readFileSync('public/admin.html', 'utf8');
const page = fs.readFileSync('public/return-home.js', 'utf8') + '\n' + fs.readFileSync('public/admin.js', 'utf8');
const client = fs.readFileSync('src/admin/client.js', 'utf8');
const titleClient = fs.readFileSync('src/admin/film-title-client.js', 'utf8');
const css = fs.readFileSync('public/admin.css', 'utf8');
const movie = fs.readFileSync('public/app.js', 'utf8');
const movieHtml = fs.readFileSync('public/index.html', 'utf8');
const worker = fs.readFileSync('src/worker.js', 'utf8');
const build = fs.readFileSync('build.mjs', 'utf8');
const nameClient = fs.readFileSync('src/admin/person-name-client.js', 'utf8');
const metadataClient = fs.readFileSync('src/admin/film-metadata-client.js', 'utf8');
const personClient = fs.readFileSync('src/admin/person-client.js', 'utf8');
const personView = fs.readFileSync('src/admin/person-view.js', 'utf8');
const mergeParts = ['src/admin/person-owner-view.js', 'src/admin/person-owner-client.js', 'src/admin/person-merge-view.js', 'src/admin/person-merge-client.js'].map(f => fs.readFileSync(f, 'utf8')).join('\n');
const bundle = bundleAdmin([client, titleClient, metadataClient, fs.readFileSync('src/admin/film-letterboxd-check-client.js', 'utf8'), fs.readFileSync('src/admin/film-tmdb-replace-client.js', 'utf8'), fs.readFileSync('src/admin/film-removal-client.js', 'utf8'), nameClient, personClient, personView, mergeParts, page]);

// Static boundary: the page is owner-only through the existing Access session. The catalogue reads are GET. The one
// write in this bundle is the confirmed film title. No token, no other API.
assert.doesNotMatch(html, /демонстрационные|Это демонстрационные данные/i);
for (const id of ['admin-search', 'admin-results', 'admin-detail', 'admin-empty', 'admin-empty-text', 'admin-error', 'admin-loading']) assert.match(html, new RegExp(`id="${id}"`), id);
assert.ok(html.indexOf('id="admin-search"') < html.indexOf('id="admin-results"'));
assert.doesNotMatch(html, /admin-queues|admin-population|admin-stale|Очеред|Снимок программы|внешний id/i, 'no queue panel, population switch, snapshot line or ids (AIR-1110)');
assert.match(html, /<script src="\/admin\.js"><\/script>/);
assert.doesNotMatch(html, /type="module"|fetch\(|\/api\/|programme\.json/);
assert.match(client, /const ADMIN_API='\/api\/admin'/);
assert.match(build, /src\/admin\/film-title-client\.js/);
assert.match(build, /src\/admin\/film-metadata-client\.js/);
assert.match(build, /src\/admin\/person-name-client\.js/);
assert.doesNotMatch(client, /method:\s*['"]POST/, 'the shared read client stays GET');
assert.equal((bundle.match(/method:\s*'POST'/g) || []).length, 6, 'the catalogue bundle posts the film title, the film metadata, the Film Letterboxd check, the TMDB id replacement, the catalogue removal and the person name');
assert.match(bundle, /X-IPTV-Admin-Action':'film_metadata_owner'/);
assert.match(bundle, /X-IPTV-Admin-Action':'film_title_review'/);
assert.match(bundle, /\/name-review/);
assert.match(bundle, /X-IPTV-Admin-Action':'person_name_review'/);
const bundleWithoutWrites = bundle.replaceAll("method:'POST'", 'method:read');
assert.doesNotMatch(bundleWithoutWrites, /admin-query|\/api\/enrichment|\/api\/sync|\/mcp|localStorage|sessionStorage|Authorization|Bearer|programme\.json|method:\s*['"](?:POST|PUT|PATCH|DELETE)/);
assert.doesNotMatch(page, /\bfetch\(/, 'the page script reaches the API only through the client');
assert.match(html, /<title>Админка: Фильмы · В эфире<\/title>/);
assert.match(html, /<h1 id="admin-catalog-page-title"><span class="admin-title-films">Фильмы<\/span><span class="admin-title-people">Люди<\/span><\/h1>/);
assert.match(html, /var path = location\.pathname/);
assert.match(build, /assets\['\/admin\/films'\]=assets\['\/admin'\]/);
assert.match(build, /assets\['\/admin\/people'\]=assets\['\/admin'\]/);
assert.ok(html.indexOf('<title>Админка: Фильмы · В эфире</title>') < html.indexOf('documentElement.classList.add'), 'the route class is set from the head, before the body');
assert.ok(html.indexOf('id="admin-catalog-page-title"') < html.indexOf('class="admin-views"'), 'the page heading sits above the nav');
assert.doesNotMatch(html, /admin-health|Здоровье данных/, 'the data health page is retired');
assert.match(bundle, /credentials:'same-origin'/);
assert.doesNotMatch(movie, /admin-query|\/admin/);
assert.doesNotMatch(movieHtml, /id="admin-search"|admin-query/);
assert.match(worker, /const filmDocument=\/\^\\\/film\\\/\(\[\^\/\]\{1,1024\}\)\$\/\.exec\(url\.pathname\);\s*const page=url\.pathname==='\/events'\?'\/':filmDocument\?'\/':url\.pathname/);
assert.match(worker, /\/api\/admin\//);
assert.doesNotMatch(worker, /pathname==='\/admin'\?'\/'/);
assert.match(worker, /request\.method==='GET'\|\|request\.method==='HEAD'\)&&url\.pathname==='\/admin\/limbo'/);
assert.match(build, /assets\['\/admin'\]=\{body:fs\.readFileSync\('public\/admin-overview\.html'/);
assert.match(build, /assets\['\/admin\/limb'\]/);
assert.doesNotMatch(build, /assets\['\/admin\/limbo'\]/);
assert.match(build, /bundleAdmin\(\[appScript\.slice\(letterboxdFrom,letterboxdTo\),fs\.readFileSync\('src\/admin\/client\.js','utf8'\),fs\.readFileSync\('src\/admin\/film-title-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/film-metadata-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/film-letterboxd-check-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/film-tmdb-replace-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/film-removal-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-name-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-view\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-owner-view\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-owner-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-merge-view\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-merge-client\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-missing-names\.js','utf8'\),fs\.readFileSync\('src\/admin\/person-duplicates\.js','utf8'\),fs\.readFileSync\('public\/admin\.js','utf8'\)\]\)/);
const limboHtml = fs.readFileSync('public/admin-limbo.html', 'utf8');
const letterboxdHtml = fs.readFileSync('public/admin-letterboxd.html', 'utf8');
const identityHtml = fs.readFileSync('public/admin-identity.html', 'utf8');
const expectedNav = [['/admin', 'Панель управления'], ['/admin/films', 'Фильмы'], ['/admin/people', 'Люди'], ['/admin/letterboxd', 'Архив Letterboxd'], ['/admin/limb', 'Лимб'], ['/admin/identity', 'Идентификация'], ['/admin/channels', 'Каналы'], ['/admin/settings', 'Настройки']];
for (const [name, source] of [['admin', html], ['letterboxd', letterboxdHtml], ['limb', limboHtml], ['identity', identityHtml]]) {
  const nav = source.match(/<nav class="admin-views"[^>]*>[\s\S]*?<\/nav>/);
  assert.ok(nav, name);
  const links = [...nav[0].matchAll(/<a\b([^>]*)>([^<]*)<\/a>/g)].map(match => [match[1].match(/href="([^"]+)"/)[1], match[2]]);
  assert.deepEqual(links, expectedNav, name);
  assert.equal((source.match(/<nav class="admin-views"/g) || []).length, 1, name);
  assert.ok(source.indexOf('class="admin-workspace"') < source.indexOf('<nav class="admin-views"') && source.indexOf('<nav class="admin-views"') < source.indexOf('class="admin-main"'), name);
  assert.doesNotMatch(source, /Лимбо|view=health|href="\/admin\/limbo"/, name);
  assert.match(source, /<script src="\/status-footer\.js"><\/script>/, name);
  assert.doesNotMatch(source, /src="\/app\.js"/, name);
  assert.ok(source.indexOf('</main>') < source.indexOf('src="/status-footer.js"'), name);
}
assert.match(build, /assets\['\/status-footer\.js'\]=\{body:fs\.readFileSync\('public\/status-footer\.js','utf8'\),type:'text\/javascript'\}/);
assert.doesNotMatch(fs.readFileSync('public/admin-actions.html', 'utf8'), /status-footer\.js/);
assert.match(css, /\.admin-workspace\{display:grid;grid-template-columns:215px minmax\(0,1fr\)/);
assert.match(css, /\.admin-main\{min-width:0\}/);
assert.match(css, /\.admin-views\{display:flex;flex-direction:column;[^}]*border-right:1px solid var\(--line\)/);
assert.match(css, /\.admin-views a\[aria-current=page\]\{[^}]*font-weight:650/);
assert.match(css, /@media\(max-width:1130px\)\{\.admin-workspace\{grid-template-columns:180px minmax\(0,1fr\)/);
assert.match(css, /@media\(max-width:760px\)\{\.admin-workspace\{display:flex;flex-direction:column;align-items:stretch/);
assert.match(css, /@media\(max-width:760px\)\{[^}]*\}\.admin-views\{align-self:stretch;width:100%/);
assert.doesNotMatch(css, /\.admin-views\{[^}]*overflow-x:auto/);
assert.doesNotMatch(css, /\.admin-views a\{[^}]*white-space:nowrap/);
assert.match(build, /src\/domain\/admin-query\.js/);
assert.match(css, /overflow-wrap:anywhere/);
assert.match(css, /minmax\(0,1fr\)/);
assert.match(css, /html\.admin-is-people \.admin-title-films\{display:none\}/);
assert.match(css, /\.admin-state-stale/);
assert.match(css, /\.admin-more/);

// The Worker over an R2 stand-in with one published generation.
const records = new Map(), etags = new Map();
let requests = [];
const bucket = {
  async get(key) {
    if (!records.has(key)) return null;
    const text = JSON.stringify(records.get(key));
    return {etag: etags.get(key) || 'e-' + key, uploaded: new Date('2026-10-29T10:00:00.000Z'), json: async () => JSON.parse(text), text: async () => text};
  },
  async put() {throw new Error('the admin page never writes');},
  async list() {throw new Error('the admin page never lists');},
};
const workerContext = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, Date, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, Uint32Array, DataView, atob, btoa, crypto: webcrypto, console, setTimeout, structuredClone, Number, Math,
  ASSETS: {}, INITIAL_PERSONAL_RATINGS: {},
  FILM_TITLE_DICTIONARY: [{id: 'north', tmdbId: '900001', original: 'North Bridge', title: 'Северный мост', sources: ['https://www.wikidata.org/wiki/Q1'], aliases: ['Мост на севере'], status: 'verified'}],
  PERSON_NAME_DICTIONARY: [{id: 'director/lea-nord', original: 'Lea Nord', name: 'Лея Норд', aliases: ['Л. Норд'], status: 'verified', verification_basis: 'user_supplied', source_url: null}],
  fetch: async () => {throw new Error('the Worker makes no outbound request for the admin page');}});
for (const file of ['src/domain/film-person.js', 'src/domain/prediction-versions.js', 'src/domain/film-history.js', 'src/domain/profile-impact.js', 'src/domain/prediction-compatibility.js', 'src/domain/fingerprint-compatibility.js', 'src/domain/scored-resolution.js', 'src/domain/resolution-acceptance.js', 'src/sources.js', 'src/ratings-seed.js', 'src/discovery.js', 'src/letterboxd-facts.js', 'src/domain/prediction-confidence.js', 'src/enrichment.js', 'src/letterboxd-diary.js', 'src/filter-presets.js']) vm.runInContext(fs.readFileSync(file, 'utf8'), workerContext);
vm.runInContext(fs.readFileSync('src/domain/person-name-review.js', 'utf8'), workerContext);
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'), workerContext);
vm.runInContext(fs.readFileSync('src/admin/owner-reviews.js', 'utf8'), workerContext);
vm.runInContext(fs.readFileSync('src/admin/read.js', 'utf8'), workerContext);
vm.runInContext(scoped('src/domain/data-health.js', 'DataHealth'), workerContext);
vm.runInContext(fs.readFileSync('src/admin/health.js', 'utf8') + '\n' + fs.readFileSync('src/admin/posters.js', 'utf8'), workerContext);
vm.runInContext(worker.replace('export default', 'globalThis.worker='), workerContext);
installViewIndexFixture(workerContext);
const dictionaries = installAdminDictionaryFixture(workerContext); // AIR-819
const foldText = value => vm.runInContext('FilmSearch.normalizeFilmSearchText(' + JSON.stringify(String(value ?? '')) + ')', workerContext);
const filmMatchesQuery = (film, query) => {
  const tokens = foldText(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const haystack = foldText([film.title, film.titleRu, film.original, film.id].filter(Boolean).join(' '));
  return tokens.every(token => haystack.includes(token));
};
const canonicalItem = film => ({
  filmId: 'film:' + film.id,
  title: {value: film.titleRu || film.title || film.original},
  originalTitle: film.original || null,
  year: film.year || null,
  titleState: 'resolved',
});
workerContext.FilmSearchReader = {
  async filmSearchResponse(_env, input = {}) {
    const query = typeof input.q === 'string' ? input.q : '';
    if (query.length > 200) return {http: 400, body: {contract: 'film-search/1', error: {code: 'invalid_request', reason: 'query_too_long'}}};
    const matched = canonicalCorpus.filter(film => filmMatchesQuery(film, query));
    const limit = Math.max(1, Math.min(25, Number(input.limit) || 25));
    const offset = input.cursor && /^\d+$/.test(String(input.cursor)) ? Number(input.cursor) : 0;
    const slice = matched.slice(offset, offset + limit);
    const next = offset + slice.length < matched.length ? String(offset + slice.length) : null;
    return {http: 200, body: {contract: 'film-search/1', items: slice.map(canonicalItem), next}};
  },
};
workerContext.FilmDetailRoute = {
  async filmDetailVerdict(env, segment, deps = {}) {
    let raw = String(segment || '');
    try { raw = decodeURIComponent(raw); } catch {}
    const stored = raw.startsWith('film:') ? raw.slice(5) : raw;
    const film = canonicalCorpus.find(item => item.id === stored);
    if (!film) return {contract: 'film-detail/1', verdict: 'absent', reason: 'not_found', apiStatus: 404, htmlStatus: 404};
    const filmId = 'film:' + film.id;
    if (typeof deps.identity === 'function') await deps.identity(stored);
    const claims = [];
    if (film.id) claims.push({scheme: 'letterboxd', value: film.id});
    if (film.tmdbId) claims.push({scheme: 'tmdb', value: String(film.tmdbId)});
    return {
      contract: 'film-detail/1',
      verdict: 'found',
      filmId,
      apiStatus: 200,
      htmlStatus: 200,
      display: {title: {value: film.titleRu || film.title || film.original, tier: 'resolved'}, original: film.original || null},
      claims,
      permalink: '/film/' + encodeURIComponent(filmId),
      sections: {metadata: {state: 'resolved'}, credits: {state: 'resolved'}},
    };
  },
};
workerContext.AdminLiveReader = standinLiveReader(() => canonicalCorpus, {
  titleOf: film => (film.titleStatus === 'verified' || film.id === 'north' ? {tier: 'reviewed', value: film.titleRu || film.title, source: 'dictionary'} : film.titleRu ? {tier: 'automatic', value: film.titleRu, source: 'wikidata'} : {tier: 'none', value: null, source: null}),
});
workerContext.FilmAggregateResolver = {
  IDENTITY_FENCE_STATEMENTS: 1,
  createStatementBudget() { return {reserve() { return true; }}; },
  async resolveFilmIdentity(_env, input) {
    const filmId = String(input || '').startsWith('film:') ? String(input) : 'film:' + String(input || '');
    return {verdict: 'found', filmId};
  },
  async fenceFilmIdentity() { return {ok: true}; },
};

// ADR 0273: the Film queues are live reads of D1 facts. The page is what this test proves, so the reader is a stand-in over the same corpus (the reader itself: tests/admin-live-film-queues.mjs).
const liveRecord = film => ({id: 'film:' + film.id, storedId: film.id, key: film.id, filmId: 'film:' + film.id, mapping: 'mapped', preferred: film.titleRu || null, originalTitle: film.original || null, epgTitle: null, year: film.year || null,
  localization: {status: film.id === 'north' ? 'reviewed' : !film.titleRu ? 'missing' : film.titleStatus === 'provisional' ? 'provisional' : 'reviewed'}, identity: {status: film.tmdbId ? 'resolved' : 'unresolved'}, metadata: {status: film.metadataAt ? 'present' : 'missing', failed: false, enrichmentState: false},
  localizationConflicts: [], externalIds: []});
const liveAt = '2026-10-29T10:00:00.000Z';
// AIR-1025: the Person queues are live reads too (tests/admin-live-person-queues.mjs).
const livePerson = (id, status) => ({id: 'person:' + id, preferred: null, original: id, localization: {status}, localizationConflicts: [], externalIds: []});
const livePeople = [livePerson('actor/extra', 'missing'), livePerson('actor/mira-sol', 'provisional'), livePerson('director/lea', 'provisional')];
let liveHealthFailure = null;
let livePersonPage = null;
workerContext.AdminLiveReader = {
  ...workerContext.AdminLiveReader, // the review record stand-in above (AIR-1027)
  adminLiveProgrammeSource() {},
  async readAdminLiveProgramme(_env, {kind, health = false} = {}) {
    if (health && liveHealthFailure) throw Object.assign(new Error(liveHealthFailure), {code: liveHealthFailure});
    if (!health) return {items: kind === 'person' ? livePeople : canonicalCorpus.map(liveRecord), unavailable: {}, runId: 'live-run', readAt: liveAt};
    // AIR-1028: Health reads the trusted claims and what the metadata row holds, over the published run of this world.
    const claim = (scheme, value) => ({scheme, value: String(value), trusted: true, conflicting: false});
    return {unavailable: {}, runId: G1, readAt: liveAt, publishedAt: new Date().toISOString(), items: canonicalCorpus.map(film => ({...liveRecord(film),
      externalIds: [claim('letterboxd', film.id), ...(film.tmdbId ? [claim('tmdb', film.tmdbId)] : [])],
      ...(film.metadataAt ? {stored: {peopleVersion: 1, synopsisPresent: true, creditsPresent: true, genres: film.genres || []}} : {})}))};
  },
  async readAdminLivePersonQueue(_env, {queue, after}) { if (livePersonPage) return livePersonPage(queue, after); return {items: livePeople.filter(record => ({'localization-missing': 'missing', 'localization-provisional': 'provisional'})[queue] === record.localization.status), unavailable: {}, examined: livePeople.length, total: livePeople.length, next: null, runId: 'live-run', readAt: liveAt}; },
  async readAdminLivePopulation(_env, {after}) {
    return {items: canonicalCorpus.map(liveRecord).filter(record => after === null || record.key > after).sort((a, b) => (a.key < b.key ? -1 : 1)), next: null, runId: 'live-run', readAt: liveAt};
  },
  async countAdminLiveCatalogue() { return {films: 40, people: 90, counts: {'identity-unresolved': 3, 'metadata-missing': 0, 'metadata-failed': 0, 'external-id-conflict': 0}, evaluated: 40, unavailable: {}, personUnavailable: null, readAt: liveAt}; },
  async readAdminLiveFilms(_env, members) { return {items: members, unavailable: {}}; },
};
workerContext.ASSETS['/admin'] = {body: html, type: 'text/html'};
workerContext.ASSETS['/admin/limb/all'] = {body: limboHtml, type: 'text/html'};
const aliasBucket = {async get() {throw new Error('the page alias reads nothing');}, async put() {throw new Error('the page alias writes nothing');}, async list() {throw new Error('the page alias lists nothing');}};
const aliasExecution = {waitUntil() {throw new Error('the page alias does no background work');}};
const pageResponse = (path, method = 'GET') => workerContext.worker.fetch(new Request('https://iptv.example' + path, {method}), {BUCKET: aliasBucket}, aliasExecution);
for (const [from, to] of [['/admin?q=мост', '/admin/films?q=%D0%BC%D0%BE%D1%81%D1%82'], ['/admin?kind=person&id=x', '/admin/people?kind=person&id=x'], ['/admin/health', '/admin']]) {
  const moved = await pageResponse(from);
  assert.equal(moved.status, 302, from);
  assert.equal(moved.headers.get('location'), to, from);
}
const home = await pageResponse('/admin');
assert.equal(home.status, 200);
assert.equal(await home.text(), html, 'the admin home is served as its own asset');
// ADR 0306: a filtered Limb link moves to the queues page with its filter.
const filtered = await pageResponse('/admin/limb?cause=stalled');
assert.equal(filtered.status, 302);
assert.equal(filtered.headers.get('location'), '/admin/limb/all?cause=stalled');
const limbPage = await pageResponse('/admin/limb/all?cause=stalled');
assert.equal(limbPage.status, 200);
assert.equal(limbPage.headers.get('location'), null);
assert.equal(await limbPage.text(), limboHtml);
const alias = await pageResponse('/admin/limbo?kind=observation&cause=stalled&age=14');
assert.equal(alias.status, 302);
assert.equal(alias.headers.get('location'), '/admin/limb/all?kind=observation&cause=stalled&age=14');
assert.equal(alias.headers.get('cache-control'), 'no-store');
const followed = await pageResponse(alias.headers.get('location'));
assert.equal(followed.status, 200);
assert.equal(followed.headers.get('location'), null, 'the canonical path does not redirect again');
assert.equal(await followed.text(), limboHtml);
const headAlias = await pageResponse('/admin/limbo?kind=film', 'HEAD');
assert.equal(headAlias.status, 302);
assert.equal(headAlias.headers.get('location'), '/admin/limb/all?kind=film');
const headFollowed = await pageResponse(headAlias.headers.get('location'), 'HEAD');
assert.equal(headFollowed.status, 200, 'HEAD of the canonical page is not a 404');
assert.equal(headFollowed.headers.get('location'), null);
assert.match(headFollowed.headers.get('content-type'), /text\/html/);
assert.equal(headFollowed.headers.get('cache-control'), 'no-cache');
assert.equal(await headFollowed.text(), '', 'HEAD carries the content type and an empty body');
const postedAlias = await pageResponse('/admin/limbo?kind=film', 'POST');
assert.equal(postedAlias.status, 404);
assert.equal(postedAlias.headers.get('location'), null, 'a POST to the page alias is not redirected');
const apiAlias = await pageResponse('/api/admin/limbo?cause=stalled');
assert.notEqual(apiAlias.status, 302);
assert.equal(apiAlias.headers.get('location'), null, 'the inventory API is not the page alias');

const G1 = '11111111-1111-4111-8111-111111111111', AT = '2026-10-29T10:00:00.000Z';
const mira = {id: 'actor/mira-sol', name: 'Мира Соль', original: 'Mira Sol'};
const lea = {id: 'director/lea-nord', name: 'Лея Норд', original: 'Lea Nord'};
const extra = {id: 'actor/unnamed-extra', name: 'Unnamed Extra', original: 'Unnamed Extra'};
let canonicalCorpus = [];
function seed() {
  records.clear(); etags.clear(); requests = [];
  const films = [
    {id: 'north', tmdbId: '900001', title: 'Северный мост', original: 'North Bridge', metadataAt: AT, synopsis: 's', peopleVersion: 1, year: 2021, directors: [lea], actors: [mira], shows: []},
    {id: 'quiet', tmdbId: '900002', title: 'Тихая гавань', original: 'Quiet Harbor', titleRu: 'Тихая гавань', titleStatus: 'provisional', metadataAt: AT, synopsis: 's', peopleVersion: 1, year: 2019, directors: [], actors: [extra], shows: []},
    {id: 'blank', title: 'Blank Reel', original: 'Blank Reel', year: 2024, directors: [], actors: [], shows: []},
    {id: 'same-east', tmdbId: '900201', title: 'Одинаковый рассвет', original: 'Same Dawn East', titleRu: 'Одинаковый рассвет', titleStatus: 'verified', metadataAt: AT, synopsis: 's', peopleVersion: 1, directors: [], actors: [], shows: []},
    {id: 'same-west', tmdbId: '900202', title: 'Одинаковый рассвет', original: 'Same Dawn West', titleRu: 'Одинаковый рассвет', titleStatus: 'verified', metadataAt: AT, synopsis: 's', peopleVersion: 1, directors: [], actors: [], shows: []},
  ];
  for (let index = 0; index < 30; index++) films.push({id: 'p' + String(index).padStart(2, '0'), tmdbId: String(7000 + index), title: 'Маяк ' + index, original: 'Beacon ' + index, titleRu: 'Маяк ' + index, titleStatus: 'verified', metadataAt: AT, synopsis: 's', peopleVersion: 1, directors: [], actors: [], shows: []});
  records.set('epg/published-generation.json', {phase: 'published', programmeRunId: G1}); etags.set('epg/published-generation.json', 'ptr-1');
  records.set('epg/generations/' + G1 + '/programme.json', {runId: G1, updatedAt: AT, watchlistCount: films.length, films, people: {directors: [lea], actors: [mira, extra]}, stats: {}}); etags.set('epg/generations/' + G1 + '/programme.json', 'prog-1');
  Object.assign(dictionaries, {generation: 1, titles: {quiet: {tmdbId: '900002', title: 'Тихая гавань', status: 'provisional', sources: ['https://www.wikidata.org/wiki/Q2']}}, people: {'actor/mira-sol': {name: 'Мира Соль', original: 'Mira Sol'}}});
  records.set('enrichment/prediction-queue.json', {schemaVersion: 3, programmeRunId: G1, hotPending: ['quiet'], coldPending: [], pending: ['quiet'], retries: {}, lastCheckAt: new Date(Date.now() - 3600000).toISOString(), lastBatch: {finishedAt: new Date(Date.now() - 3600000).toISOString(), stage: 'complete'}}); etags.set('enrichment/prediction-queue.json', 'queue-1');
  records.set('epg/resolver-continuation.json', {stage: 'complete', reason: null, at: new Date(Date.now() - 3600000).toISOString(), remainingChunks: 0, programmeRunId: G1, hopId: 'hop-1'}); etags.set('epg/resolver-continuation.json', 'cont-1');
  // AIR-598: the health view classifies the queue with the shared Discovery rule: a complete series is proven empty by the zero reading of its own generation.
  records.set('epg/discovery-status.json', {stage: 'complete', programmeRunId: G1, hopId: 'hop-1', finishedAt: new Date(Date.now() - 3600000).toISOString(), remaining: 0, cheapRemaining: 0, deferred: 0, waitingRetry: 0, error: null}); etags.set('epg/discovery-status.json', 'status-1');
  canonicalCorpus = films.slice();
}
seed();
let pauseAdminReads = null;
const fakeFetch = async (input, init = {}) => {
  if (pauseAdminReads) await pauseAdminReads(init, input);
  const url = new URL(String(input), 'http://127.0.0.1');
  requests.push({method: init.method || 'GET', path: url.pathname + url.search, credentials: init.credentials});
  return workerContext.worker.fetch(new Request('http://127.0.0.1' + url.pathname + url.search, {method: init.method || 'GET', headers: init.headers}), {BUCKET: bucket}, {waitUntil() {throw new Error('background work');}});
};

// DOM stand-in.
const listeners = new Map();
const attrs = new Map();
function element(selector) {
  return {
    selector,
    hidden: false,
    innerHTML: '',
    textContent: '',
    value: '',
    disabled: false,
    form: {addEventListener(type, fn) {listeners.set('form:' + type, fn);}},
    setAttribute(name, value) {attrs.set(selector + ':' + name, value);},
    getAttribute(name) {return attrs.get(selector + ':' + name) ?? null;},
    focus() {document.activeElement = this;},
    querySelector() {return null;},
    closest(sel) {return sel === 'section' && selector === '#admin-results' ? nodes.get('#admin-results-section') : null;},
    insertAdjacentHTML(position, markup) {this.innerHTML += markup;},
    remove() {this.removed = true;},
    addEventListener(type, fn) {
      const list = listeners.get(selector) || [];
      list.push({type, fn});
      listeners.set(selector, list);
    },
  };
}
const nodes = new Map(['#admin-search', '#admin-population', '#admin-queues', '#admin-results', '#admin-results-section', '#admin-detail', '#admin-loading', '#admin-error', '#admin-stale', '#admin-refresh', '#admin-empty', '#admin-detail-title', '#admin-catalog', '#admin-view-films', '#admin-view-people', '#admin-empty-text', '.admin-views', 'meta[name="description"]'].map(selector => [selector, element(selector)]));
const moreButton = element('[data-admin-more="film"]');
const filmGroup = element('[data-admin-group="film"] .admin-group-items');
const searchNode = nodes.get('#admin-search');
let searchValue = '';
let searchCaret = 0;
Object.defineProperty(searchNode, 'value', {
  get() {return searchValue;},
  set(next) {searchValue = String(next); searchCaret = searchValue.length;},
});
Object.defineProperty(searchNode, 'selectionStart', {
  get() {return searchCaret;},
  set(next) {searchCaret = next;},
});
const document = {
  body: {name: 'body'},
  activeElement: null,
  querySelector(selector) {
    if (selector === '[data-admin-more="film"]') return nodes.get('#admin-results').innerHTML.includes('data-admin-more="film"') || moreButton.removed === false ? moreButton : null;
    if (selector === '[data-admin-group="film"] .admin-group-items') return filmGroup;
    return nodes.get(selector) || null;
  },
};
const rootClasses = new Set();
document.documentElement = {classList: {
  add(name) {rootClasses.add(name);},
  remove(name) {rootClasses.delete(name);},
  toggle(name, force) {
    const on = force === undefined ? !rootClasses.has(name) : Boolean(force);
    if (on) rootClasses.add(name);
    else rootClasses.delete(name);
    return on;
  },
  contains(name) {return rootClasses.has(name);},
}};
document.title = '';
document.activeElement = document.body;
const stack = [];
let index = -1;
const windowListeners = [];
const window = {
  addEventListener(type, fn) {windowListeners.push({type, fn});},
  location: {href: 'http://127.0.0.1/admin?queue=localization-missing&kind=person&id=person:actor/mira-sol'},
  history: {
    pushState(state, _title, url) {
      stack.splice(index + 1);
      stack.push({href: new URL(url, window.location.href).href, state});
      index++;
      window.location.href = stack[index].href;
    },
    replaceState(state, _title, url) {
      const href = new URL(url, window.location.href).href;
      if (index < 0) {stack.push({href, state}); index = 0;}
      else stack[index] = {href, state};
      window.location.href = href;
    },
    back() {
      if (index <= 0) return;
      index--;
      window.location.href = stack[index].href;
      for (const item of windowListeners) if (item.type === 'popstate') item.fn();
    },
    forward() {
      if (index >= stack.length - 1) return;
      index++;
      window.location.href = stack[index].href;
      for (const item of windowListeners) if (item.type === 'popstate') item.fn();
    },
  },
};
// AIR-988: the page's timers are virtual. The debounce (ADMIN_DEBOUNCE_MS = 200) is crossed by advancing this clock, never by a real wait.
const virtualTimers = {now: 0, seq: 0, pending: new Map()};
const virtualSetTimeout = (fn, ms = 0) => {const id = ++virtualTimers.seq; virtualTimers.pending.set(id, {at: virtualTimers.now + Number(ms || 0), fn}); return id;};
const virtualClearTimeout = id => {virtualTimers.pending.delete(id);};
const elapse = ms => {
  virtualTimers.now += ms;
  for (;;) {
    const due = [...virtualTimers.pending.entries()].filter(([, timer]) => timer.at <= virtualTimers.now).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
    if (!due) return;
    virtualTimers.pending.delete(due[0]); due[1].fn();
  }
};
const ctx = vm.createContext({
  URL, URLSearchParams, document, window, history: window.history, fetch: fakeFetch, crypto: webcrypto,
  Array, Object, String, Number, Boolean, Math, JSON, Map, Set, Error, Promise, Date, Intl, RegExp,
  setTimeout: virtualSetTimeout, clearTimeout: virtualClearTimeout, AbortController, console,
});
vm.runInContext(bundle, ctx);
const run = code => vm.runInContext(code, ctx);
const settle = async () => {await run('adminLive.pending'); await new Promise(resolve => setTimeout(resolve, 0));};
const url = () => new URL(window.location.href);
const CATALOG_DESCRIPTION = 'Страница владельца: поиск фильмов по всему каталогу и карточка фильма. Название по-русски добавляется кнопкой «Добавить».';
const PEOPLE_DESCRIPTION = 'Страница владельца: поиск людей по всему каталогу и карточка человека. Русское имя добавляется кнопкой «Добавить».';
const open = id => `onAdminResult({target:{closest(selector){return selector==='[data-admin-id]'?{getAttribute(name){return {'data-admin-id':'${id}','data-admin-kind':'${id.startsWith('person:') ? 'person' : 'film'}'}[name]||null;},closest(){return null;}}:null;}},preventDefault(){this.defaultPrevented=true;},metaKey:false,ctrlKey:false,shiftKey:false,altKey:false,button:0})`;
function chrome() {
  return {
    title: document.title,
    description: attrs.get('meta[name="description"]:content'),
  };
}
const results = nodes.get('#admin-results'), detail = nodes.get('#admin-detail'), empty = nodes.get('#admin-empty'), error = nodes.get('#admin-error'), stale = nodes.get('#admin-stale'), loading = nodes.get('#admin-loading');

// 1. Initial load with an old quality-queue link: it opens the person card in «Люди», and no queue is read (AIR-1110).
await settle();
assert.match(detail.innerHTML, /data-admin-person-detail="unavailable"/);
assert.equal(detail.hidden, false);

assert.deepEqual([...new Set(requests.map(request => request.path.split('?')[0].replace(/person-id\/.*/, 'person-id')))].sort(), ['/api/admin/person-id', '/api/admin/person-search']);
assert.ok(requests.every(request => request.method === 'GET' && request.credentials === 'same-origin'), JSON.stringify(requests));
assert.deepEqual(chrome(), {title: 'Админка: Люди · В эфире', description: PEOPLE_DESCRIPTION});
assert.equal(attrs.get('#admin-view-people:aria-current'), 'page');
assert.equal(attrs.get('#admin-view-films:aria-current'), 'false');
assert.equal(attrs.get('#admin-search:aria-label'), 'Найти: имя человека');
assert.equal(loading.hidden, true);
assert.equal(error.hidden, true);

// 2. The Films section: no detail, alphabetical browse of the whole catalogue, only the Film search is read.
requests = [];
window.history.pushState(null, '', '/admin/films');
await run('onAdminHistory()');
assert.equal(detail.hidden, true);
assert.match(results.innerHTML, /data-admin-group="film"/);
assert.doesNotMatch(results.innerHTML, /data-admin-group="person"/);
assert.deepEqual(requests.map(request => request.path.split('?')[0]), ['/api/admin/film-search']);
assert.equal(chrome().title, 'Админка: Фильмы · В эфире');
assert.equal(chrome().description, CATALOG_DESCRIPTION);

// 3. Search through the debounced input: the query is in the URL at once, the request follows. Same-title Films stay two rows (no snapshot collision banner).
requests = [];
searchNode.value = 'одинаковый';
document.activeElement = searchNode;
run('onAdminSearch()');
assert.equal(url().searchParams.get('q'), 'одинаковый');
assert.deepEqual(requests, [], 'debounced');
elapse(199); await settle();
assert.deepEqual(requests, [], 'time advanced but not past the debounce: still held');
elapse(61);
await settle();
assert.deepEqual(requests.map(request => request.path.split('?')[0]), ['/api/admin/film-search']);
assert.ok(requests.some(request => request.path.startsWith('/api/admin/film-search') && !request.path.includes('pin=')), 'catalogue Film search does not send the snapshot pin');
assert.doesNotMatch(results.innerHTML, /Одинаковое название в этой выдаче/);
assert.match(results.innerHTML, /Одинаковый рассвет/);
assert.doesNotMatch(results.innerHTML, /tmdb:900201/);
assert.doesNotMatch(results.innerHTML, /tmdb:900202/);
assert.match(results.innerHTML, /data-admin-group="film"/);
assert.doesNotMatch(results.innerHTML, /Показать ещё/);
assert.equal(empty.hidden, true);
assert.equal(document.activeElement, searchNode);

// 4. Open a result, go back and forward: the detail and the search are both in the URL.
document.activeElement = document.body;
await run(`onAdminResult({target:{closest(selector){return selector==='[data-admin-id]'?{getAttribute(name){return {'data-admin-id':'film:same-east','data-admin-kind':'film'}[name]||null;}}:null;}},preventDefault(){this.defaultPrevented=true;},metaKey:false,ctrlKey:false,shiftKey:false,altKey:false,button:0})`);
assert.equal(url().searchParams.get('id'), 'film:same-east');
assert.equal(url().searchParams.get('q'), 'одинаковый');
assert.match(detail.innerHTML, /Одинаковый рассвет/);
assert.doesNotMatch(detail.innerHTML.replace(/(href|data-[\w-]+)="[^"]*"/g, '').replace('TMDB ↗', ''), /tmdb|letterboxd|900201|same-east|снимка|Технические сведения/i, 'no id, source name or snapshot line on the card');
assert.doesNotMatch(detail.innerHTML, /id="admin-name-form"/, 'a film card has no person-name form');
assert.equal(document.activeElement, nodes.get('#admin-detail-title'));
window.history.back();
await settle();
assert.equal(url().searchParams.get('q'), 'одинаковый');
assert.equal(url().searchParams.get('id'), null);
assert.equal(detail.hidden, true);
window.history.forward();
await settle();
assert.equal(url().searchParams.get('id'), 'film:same-east');
assert.match(detail.innerHTML, /Одинаковый рассвет/);

// 5. Changing the search drops the open card before the debounced read and replaces this history entry.
const readsBeforeClear = requests.length;
searchNode.value = '';
run('onAdminSearch()');
assert.equal(url().searchParams.get('q'), null);
assert.equal(url().searchParams.get('id'), null);
assert.equal(url().searchParams.get('kind'), null);
assert.equal(detail.hidden, true);
assert.equal(detail.innerHTML, '');
assert.equal(requests.length, readsBeforeClear, 'the card is cleared before the debounced read');
elapse(199); await settle();
assert.equal(requests.length, readsBeforeClear, 'time advanced but not past the debounce: still no read');
elapse(61);
await settle();
assert.equal(detail.hidden, true);
assert.equal(url().searchParams.get('id'), null);
assert.match(results.innerHTML, /data-admin-group="film"/);
assert.ok(requests.length > readsBeforeClear, 'an empty catalogue browses through film-search');
window.history.back();
await settle();
assert.equal(url().searchParams.get('q'), 'одинаковый');
assert.equal(url().searchParams.get('id'), null, 'Back returns to the search under the replaced entry');
window.history.forward();
await settle();
assert.equal(url().searchParams.get('id'), null);

// 5b. A person is another section: opening one leaves the film search, and Back restores it.
await run(open('person:actor/mira-sol'));
assert.equal(url().pathname, '/admin/people');
assert.equal(url().searchParams.get('q'), null, 'the film query does not move to «Люди»');
assert.match(detail.innerHTML, /data-admin-person-detail="unavailable"/);
window.history.back();
await settle();
assert.equal(url().pathname, '/admin/films');
window.history.pushState(null, '', '/admin/films?q=одинаковый&id=film:same-east');
await run('onAdminHistory()');

// 5d. A query with no hits, a failed read, and a late answer for the old card all leave the editor closed.
searchNode.value = 'неттакого';
run('onAdminSearch()');
assert.equal(detail.hidden, true, 'the card is gone before the empty read');
assert.equal(url().searchParams.get('id'), null);
elapse(260);
await settle();
assert.match(results.innerHTML, /Ничего не найдено/);
assert.equal(detail.hidden, true);
assert.equal(error.hidden, true);

await run(`onAdminResult({target:{closest(selector){return selector==='[data-admin-id]'?{getAttribute(name){return {'data-admin-id':'film:same-east','data-admin-kind':'film'}[name]||null;}}:null;}},preventDefault(){this.defaultPrevented=true;},metaKey:false,ctrlKey:false,shiftKey:false,altKey:false,button:0})`);
assert.match(detail.innerHTML, /Одинаковый рассвет/);
records.delete('epg/published-generation.json');
searchNode.value = 'маяк';
run('onAdminSearch()');
assert.equal(detail.hidden, true);
assert.equal(detail.innerHTML, '');
elapse(260);
await settle();
assert.equal(error.hidden, true, 'a missing programme does not hide canonical Film results');
assert.match(results.innerHTML, /Маяк/);
assert.equal(detail.hidden, true);
assert.equal(url().searchParams.get('id'), null);
seed();
window.location.href = 'http://127.0.0.1/admin?q=одинаковый';
await run('onAdminRefresh()');
await settle();

const heldReads = [];
pauseAdminReads = () => new Promise(resolve => { heldReads.push(resolve); });
window.location.href = 'http://127.0.0.1/admin?q=одинаковый&kind=film&id=film:same-east';
const lateRead = run('adminRender()');
await new Promise(resolve => setTimeout(resolve, 0));
assert.ok(heldReads.length > 0, 'the old catalogue read is still in flight');
searchNode.value = 'маяк';
run('onAdminSearch()');
assert.equal(detail.hidden, true);
assert.equal(url().searchParams.get('id'), null);
assert.equal(url().searchParams.get('q'), 'маяк');
const releaseLate = heldReads.splice(0);
pauseAdminReads = null;
for (const release of releaseLate) release();
await lateRead;
await settle();
assert.equal(detail.hidden, true, 'the late answer does not put the old card back');
assert.equal(detail.innerHTML, '');
assert.equal(url().searchParams.get('id'), null);
elapse(260);
await settle();
assert.equal(url().searchParams.get('q'), 'маяк');
assert.equal(url().searchParams.get('id'), null);
assert.equal(detail.hidden, true);
assert.doesNotMatch(detail.innerHTML, /Same Dawn|Одинаковый рассвет/);

// 5e. Escape clears the query and the card. On a narrow screen the results come back.
window.location.href = 'http://127.0.0.1/admin?q=мост&kind=film&id=film:blank';
await run('adminRender()');
await settle();
assert.match(detail.innerHTML, /Blank Reel/);
run(`onAdminKey({key:'Escape',target:{closest(){return null;}},preventDefault(){this.defaultPrevented=true;}})`);
assert.equal(url().searchParams.get('q'), null);
assert.equal(url().searchParams.get('id'), null);
assert.equal(detail.hidden, true);
await settle();
assert.equal(detail.hidden, true);
assert.equal(document.activeElement, searchNode);

window.matchMedia = query => ({matches: String(query).includes('800px'), addEventListener() {}, removeEventListener() {}});
window.location.href = 'http://127.0.0.1/admin?queue=localization-missing&kind=person&id=person:actor/mira-sol';
await run('adminRender()');
await settle();
run('adminPlaceCatalog()');
assert.equal(nodes.get('#admin-results-section').hidden, true, 'a narrow open card hides the results');
const backPending = run('onAdminDetailBack()');
assert.equal(url().searchParams.get('id'), null);
assert.equal(detail.hidden, true);
assert.equal(nodes.get('#admin-results-section').hidden, false, 'leaving the card shows the results');
await backPending;
await settle();
assert.equal(document.activeElement, searchNode);
delete window.matchMedia;

// 5f. Closing the card keeps an unknown command on that record and does not post it.
window.location.href = 'http://127.0.0.1/admin?queue=localization-missing&kind=person&id=person:actor/mira-sol';
await run('adminRender()');
await settle();
const titleCommand = {filmId: 'film:blank', requestId: 'req-keep-title', mode: 'manual', value: 'Пустая', expectedVersion: 'title-review:1:blank', effect: 'add_alias'};
run(`adminTitleHold('blank', ${JSON.stringify(titleCommand)})`);
const postsBefore = requests.filter(request => request.method !== 'GET').length;
await run('onAdminDetailBack()');
assert.equal(detail.hidden, true);
assert.equal(url().searchParams.get('id'), null);
assert.equal(requests.filter(request => request.method !== 'GET').length, postsBefore);
assert.equal(run(`adminTitleFrozen('blank', 'req-keep-title').requestId`), 'req-keep-title');
window.location.href = 'http://127.0.0.1/admin?kind=film&id=film:blank';
await run('adminRender()');
await settle();
assert.match(detail.innerHTML, /Blank Reel/);
window.location.href = 'http://127.0.0.1/admin?queue=localization-missing&kind=person&id=person:actor/mira-sol';
await run('adminRender()');
await settle();
assert.equal(run(`adminTitleFrozen('blank', 'req-keep-title').value`), 'Пустая');
assert.equal(requests.filter(request => request.method !== 'GET').length, postsBefore);
run('adminTitleDrop()');

// 6. Pagination: 25 of 30 beacons, then the rest through the film-search cursor (no snapshot pin).
window.location.href = 'http://127.0.0.1/admin?q=beacon';
await run('adminRender()');
await settle();
assert.match(results.innerHTML, /data-admin-group="film"/);
assert.match(results.innerHTML, /data-admin-more="film"/);
assert.equal(typeof run('adminLive.next.film'), 'string');
moreButton.removed = false;
filmGroup.innerHTML = '';
requests = [];
await run(`onAdminMore('film')`);
await settle();
assert.equal(requests.length, 1);
assert.match(requests[0].path, /\/api\/admin\/film-search/);
assert.match(requests[0].path, /cursor=/);
assert.equal(requests[0].path.includes('pin='), false, 'canonical continuation does not send the snapshot pin');
assert.equal((filmGroup.innerHTML.match(/class="pl-row"/g) || []).length, 5);
assert.equal(run('adminLive.next.film'), null);
assert.equal(moreButton.removed, true, 'the last page removes the button');

// 7. Empty is not an error.
window.location.href = 'http://127.0.0.1/admin?q=неттакого';
await run('adminRender()');
await settle();
assert.match(results.innerHTML, /Ничего не найдено/);
assert.equal(error.hidden, true);

// 8. Unavailable programme: canonical Film results stay; only snapshot-dependent parts are marked.
records.delete('epg/published-generation.json');
window.location.href = 'http://127.0.0.1/admin?q=beacon';
await run('adminRender()');
await settle();
assert.equal(error.hidden, true, 'a missing programme is not a whole-page Film search error');
assert.match(results.innerHTML, /Маяк/);
assert.equal(loading.hidden, true);

// 9. AIR-1025: no Admin catalogue answer is pinned, so a moved dictionary shows no stale banner in browse or in a queue.
seed();
etags.set('titles.json', 'titles-2');
window.location.href = 'http://127.0.0.1/admin?q=мост';
await run('adminRender()');
await settle();
assert.equal(error.hidden, true);
assert.match(results.innerHTML, /Северный мост/);
window.location.href = 'http://127.0.0.1/admin?q=мост';
await run('onAdminRefresh()');
await settle();
assert.match(results.innerHTML, /Северный мост/);
assert.doesNotMatch(results.innerHTML, /undefined|null · /);

// 9b. A queue left in an old link is ignored: the section opens as usual.
requests = [];
window.location.href = 'http://127.0.0.1/admin?queue=nope&population=all';
await run('adminRender()');
await settle();
assert.equal(error.hidden, true);
assert.deepEqual(requests.map(request => request.path.split('?')[0]), ['/api/admin/film-search']);
assert.doesNotMatch(requests[0].path, /queue|population/);
assert.match(css, /\.admin-state-stale\[hidden\]\{display:none\}/, 'a flex banner still honours hidden');

// 10. Escape clears the query and keeps focus in the field.
window.location.href = 'http://127.0.0.1/admin?q=мост';
await run('adminRender()');
await settle();
assert.equal(searchNode.value, 'мост', 'the field follows the URL');
run(`onAdminKey({key:'Escape',preventDefault(){this.defaultPrevented=true;}})`);
await settle();
assert.equal(url().searchParams.get('q'), null);
assert.equal(searchNode.value, '');
assert.equal(document.activeElement, searchNode);
assert.ok(requests.every(request => request.method === 'GET'));

// 11. Which answers of an owner command leave its outcome unknown.
assert.equal(run(`adminNameCommitUnknown({ok:false,status:0,error:'network'})`), true);
assert.equal(run(`adminNameCommitUnknown({ok:false,status:503,error:'readback_failed'})`), true);
assert.equal(run(`adminNameCommitUnknown({ok:false,status:500,error:'http_500'})`), true);
assert.equal(run(`adminNameCommitUnknown({ok:false,status:412,error:'version_conflict'})`), false);
assert.equal(run(`adminNameCommitUnknown({ok:false,status:409,error:'request_id_reused'})`), false);
assert.equal(run(`adminNameCommitUnknown({ok:false,status:503,error:'review_unconditional'})`), false);
assert.equal(run(`adminNameCommitUnknown({ok:false,status:503,error:'storage_unavailable'})`), false);
run(`adminDetail({mode:'ready', id:'north', kind:'film', entity:{id:'film:north', storedId:'north', preferred:'Северный мост', originalTitle:'North Bridge', aliases:[{value:'North Bridge', kind:'title', provenance:{source:'letterboxd'}}], titleReview:{version:'title-review:1:north', filmId:'film:north', preferred:{value:'Северный мост', status:'reviewed', source:'dictionary'}, options:[{value:'Северный мост', origin:'preferred', provenance:{source:'dictionary'}},{value:'Мост на севере', origin:'alias', provenance:{source:'dictionary'}},{value:'North Bridge', origin:'alias', provenance:{source:'letterboxd'}}], reviews:[]}, localization:{status:'reviewed', source:'dictionary'}, identity:{status:'resolved'}, externalIds:[], localizationConflicts:[]}})`);
assert.match(detail.innerHTML, /data-title-review/);
// AIR-635 RCA: the metadata section carries the CANONICAL record id (`film:north`), never the programme's stored id (`north`), which the metadata API answers with 404
assert.match(detail.innerHTML, /data-film-metadata data-film-id="film:north"/);
assert.doesNotMatch(detail.innerHTML, /data-film-id="north"|data-film-metadata data-stored-id/);
assert.match(detail.innerHTML, /Название по-русски<\/label><p class="pc-current" data-title-current>Северный мост<\/p><div class="pc-field"><input [^>]*data-title-manual>/);
assert.match(detail.innerHTML, /data-title-add>Добавить</);
assert.doesNotMatch(detail.innerHTML, /Сделать предпочтительным|type="radio"|Показы/);
assert.doesNotMatch(detail.innerHTML, /Технические сведения|Другие названия|dictionary|letterboxd/);
assert.doesNotMatch(detail.innerHTML, /admin-folded/);
assert.doesNotMatch(detail.innerHTML, /admin-name-form/);
assert.doesNotMatch(detail.innerHTML, /Журнал|История правок/, 'an empty film audit adds no journal');
assert.ok(detail.innerHTML.indexOf('admin-detail-title') < detail.innerHTML.indexOf('data-title-review'));
run(`adminDetail({mode:'ready', id:'care', kind:'film', entity:{id:'film:mcHk', storedId:'mcHk', preferred:'Аферистка', originalTitle:'I Care a Lot', aliases:[{value:'Мошенница', provenance:{source:'programme'}},{value:'I Care a Lot', provenance:{source:'letterboxd'}}], titleReview:{version:'title-review:1:mch', filmId:'film:mcHk', preferred:{value:'Аферистка', status:'reviewed', source:'owner', authority:'owner'}, options:[{value:'Аферистка', origin:'preferred', provenance:{source:'owner', authority:'owner'}},{value:'Мошенница', origin:'alias', provenance:{source:'programme'}},{value:'I Care a Lot', origin:'original', provenance:{source:'letterboxd'}}], reviews:[{from:{value:'Аферистка', status:'provisional'}, to:{value:'Мошенница', status:'reviewed'}, at:'2026-11-01T11:23:58.438Z', basis:'Вариант перевода'},{from:{value:'Мошенница', status:'reviewed'}, to:{value:'Аферистка', status:'reviewed'}, at:'2026-11-01T14:53:34.457Z', basis:'Это и есть главный вариант'}]}, localization:{status:'reviewed', source:'owner'}, identity:{status:'resolved'}, externalIds:[{scheme:'tmdb', value:'601666', trusted:true}], localizationConflicts:[]}})`);
const journalAt = detail.innerHTML.indexOf('title-review-journal');
assert.match(detail.innerHTML, /<details class="title-review-journal"><summary>Журнал \(2\)<\/summary>/);
assert.doesNotMatch(detail.innerHTML, /<details class="title-review-journal" open/);
assert.ok(journalAt > detail.innerHTML.indexOf('data-title-review'));
assert.match(detail.innerHTML, /Аферистка → Мошенница · 01\.11\.2026, 12:23 \(Мадрид\) · Вариант перевода/);
assert.match(detail.innerHTML, /Мошенница → Аферистка · 01\.11\.2026, 15:53 \(Мадрид\) · Это и есть главный вариант/);
assert.doesNotMatch(detail.innerHTML, /2026-11-01T|Invalid Date/);
assert.match(css, /\.title-review-journal summary/);
console.log('Admin shell: URL state, sections, history, pagination, empty and error states passed');
