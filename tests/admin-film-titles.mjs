// AIR-1250: GET /api/admin/films/<id>/titles — one owner read of TMDB for «Названия на других языках»; nothing is stored.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as CatalogEnrichmentSources from '../src/catalog-enrichment-sources.js';

let owner = true, claims = [{value: '949'}], cooling = false, answer = null;
const calls = [];
const context = vm.createContext({
  URL, console, CatalogEnrichmentSources,
  json: (body, status = 200) => ({status, body}),
  adminError: (code, status) => ({status, body: {error: code}}),
  identityOwnerAccess: async () => (owner ? {ok: true} : {ok: false, code: 'not_owner', status: 403}),
  FilmPersonAuthority: {database: env => env.DB, many: async () => claims},
  UpstreamCooldown: {createCoordinator: () => ({peek: async () => ({skip: cooling})})},
  fetch: async address => { calls.push(String(address)); return answer(); },
});
vm.runInContext(fs.readFileSync('src/admin/film-titles.js', 'utf8'), context);
const read = async (method = 'GET') => JSON.parse(JSON.stringify(await context.adminFilmTitlesRoute({method}, {DB: {}}, new URL('https://iptv.test/api/admin/films/film%3Aa/titles'))));
const tmdb = body => () => new Response(JSON.stringify(body), {status: 200});

answer = tmdb({id: 949, original_language: 'en', original_title: 'Heat', translations: {translations: [{iso_639_1: 'ru', iso_3166_1: 'RU', data: {title: 'Схватка'}}, {iso_639_1: 'de', iso_3166_1: 'DE', data: {title: ''}}]}, alternative_titles: {titles: [{iso_3166_1: 'US', title: ' Heat '}]}});
assert.deepEqual(await read(), {status: 200, body: {state: 'ready', original: {language: 'en', title: 'Heat'}, translations: [{language: 'ru', region: 'RU', title: 'Схватка'}], alternatives: [{region: 'US', title: 'Heat'}]}});
assert.deepEqual(calls, ['https://api.themoviedb.org/3/movie/949?append_to_response=translations,alternative_titles']);

answer = () => new Response('', {status: 429});
assert.deepEqual((await read()).body, {state: 'unavailable', reason: 'rate_limited'});
answer = tmdb({id: 1});
assert.deepEqual((await read()).body, {state: 'unavailable', reason: 'unexpected_document'});

calls.length = 0;
cooling = true;
assert.deepEqual((await read()).body, {state: 'unavailable', reason: 'upstream_cooldown'});
cooling = false;
claims = [];
assert.deepEqual((await read()).body, {state: 'no_tmdb_id'});
claims = [{value: '1'}, {value: '2'}];
assert.deepEqual((await read()).body, {state: 'no_tmdb_id'});
owner = false;
assert.equal((await read()).status, 403);
assert.equal((await read('POST')).status, 405);
assert.deepEqual(calls, [], 'a refusal asks TMDB nothing');
console.log('admin film titles: ok');
