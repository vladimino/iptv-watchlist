import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S4 (ADR 0270 decision 5): the Admin Person routes GET /api/admin/person-search, /person-id/<segment> and /person-id/<segment>/filmography over the REAL reader, detail route and S7 read model, loaded the way
// tests/admin-canonical-search.mjs loads the Film routes: `src/admin/read.js` alone in a bare context with a counting stand-in for the snapshot loader. Proves: no snapshot read, no write, no R2 object, no provider
// call, the typed states through HTTP, mode branching, method refusal, and that the Film routes and the snapshot people routes keep their own dispatch. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {world, canonize, seedPerson, bulkPersons, ownerName, films, credit, exec, rows, reindex, merge, plain, INDEX_DDL} from './support/person-search-fixture.mjs';
import * as SearchReader from '../src/person-search-reader.js';
import * as DetailRoute from '../src/person-detail-route.js';
import * as FilmSearchReader from '../src/film-search-reader.js';
import * as FilmDetailRoute from '../src/film-detail-route.js';
import * as CanonicalReadModel from '../src/canonical-read-model.js';
import * as FilmAggregateResolver from '../src/film-aggregate-resolver.js';

const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', Y = 'person:tmdb_actor/191', H = 'person:actor/hong-gil-dong';
const file = world();
for (const [id, name] of [[TA, 'Clint Eastwood'], [TD, 'Clint Eastwood'], [Y, 'Yolkin Test'], [H, 'Hong Gil-dong']]) await seedPerson(file, id, [name]);
bulkPersons(file, Array.from({length: 12}, (_, i) => ['person:tmdb_actor/' + (900 + i), 'Route Filler ' + String(i).padStart(2, '0')]));
ownerName(file, TA, 'Клинт Иствуд');
films(file, ['film:a/0001', 'film:a/0002', 'film:a/0003']);
exec(file, [credit(TA, TA, 'film:a/0001', 'actor'), credit(TD, TD, 'film:a/0001', 'director'), credit(TD, TD, 'film:a/0002', 'director'), credit(Y, Y, 'film:a/0003', 'actor')].join('\n'));
await merge(file, [TA, TD]);
const SURVIVOR = rows(file, `SELECT person_id FROM person_record WHERE record_id='${TA}'`)[0].person_id;
canonize(file);
exec(file, INDEX_DDL);
await reindex(file, [SURVIVOR, Y, H, ...Array.from({length: 12}, (_, i) => 'person:tmdb_actor/' + (900 + i))]);
exec(file, "INSERT INTO person_search_state (id,state) VALUES (1,'open')");

const counters = {snapshot: 0, fetch: 0};
const context = vm.createContext({
  Response, Request, Headers, URL, URLSearchParams, Date, Intl, Map, Set, JSON, Promise, Object, Array, Number, String, Error, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console,
  json: (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}}),
  PersonSearchReader: SearchReader, PersonDetailRoute: DetailRoute, FilmSearchReader, FilmDetailRoute, CanonicalReadModel, FilmAggregateResolver,
  fetch: () => { counters.fetch += 1; throw new Error('network must not be touched'); },
});
vm.runInContext(fs.readFileSync('src/admin/read.js', 'utf8'), context);
context.__count = () => { counters.snapshot += 1; };
vm.runInContext('adminLoadSnapshot=async()=>{__count();throw new Error("snapshot stub")}', context);
const stats = {read: 0, written: 0}, statements = [];
const bucket = new Proxy({}, {get() { throw new Error('object storage must not be touched'); }});
const envFor = (path, options = {}) => ({DB: d1Standin(path, {rowStats: stats, onQuery: text => { statements.push(text); }, ...options}), BUCKET: bucket});
const env = envFor(file);
const call = async (pathAndQuery, method = 'GET', useEnv = env) => {
  const url = new URL('https://example.test' + pathAndQuery);
  const response = await vm.runInContext('adminReadRoute', context)(new Request(url, {method}), useEnv, url);
  return {status: response.status, body: await response.json()};
};
const enc = encodeURIComponent;

// ---- search: no snapshot, no write, the reader's own contract ----
{
  const clint = await call('/api/admin/person-search?q=' + enc('клинт'));
  assert.equal(clint.status, 200);
  assert.equal(clint.body.contract, 'person-search/1');
  assert.deepEqual(clint.body.items.map(item => item.personId), [SURVIVOR], 'a Person that is in no programme is found by name');
  const main = await SearchReader.personSearchResponse(env, {q: 'клинт'}, {requireCanonical: true});
  const {work: aw, ...adminBody} = clint.body, {work: mw, ...mainBody} = main.body;
  assert.deepEqual(adminBody, mainBody, 'Admin passes the reader answer through unchanged');
  assert.equal((await call('/api/admin/person-search?q=' + enc(SURVIVOR))).body.items[0].verdict, 'resolved');
  assert.equal((await call('/api/admin/person-search?q=' + enc(H))).body.items[0].person.personId, H, 'a roleId bookmark still works');
  assert.equal((await call('/api/admin/person-search?q=tmdb_person:191')).body.items[0].person.personId, Y);
  const browse = [];
  let cursor = null;
  do { const page = await call('/api/admin/person-search?limit=5' + (cursor ? '&cursor=' + enc(cursor) : '')); assert.equal(page.status, 200); browse.push(...page.body.items.map(item => item.personId)); cursor = page.body.next || null; } while (cursor);
  assert.equal(new Set(browse).size, browse.length);
  assert.equal(browse.length, 3 + 12, 'browse reaches every admitted Person');
  assert.equal((await call('/api/admin/person-search?limit=999')).status, 400);
  assert.equal((await call('/api/admin/person-search?q=x&unknown=1')).status, 200, 'unknown parameters are ignored');
  assert.equal((await call('/api/admin/person-search?q=clint&cursor=nope')).status, 400);
  assert.equal(counters.snapshot, 0, 'Person search never reads the snapshot');
}

// ---- detail and filmography ----
{
  const detail = await call('/api/admin/person-id/' + enc(SURVIVOR));
  assert.equal(detail.status, 200);
  assert.equal(detail.body.contract, 'admin-person-detail/1');
  assert.equal(detail.body.verdict, 'found');
  assert.equal(detail.body.apiStatus, undefined, 'the status is the HTTP status, not a body field');
  assert.equal(detail.body.person.name.value, 'Клинт Иствуд');
  const roleId = await call('/api/admin/person-id/' + enc(H));
  assert.equal(roleId.body.personId, H, 'a roleId (with its slash) arrives percent-encoded');
  const film = await call('/api/admin/person-id/' + enc(SURVIVOR) + '/filmography?limit=1');
  assert.equal(film.status, 200);
  assert.equal(film.body.contract, 'admin-person-filmography/1');
  assert.deepEqual(film.body.films.map(item => item.filmId), ['film:a/0001']);
  assert.ok(film.body.next);
  const next = await call('/api/admin/person-id/' + enc(SURVIVOR) + '/filmography?limit=1&cursor=' + enc(film.body.next));
  assert.deepEqual(next.body.films.map(item => item.filmId), ['film:a/0002']);
  assert.equal(next.body.complete, true);
  assert.equal((await call('/api/admin/person-id/' + enc('person:tmdb_actor/424242'))).status, 404);
  assert.equal((await call('/api/admin/person-id/Clint')).status, 400);
  assert.equal((await call('/api/admin/person-id/' + enc(SURVIVOR) + '/filmography?limit=0')).status, 400);
  assert.equal(counters.snapshot, 0, 'detail and filmography never read the snapshot');
}

// ---- routing, methods, side effects ----
{
  for (const route of ['/api/admin/person-search?q=clint', '/api/admin/person-id/' + enc(SURVIVOR), '/api/admin/person-id/' + enc(SURVIVOR) + '/filmography']) {
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await call(route, method)).status, 405, method + ' ' + route);
  }
  for (const route of ['/api/admin/person-id/', '/api/admin/person-id/a/b', '/api/admin/person-id/a/filmography/c', '/api/admin/person-search/x']) assert.equal((await call(route)).status, 404, route);
  assert.equal(stats.written, 0, 'GET writes zero rows');
  assert.ok(statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements reach the database');
  assert.equal(counters.fetch, 0, 'no provider lookup and no network');
}

// ---- typed states through HTTP: unbuilt index, legacy mode, held marker; never a programme fallback ----
{
  const bare = world();
  await seedPerson(bare, Y, ['Yolkin Test']);
  canonize(bare);
  const before = counters.snapshot;
  const unbuilt = await call('/api/admin/person-search?q=yolkin', 'GET', envFor(bare));
  assert.equal(unbuilt.status, 503);
  assert.deepEqual([unbuilt.body.state, unbuilt.body.reason], ['unavailable', 'person_search_index_unbuilt']);
  assert.deepEqual(plain(unbuilt.body.unaffected), ['id', 'key', 'roleId', 'detail', 'filmography']);
  assert.equal((await call('/api/admin/person-search?q=tmdb_person:191', 'GET', envFor(bare))).status, 200, 'key lookup works without the index');
  assert.equal((await call('/api/admin/person-search?q=' + enc(Y), 'GET', envFor(bare))).body.items[0].person.personId, Y, 'id lookup works without the index');
  assert.equal((await call('/api/admin/person-id/' + enc(Y), 'GET', envFor(bare))).status, 200, 'detail works without the index');
  assert.equal((await call('/api/admin/person-id/' + enc(Y) + '/filmography', 'GET', envFor(bare))).status, 200, 'filmography works without the index');
  exec(bare, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");
  for (const route of ['/api/admin/person-search?q=yolkin', '/api/admin/person-search?q=tmdb_person:191', '/api/admin/person-id/' + enc(Y), '/api/admin/person-id/' + enc(Y) + '/filmography']) {
    const answer = await call(route, 'GET', envFor(bare));
    assert.equal(answer.status, 503, route);
    assert.equal(JSON.stringify(answer.body).includes('person_authority_legacy'), true, 'typed reason: ' + route);
  }
  exec(bare, "UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1;UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
  for (const route of ['/api/admin/person-search?q=tmdb_person:191', '/api/admin/person-id/' + enc(Y), '/api/admin/person-id/' + enc(Y) + '/filmography']) assert.equal(JSON.stringify((await call(route, 'GET', envFor(bare))).body).includes('film_person_held'), true, route);
  assert.equal(counters.snapshot, before, 'not one of these answers fell back to the programme snapshot');
}

// ---- the Film routes and the snapshot people routes keep their own dispatch ----
{
  const before = counters.snapshot;
  const people = await call('/api/admin/people?queue=localization-missing').catch(() => ({status: 500}));
  assert.ok(counters.snapshot > before, 'the legacy people queue still reads the pinned snapshot (queues, health and programme views are not migrated here)');
  assert.ok(people.status >= 400);
  const filmSearch = await call('/api/admin/film-search?q=heat');
  assert.ok([200, 503].includes(filmSearch.status));
  assert.equal(filmSearch.body.contract, 'film-search/1', 'the Film search route is still the shared Film reader');
  const filmDetail = await call('/api/admin/film-id/' + enc('film:a/0001'));
  assert.equal(filmDetail.body.contract, 'admin-film-detail/1');
  assert.equal(filmDetail.body.verdict.verdict !== undefined, true);
}
console.log('admin-person-routes: ok');
