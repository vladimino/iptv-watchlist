// AIR-936: the Admin page client (src/admin/client.js) against the real canonical Admin routes over the real schema. The page switch is explicit
// (`state.canonical`): without it the client calls exactly the snapshot routes it called before, with it film search and detail use the canonical routes,
// the film search carries no snapshot pin and no call reaches the snapshot for it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {corpus, counters, env, adminContext} from './support/admin-canonical-fixture.mjs';

const calls = [];
const route = vm.runInContext('adminReadRoute', adminContext);
const fetchImpl = async (input, init = {}) => {
  const url = new URL(String(input), 'https://example.test');
  calls.push(url.pathname + url.search);
  if (/^\/api\/admin\/(films|people|overview)/.test(url.pathname)) {
    if (/^\/api\/admin\/films/.test(url.pathname)) counters.snapshot += 1;
    return new Response(JSON.stringify({pin: '2|run-1|g1|p1|||', snapshot: {films: 1}, items: [], queues: [], unavailableQueues: [], nextCursor: null, error: undefined}), {status: 200});
  }
  return route(new Request(url, {method: init.method || 'GET'}), env, url);
};
const client = vm.createContext({URLSearchParams, URL, Promise, Object, Array, Number, String, Map, Set, JSON, fetch: fetchImpl, AbortController, console, crypto: webcrypto});
vm.runInContext(fs.readFileSync('src/admin/client.js', 'utf8'), client);
const load = (state, options = {}) => vm.runInContext('loadAdminLive', client)(state, {fetch: fetchImpl, ...options});
const more = (state, kind, cursor) => vm.runInContext('loadAdminMore', client)(state, kind, cursor, {fetch: fetchImpl});
const base = {view: 'catalog', q: '', queue: '', kind: 'film', id: '', canonical: false};

// ---- the switch is off: the legacy calls, unchanged ---------------------------------------------------------------------------------------------------------------------------
{
  calls.length = 0;
  const view = await load({...base, q: 'нигде'});
  assert.equal(view.mode, 'ready');
  assert.ok(calls.some(call => call.startsWith('/api/admin/films?')), 'the snapshot film search is called');
  assert.equal(calls.some(call => call.includes('film-search') || call.includes('film-id')), false, 'no canonical route is called');
  counters.snapshot = 0;
}

// ---- the switch is on: search -------------------------------------------------------------------------------------------------------------------------------------------------
{
  calls.length = 0;
  const view = await load({...base, q: 'нигде', canonical: true});
  assert.equal(view.mode, 'ready');
  assert.equal(JSON.stringify(view.filmResults.map(item => item.id)), JSON.stringify(['film:n1']));
  assert.equal(view.filmResults[0].canonical, true);
  assert.equal(view.filmResults[0].preferred, 'Нигде');
  assert.equal(calls.filter(call => call.startsWith('/api/admin/film-search')).length, 1);
  assert.equal(calls.some(call => call.startsWith('/api/admin/films')), false, 'the snapshot film search is not called');
  assert.equal(/pin=/.test(calls.find(call => call.startsWith('/api/admin/film-search'))), false, 'a canonical search sends no snapshot pin');
  assert.equal(counters.snapshot, 0, 'no snapshot film search; the queue overview and the Person search keep their own snapshot routes');
}
// id query: found, absent and contested are typed rows
{
  const found = await load({...base, q: 'tmdb_5150', canonical: true});
  assert.equal(found.filmResults[0].id, 'film:n1');
  assert.equal(found.filmResults[0].verdict, 'found');
  const absent = await load({...base, q: 'tmdb_424242', canonical: true});
  assert.equal(absent.filmResults[0].id, null);
  assert.equal(absent.filmResults[0].verdict, 'absent');
  const contested = await load({...base, q: 'tmdb_777', canonical: true});
  assert.equal(contested.filmResults[0].id, null, 'a contested id has no film row and no competing id');
  assert.match(contested.filmResults[0].verdict, /^(conflict|unverified)$/);
  assert.equal(/film:k[12]/.test(JSON.stringify(contested.filmResults)), false);
}
// paging by the opaque canonical cursor to exhaustion
{
  const ids = [];
  let page = await load({...base, q: '', queue: '', canonical: true});
  assert.equal(page.filmResults.length, 0, 'no query and no queue loads nothing (the page asks for a query)');
  let state = {...base, q: 'Страница', canonical: true};
  page = await load(state);
  ids.push(...page.filmResults.map(item => item.id));
  let next = page.filmNext;
  let guard = 0;
  while (next && guard++ < 10) {
    const result = await more(state, 'film', next);
    assert.equal(result.mode, 'ready');
    ids.push(...result.items.map(item => item.id));
    next = result.nextCursor;
  }
  assert.equal(new Set(ids).size, ids.length, 'no duplicate across pages');
  assert.equal(ids.length, corpus.filter(item => /^film:p/.test(item.id)).length, 'every page film is reached');
}
// typed fault is an error view, never an empty list
{
  const bad = await load({...base, q: 'x', canonical: true, queue: ''}, {fetch: async () => new Response(JSON.stringify({contract: 'film-search/1', error: {code: 'unavailable', reason: 'film_person_held'}}), {status: 503})});
  assert.equal(bad.mode, 'error');
  assert.equal(bad.error, 'film_person_held');
  assert.equal(bad.filmResults.length, 0);
}
// a queue keeps the snapshot path even with the switch on
{
  calls.length = 0;
  await load({...base, q: 'x', queue: 'metadata-missing', canonical: true});
  assert.ok(calls.some(call => call.startsWith('/api/admin/films?')), 'queue plus query stays on the pinned snapshot');
  assert.equal(calls.some(call => call.includes('film-search')), false);
}

// ---- detail by film.id --------------------------------------------------------------------------------------------------------------------------------------------------------
{
  const outsider = await load({...base, id: 'film:n1', canonical: true});
  assert.equal(outsider.mode, 'ready');
  assert.equal(outsider.entity, null, 'a Film outside the programme has no review record');
  assert.equal(outsider.canonicalDetail.verdict, 'found');
  assert.equal(outsider.canonicalDetail.display.title.value, 'Нигде');
  assert.equal(JSON.stringify(outsider.canonicalDetail.aliases), JSON.stringify([{kind: 'alias', value: 'Nowhere Alias'}]));
  assert.equal(outsider.entityMissing, false);
  const member = await load({...base, id: 'film:m1', canonical: true});
  assert.equal(member.entity.storedId, 'heatlid', 'a published Film keeps its review record and so its owner actions');
  assert.equal(member.canonicalDetail.filmId, 'film:m1');
  assert.equal(typeof member.pin, 'string');
  const missing = await load({...base, id: 'tmdb_424242', canonical: true});
  assert.equal(missing.mode, 'ready');
  assert.equal(missing.entityMissing, true);
  assert.equal(missing.canonicalDetail.verdict, 'absent');
  const contested = await load({...base, id: 'tmdb_777', canonical: true});
  assert.equal(contested.mode, 'ready');
  assert.match(contested.canonicalDetail.verdict, /^(conflict|unverified)$/);
  assert.equal(contested.canonicalDetail.filmId, null);
  const person = await load({...base, kind: 'person', id: 'director/x', canonical: true});
  assert.ok(calls.some(call => call.startsWith('/api/admin/people/')), 'a Person detail stays on the snapshot route');
  assert.equal(person.canonicalDetail, undefined);
}
console.log('admin-canonical-client: ok');
