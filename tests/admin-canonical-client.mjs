import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// The Admin page client (src/admin/client.js) against the real canonical Admin routes over the real schema.
// AIR-940: the Film catalogue is canonical whenever no quality queue is chosen. A leftover `search=canonical` bookmark is ignored by the page script.
// Canonical Film results and detail stand on their own: a failing or stale snapshot-dependent answer (overview, Person group, Person detail, review overlay) marks only its own part.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {corpus, counters, env, adminContext} from './support/admin-canonical-fixture.mjs';

const PIN = '2|run-1|g1|p1|||';
const route = vm.runInContext('adminReadRoute', adminContext);
let legacy = {};
const calls = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), {status});
const catalogFound = (tmdb, extra = {}) => ({
  status: 'found',
  film: {
    id: 'tmdb_' + tmdb,
    tmdbId: String(tmdb),
    canonicalIdentity: 'tmdb:' + tmdb,
    directors: [{id: 'd1', name: 'Режиссёр ' + tmdb}],
    actors: [{id: 'a1', name: 'Актёр ' + tmdb}],
    actualRating: 4,
    watched: true,
    prediction: {predictedRating: 4.2, probability4Plus: 0.75},
    shows: [],
    ...extra,
  },
});
let catalogPlan = {
  5150: catalogFound('5150'),
  949: catalogFound('949', {directors: [{id: 'd2', name: 'Майкл Манн'}], actors: [{id: 'a2', name: 'Аль Пачино'}], actualRating: null, watched: false, prediction: {predictedRating: 4.6, probability4Plus: 0.8}, shows: [{channel: 'Кино ТВ', start: '2026-12-20T18:00:00.000Z'}]}),
};
const fetchImpl = async (input, init = {}) => {
  const url = new URL(String(input), 'https://example.test');
  calls.push(url.pathname + url.search);
  if (url.pathname.startsWith('/api/catalog/film/')) {
    const tmdb = decodeURIComponent(url.pathname.slice('/api/catalog/film/'.length));
    if (typeof catalogPlan === 'function') return catalogPlan(tmdb, url);
    const body = catalogPlan[tmdb];
    if (body) return json(body, 200);
    return json({status: 'absent'}, 404);
  }
  const name = /^\/api\/admin\/(overview|people|films)/.exec(url.pathname)?.[1];
  if (url.pathname.startsWith('/api/admin/people/')) return legacy.personDetail ? legacy.personDetail(url) : json({pin: PIN, item: {id: 'person:x'}});
  if (name) {
    if (name === 'films') counters.snapshot += 1;
    if (legacy[name]) return legacy[name](url);
    return json({pin: PIN, snapshot: {films: 1}, items: [], queues: [], unavailableQueues: [], nextCursor: null});
  }
  return route(new Request(url, {method: init.method || 'GET'}), env, url);
};
const source = fs.readFileSync('src/admin/client.js', 'utf8');
assert.doesNotMatch(source, /ADMIN_CANONICAL_CONSUMER_ENABLED/, 'the temporary consumer constant is retired');
assert.match(source, /function adminCanonicalOn\(state\)\{return !!state&&!state\.queue;\}/, 'canonical Film search is the catalogue default; a queue keeps the snapshot');
const make = text => { const context = vm.createContext({URLSearchParams, URL, Promise, Object, Array, Number, String, Map, Set, JSON, fetch: fetchImpl, AbortController, console, crypto: webcrypto}); vm.runInContext(text, context); return context; };
const on = make(source);
const run = (context, name, ...args) => vm.runInContext(name, context)(...args);
const load = (state, options = {}, context = on) => run(context, 'loadAdminLive', state, {fetch: fetchImpl, ...options});
const more = (state, kind, cursor, context = on) => run(context, 'loadAdminMore', state, kind, cursor, {fetch: fetchImpl});
const base = {view: 'catalog', q: '', queue: '', kind: 'film', id: '', canonical: false, sort: ''};
const ids = list => JSON.stringify(Array.from(list, item => item.id));

// ---- boundary: no queue means canonical even when the leftover flag is false -----------------------------------------------------------------------------------------------
{
  calls.length = 0;
  assert.equal(run(on, 'adminCanonicalOn', {...base, canonical: false}), true);
  assert.equal(run(on, 'adminCanonicalOn', {...base, queue: 'metadata-missing', canonical: true}), false);
  const view = await load({...base, q: 'нигде'});
  assert.equal(view.mode, 'ready');
  assert.ok(calls.some(call => call.includes('film-search')), 'the catalogue uses the canonical search without a URL opt-in');
  assert.equal(calls.some(call => call.startsWith('/api/admin/films?')), false, 'no snapshot film search stands in for the catalogue');
  counters.snapshot = 0;
}

// ---- search, browse, sort -----------------------------------------------------------------------------------------------------------------------------------------------------
{
  calls.length = 0;
  const view = await load({...base, q: 'нигде', canonical: true});
  assert.equal(view.mode, 'ready');
  assert.equal(ids(view.filmResults), JSON.stringify(['film:n1']));
  assert.equal(view.filmResults[0].preferred, 'Нигде');
  const search = calls.find(call => call.startsWith('/api/admin/film-search'));
  assert.match(search, /sort=relevance/, 'a query defaults to relevance');
  assert.equal(/pin=/.test(search), false, 'a canonical search sends no snapshot pin');
  assert.equal(counters.snapshot, 0);
  const alpha = await load({...base, q: 'Страница', canonical: true, sort: 'alphabetical'});
  assert.ok(calls.some(call => /film-search.*sort=alphabetical/.test(call)), 'the chosen sort is sent');
  assert.ok(alpha.filmResults.length > 0);
  const browse = await load({...base, q: '', canonical: true});
  assert.equal(browse.mode, 'ready');
  assert.ok(browse.filmResults.length > 0, 'no query browses the whole catalogue alphabetically');
  assert.match(calls.filter(call => call.includes('film-search')).pop(), /sort=alphabetical/);
  assert.equal(run(on, 'adminCanonicalSort', {q: '', sort: ''}), 'alphabetical');
  assert.equal(run(on, 'adminCanonicalSort', {q: 'a', sort: ''}), 'relevance');
  assert.notEqual(run(on, 'adminCanonicalKey', {q: 'a', sort: ''}), run(on, 'adminCanonicalKey', {q: 'a', sort: 'alphabetical'}), 'the cursor owner key changes with the order');
  assert.notEqual(run(on, 'adminCanonicalKey', {q: 'a', sort: ''}), run(on, 'adminCanonicalKey', {q: 'b', sort: ''}), 'and with the query');
}
// typed id rows
{
  const found = await load({...base, q: 'tmdb_5150', canonical: true});
  assert.equal(found.filmResults[0].id, 'film:n1');
  assert.equal(found.filmResults[0].verdict, 'found');
  const absent = await load({...base, q: 'tmdb_424242', canonical: true});
  assert.equal(absent.filmResults[0].id, null);
  assert.equal(absent.filmResults[0].verdict, 'absent');
  const contested = await load({...base, q: 'tmdb_777', canonical: true});
  assert.equal(contested.filmResults[0].id, null);
  assert.match(contested.filmResults[0].verdict, /^(conflict|unverified)$/);
  assert.equal(contested.filmResults[0].requested, 'tmdb_777');
  assert.equal(/film:k[12]/.test(JSON.stringify(contested.filmResults)), false, 'no competing id');
}
// traversal: continuation pages, deduplicated by film.id, to exhaustion
{
  const state = {...base, q: '', canonical: true};
  let page = await load(state);
  let shown = Array.from(page.filmResults);
  let next = page.filmNext;
  let guard = 0;
  while (next && guard++ < 20) {
    const result = await more(state, 'film', next);
    assert.equal(result.mode, 'ready');
    const fresh = run(on, 'adminCanonicalAppend', shown, result.items);
    shown = shown.concat(Array.from(fresh));
    next = result.nextCursor;
  }
  assert.equal(new Set(shown.map(row => row.id)).size, shown.length);
  assert.equal(shown.length, corpus.length, 'every admitted Film is reached');
  // a repeated Film (a live keyset can move one) is dropped, a typed row without an id is kept once
  const repeat = run(on, 'adminCanonicalAppend', [{id: 'film:a'}, {id: null, verdict: 'absent', requested: 'x'}], [{id: 'film:a'}, {id: 'film:b'}, {id: null, verdict: 'absent', requested: 'x'}, {id: null, verdict: 'absent', requested: 'y'}]);
  assert.equal(JSON.stringify(Array.from(repeat, row => row.id || row.requested)), JSON.stringify(['film:b', 'y']));
}
// fail-closed envelope and typed outcomes
{
  const bad = body => (async () => load({...base, q: 'x', canonical: true}, {fetch: async () => json(body)}))();
  for (const body of [{contract: 'other/1', items: []}, {contract: 'film-search/1'}, {contract: 'film-search/1', items: [{kind: 'film'}]}, {contract: 'film-search/1', items: [], next: 5}, null]) {
    const view = await bad(body);
    assert.equal(view.mode, 'error', JSON.stringify(body));
    assert.equal(view.error, 'bad_envelope');
    assert.equal(view.filmResults.length, 0);
  }
  const held = await load({...base, q: 'x', canonical: true}, {fetch: async () => json({contract: 'film-search/1', error: {code: 'unavailable', reason: 'film_person_held'}}, 503)});
  assert.equal(held.mode, 'error');
  assert.equal(held.error, 'film_person_held');
  const badMore = await more({...base, q: 'x', canonical: true}, 'film', 'c');
  assert.equal(badMore.mode === 'ready' || badMore.mode === 'error', true);
  const stale = await run(on, 'loadAdminMore', {...base, q: 'heat', canonical: true}, 'film', 'garbage', {fetch: fetchImpl});
  assert.equal(stale.mode, 'error', 'a cursor that is not accepted is a typed error, never a refilled page');
  const wrongOrder = await load({...base, q: 'Страница', canonical: true});
  const first = await more({...base, q: 'Страница', canonical: true}, 'film', wrongOrder.filmNext);
  assert.equal(first.mode, 'ready');
  const mismatch = await more({...base, q: 'Страница', canonical: true, sort: 'alphabetical'}, 'film', wrongOrder.filmNext);
  assert.equal(mismatch.mode, 'error', 'a cursor of another order is refused by the reader');
}
// a queue keeps the snapshot path whole
{
  calls.length = 0;
  await load({...base, q: 'x', queue: 'metadata-missing', canonical: true});
  assert.ok(calls.some(call => call.startsWith('/api/admin/films?')));
  assert.equal(calls.some(call => call.includes('film-search') || call.includes('film-id')), false);
}

// ---- independence from the snapshot: cold and warm -----------------------------------------------------------------------------------------------------------------------------
{
  // cold programme: overview 503 and Person 503, canonical search and detail still answer
  legacy = {overview: () => json({error: 'programme_unavailable'}, 503), people: () => json({error: 'programme_unavailable'}, 503)};
  const cold = await load({...base, q: 'нигде', canonical: true, id: 'film:n1'});
  assert.equal(cold.mode, 'ready', 'a cold programme does not hide the canonical results');
  assert.equal(ids(cold.filmResults), JSON.stringify(['film:n1']));
  assert.equal(cold.canonicalDetail.verdict, 'found');
  assert.equal(cold.canonicalDetail.review.state, 'not_in_snapshot', 'the overlay answers by its own snapshot read, independent of the failed overview');
  assert.equal(cold.partial.overview, 'programme_unavailable');
  assert.equal(cold.partial.people, 'programme_unavailable');
  assert.equal(cold.entity, null);
  assert.equal(cold.pin, null, 'no snapshot pin is invented');
  // warm held pin, Person answers 409: canonical stays, only the Person group is marked
  legacy = {people: () => json({error: 'stale_pin'}, 409)};
  const warm = await load({...base, q: 'нигде', canonical: true}, {pin: PIN, queues: [{code: 'x'}]});
  assert.equal(warm.mode, 'ready');
  assert.equal(ids(warm.filmResults), JSON.stringify(['film:n1']));
  assert.equal(warm.partial.people, 'stale_pin');
  assert.equal(warm.pin, PIN, 'the held pin is kept, not dropped');
  assert.equal(warm.personResults.length, 0);
  // Person answers with another snapshot pin: not mixed in, not adopted
  legacy = {people: () => json({pin: 'other-pin', snapshot: {films: 2}, items: [{id: 'person:y'}], nextCursor: null})};
  const moved = await load({...base, q: 'нигде', canonical: true}, {pin: PIN, queues: [{code: 'x'}]});
  assert.equal(moved.partial.people, 'stale_pin');
  assert.equal(moved.personResults.length, 0, 'a Person group of another snapshot is not shown beside it');
  assert.equal(moved.pin, PIN);
  assert.equal(ids(moved.filmResults), JSON.stringify(['film:n1']));
  // snapshot answers that disagree with each other: all marked, none adopted
  legacy = {overview: () => json({pin: 'pin-a', queues: [], unavailableQueues: []}), people: () => json({pin: 'pin-b', items: [], nextCursor: null})};
  const split = await load({...base, q: 'нигде', canonical: true});
  assert.equal(split.partial.overview, 'stale_pin');
  assert.equal(split.partial.people, 'stale_pin');
  assert.equal(split.pin, null);
  // Person group failure: error text, not stale
  legacy = {people: () => json({error: 'storage_unavailable'}, 503)};
  const failed = await load({...base, q: 'нигде', canonical: true}, {pin: PIN, queues: [{code: 'x'}]});
  assert.equal(failed.partial.people, 'storage_unavailable');
  assert.equal(failed.mode, 'ready');
  // canonical search failure is explicit and never falls back to the snapshot films
  counters.snapshot = 0;
  const down = await load({...base, q: 'x', canonical: true}, {fetch: async input => String(input).includes('film-search') ? json({contract: 'film-search/1', error: {code: 'unavailable', reason: 'film_person_unavailable'}}, 503) : fetchImpl(input)});
  assert.equal(down.mode, 'error');
  assert.equal(down.error, 'film_person_unavailable');
  assert.equal(counters.snapshot, 0, 'no snapshot film search stands in for a failed canonical one');
  legacy = {};
}

// ---- detail by film.id: pin, overlay, and independent Person detail -----------------------------------------------------------------------------------------------------------
{
  const outsider = await load({...base, id: 'film:n1', canonical: true});
  assert.equal(outsider.mode, 'ready');
  assert.equal(outsider.entity, null);
  assert.equal(outsider.canonicalDetail.verdict, 'found');
  assert.equal(outsider.canonicalDetail.display.title.value, 'Нигде');
  assert.equal(JSON.stringify(outsider.canonicalDetail.aliases), JSON.stringify([{kind: 'alias', value: 'Nowhere Alias'}]));
  assert.equal(outsider.canonicalDetail.review.state, 'not_in_snapshot');
  const member = await load({...base, id: 'film:m1', canonical: true});
  assert.equal(member.entity.storedId, 'heatlid');
  assert.equal(member.pin, PIN);
  // a held pin is sent, and a held pin that differs from the snapshot read refuses the overlay and keeps the held pin and the verdict
  calls.length = 0;
  const held = await load({...base, id: 'film:m1', canonical: true}, {pin: PIN, queues: [{code: 'x'}]});
  assert.match(calls.find(call => call.startsWith('/api/admin/film-id/')), /pin=/, 'the held pin travels with the detail request');
  assert.equal(held.entity.storedId, 'heatlid');
  const other = '2|run-1|g2|p1|||';
  const stalePin = await load({...base, id: 'film:m1', canonical: true}, {pin: other, queues: [{code: 'x'}]});
  assert.equal(stalePin.mode, 'ready');
  assert.equal(stalePin.entity, null, 'no review record is attached under a different held pin');
  assert.deepEqual({...stalePin.canonicalDetail.review}, {state: 'unavailable', reason: 'stale_pin'});
  assert.equal(stalePin.canonicalDetail.verdict, 'found', 'the canonical verdict stays visible');
  assert.equal(stalePin.pin, other, 'the held pin is not replaced by the snapshot of the overlay');
  const missing = await load({...base, id: 'tmdb_424242', canonical: true});
  assert.equal(missing.entityMissing, true);
  assert.equal(missing.canonicalDetail.verdict, 'absent');
  const contested = await load({...base, id: 'tmdb_777', canonical: true});
  assert.match(contested.canonicalDetail.verdict, /^(conflict|unverified)$/);
  assert.equal(contested.canonicalDetail.filmId, null);
  calls.length = 0;
  const person = await load({...base, kind: 'person', id: 'director/x', canonical: true});
  assert.ok(calls.some(call => call.startsWith('/api/admin/people/')), 'a Person detail stays on the snapshot route');
  assert.equal(person.canonicalDetail, undefined);
  assert.equal(calls.some(call => call.startsWith('/api/catalog/film/')), false, 'a Person detail does not hydrate the catalog overlay');
}

// ---- catalog overlay: one trusted movie TMDB claim hydrates the same row Main uses --------------------------------
{
  assert.equal(run(on, 'adminCatalogOverlayTmdb', {verdict: 'found', claims: [{scheme: 'tmdb', value: '8292'}]}), '8292');
  assert.equal(run(on, 'adminCatalogOverlayTmdb', {verdict: 'redirected', claims: [{scheme: 'letterboxd', value: '20o6'}, {scheme: 'tmdb', value: '8292'}]}), '8292');
  assert.equal(run(on, 'adminCatalogOverlayTmdb', {verdict: 'found', claims: [{scheme: 'tmdb', value: '1'}, {scheme: 'tmdb', value: '2'}]}), null, 'several movie claims never guess');
  assert.equal(run(on, 'adminCatalogOverlayTmdb', {verdict: 'found', claims: [{scheme: 'tmdb', value: '08292'}]}), null, 'a leading zero is not a catalog key');
  assert.equal(run(on, 'adminCatalogOverlayTmdb', {verdict: 'found', claims: []}), null);
  assert.equal(run(on, 'adminCatalogOverlayTmdb', {verdict: 'absent', claims: [{scheme: 'tmdb', value: '8292'}]}), null);
  calls.length = 0;
  const outsider = await load({...base, id: 'film:n1', canonical: true});
  assert.ok(calls.some(call => call === '/api/catalog/film/5150'), 'the outsider Film hydrates through its trusted TMDB claim');
  assert.equal(outsider.canonicalDetail.review.state, 'not_in_snapshot');
  assert.equal(outsider.canonicalDetail.catalogOverlay.state, 'found');
  assert.equal(outsider.canonicalDetail.catalogOverlay.film.actualRating, 4);
  assert.equal(outsider.canonicalDetail.catalogOverlay.film.directors[0].name, 'Режиссёр 5150');
  assert.deepEqual(outsider.canonicalDetail.catalogOverlay.film.shows, []);
  const member = await load({...base, id: 'film:m1', canonical: true});
  assert.ok(calls.some(call => call === '/api/catalog/film/949'));
  assert.equal(member.canonicalDetail.catalogOverlay.film.prediction.predictedRating, 4.6);
  assert.equal(member.canonicalDetail.catalogOverlay.film.directors[0].name, 'Майкл Манн');
  calls.length = 0;
  const unnamed = await load({...base, id: 'film:u1', canonical: true});
  assert.equal(unnamed.canonicalDetail.verdict, 'found');
  assert.equal(unnamed.canonicalDetail.catalogOverlay, undefined, 'no TMDB claim means no catalog GET');
  assert.equal(calls.some(call => call.startsWith('/api/catalog/film/')), false);
  catalogPlan = () => json({status: 'unavailable', error: 'The catalog is not readable right now'}, 503);
  const down = await load({...base, id: 'film:n1', canonical: true});
  assert.equal(down.canonicalDetail.verdict, 'found', 'a failed overlay leaves the identity verdict');
  assert.equal(down.canonicalDetail.review.state, 'not_in_snapshot');
  assert.equal(down.canonicalDetail.catalogOverlay.state, 'unavailable');
  catalogPlan = {5150: {status: 'found', film: {id: 'tmdb_99', tmdbId: '99', canonicalIdentity: 'tmdb:99'}}};
  const mismatch = await load({...base, id: 'film:n1', canonical: true});
  assert.equal(mismatch.canonicalDetail.verdict, 'found');
  assert.equal(mismatch.canonicalDetail.catalogOverlay.state, 'error', 'a catalog row of another TMDB id is not adopted');
  catalogPlan = {5150: catalogFound('5150')};
  calls.length = 0;
  await load({...base, q: 'нигде', canonical: false});
  assert.ok(calls.some(call => call.includes('film-search')), 'a leftover canonical=false still uses the catalogue reader');
  calls.length = 0;
  await load({...base, q: 'нигде', queue: 'metadata-missing'});
  assert.equal(calls.some(call => call.startsWith('/api/catalog/film/')), false, 'a quality queue does not call the catalog overlay');
}
console.log('admin-canonical-client: ok');
