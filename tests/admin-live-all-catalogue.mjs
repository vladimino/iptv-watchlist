// AIR-1026 / ADR 0273 slice S4: the "all catalogue" population of the live Admin queues. `adminReadRoute` of the BUILT Worker bundle over the real migration chain, with one Film and Person inside the programme and
// others outside it: counts that equal the walk of their lists, uncounted queues that open and page to the end, batches of 500, the search inside a queue, typed unavailability and a write audit. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {world, seedPerson, bulkPersons, ownerName, canonize, credit, exec, counting, reindex, INDEX_DDL, q, AT} from './support/person-search-fixture.mjs';

let built = fs.readFileSync(workerBundle().index, 'utf8');
// The mutation check (tests/admin-live-all-catalogue-mutation.mjs) replaces one rule of the built text.
if (process.env.ADMIN_LIVE_ALL_MUTATION) {
  const [from, to] = JSON.parse(process.env.ADMIN_LIVE_ALL_MUTATION);
  assert.equal(built.split(from).length, 2, 'the mutation text must occur exactly once in the bundle: ' + from);
  built = built.replace(from, () => to);
}
const script = built.replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__route=adminReadRoute;';
const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone});
vm.runInContext(script, context, {filename: 'admin-live-all-catalogue.js'});
vm.runInContext('adminLoadSnapshot=async()=>{throw new Error("snapshot stub")}', context);

// ---- the world ----
const file = world();
const pad = i => String(i).padStart(3, '0');
const NAMED = Array.from({length: 510}, (_, i) => 'person:actor/b-' + pad(i)); // one whole batch of 500 without a row
const PROG = 'person:actor/a-prog', OUTSIDE = 'person:actor/z-outside', HOLDER = 'person:tmdb_actor/77', CLAIMER = 'person:actor/z-claimer';
for (const [id, name] of [[PROG, 'Prog Person'], [OUTSIDE, 'Outside Person'], [HOLDER, 'Native Holder'], [CLAIMER, 'Claim Er']]) await seedPerson(file, id, [name]);
bulkPersons(file, NAMED.map(id => [id, 'Bulk ' + id.slice(-5)]));
for (const id of NAMED) ownerName(file, id, 'Имя ' + id.slice(-5));
const film = (id, title, {tmdb = null, conflicting = 0, metadata = true, state = null} = {}) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q('film:' + id)},1,${q(id + ' original')},${q(AT)});`
  + `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q('film:' + id)},'letterboxd',${q(id)},1,0);`
  + (tmdb ? `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q('film:' + id)},'tmdb',${q(tmdb)},1,${conflicting});` : '')
  + (metadata ? `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES (${q('film:' + id)},1,2000,'[]','{}',${q(AT)});` : '')
  + (title ? `INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q('film:' + id)},'localization','provisional','wikidata','1','{}',${q(title)},'automatic',${q(AT)});` : '')
  + (state ? `INSERT INTO catalog_enrichment_state (film_id,part,source,status,due_since,updated_at) VALUES (${q('film:' + id)},'core','tmdb',${q(state)},${q(AT)},${q(AT)});` : '');
exec(file, [
  film('a-prog', 'Программный', {tmdb: '1', state: 'complete'}),
  film('b-failed', 'Сбой', {tmdb: '2', state: 'needs_attention'}),
  film('c-conflict', 'Спор', {tmdb: '3', conflicting: 1}),
  film('d-bare', null, {metadata: false}),
  film('f-tv', 'Сериал'),
  `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:f-tv','tmdb_tv','9',1,0);`,
  // A retired movie id stays untrusted beside the verified TV id.
  `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:f-tv','tmdb','8',0,0);`,
  film('e-retired', null, {metadata: false, state: 'needs_attention'}),
  `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:e-retired','film:a-prog',${q(AT)});`,
  credit(PROG, PROG, 'film:a-prog', 'director', 0),
  `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (${q(CLAIMER)},${q(CLAIMER)},'tmdb_person','77',0,1,'tmdb','credit',${q(AT)},'{}');`,
  `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published',${q(AT)},'x',${q(AT)});`,
  `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run1','programme',0,'a-prog');`,
  `INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('run1','programme',0,${q(JSON.stringify({runId: 'run1', updatedAt: AT, films: [{id: 'a-prog', original: 'a-prog original'}]}))});`,
  "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=1 WHERE id=1;",
  "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;",
].join('\n'));
// The Film search index of the three live Films the search reads.
for (const [id, name] of [['film:b-failed', 'сбой'], ['film:a-prog', 'программный']]) exec(file, `INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES ('name',${q(name)},${q(id)},0,1),('token',${q(name)},${q(id)},0,1);INSERT INTO film_search_sort (film_id,sort_key,unnamed) VALUES (${q(id)},${q(name)},0);`);
canonize(file);

const access = counting(file), env = access.env;
const call = async path => {
  const url = new URL('https://admin.test' + path);
  const response = await context.__route(new context.Request(url), env, url);
  return {status: response.status, body: await response.json()};
};
const ok = async path => { const answer = await call(path); assert.equal(answer.status, 200, path + ' ' + JSON.stringify(answer.body)); return answer.body; };
const walk = async (route, queue, extra = '') => {
  const found = [], pages = [];
  let cursor = null;
  do {
    const body = await ok('/api/admin/' + route + '?population=all&queue=' + queue + extra + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    pages.push(body); found.push(...body.items.map(item => item.id)); cursor = body.nextCursor; assert.ok(pages.length < 100);
  } while (cursor);
  return {found, pages};
};
const byCode = (body, kind) => Object.fromEntries(body.queues.filter(item => item.kind === kind).map(item => [item.code, item]));

// ---- the default stays the programme ----
const programme = await ok('/api/admin/overview');
assert.deepEqual(programme.counts, {films: 1, people: 1});
assert.equal(programme.queues.some(item => item.uncounted), false);
assert.deepEqual(await ok('/api/admin/overview?population=programme').then(body => body.counts), programme.counts);
assert.deepEqual((await ok('/api/admin/films?queue=identity-unresolved')).items, []);

// ---- all catalogue: numbers only where SQL computes them ----
const all = await ok('/api/admin/overview?population=all');
assert.deepEqual([all.population, all.counts], ['all', {films: 5, people: 514}], 'a retired Film is not counted');
const films = byCode(all, 'film'), people = byCode(all, 'person');
assert.deepEqual(['identity-unresolved', 'metadata-missing', 'metadata-failed', 'external-id-conflict'].map(code => films[code].count), [2, 1, 1, 1]);
assert.deepEqual([films['metadata-failed'].evaluated, films['metadata-failed'].population], [2, 5]);
for (const code of ['localization-missing', 'localization-provisional', 'localization-conflict']) assert.deepEqual([films[code].count, films[code].uncounted], [null, true], code);
for (const item of Object.values(people)) assert.deepEqual([item.count, item.uncounted], [null, true], item.code);
for (const code of ['fingerprint-not-current', 'prediction-not-current']) assert.equal(films[code].unavailable, 'predictions_domain_not_read');

// ---- each count equals the walk of its list; an uncounted queue opens and pages to the end ----
for (const code of ['identity-unresolved', 'metadata-missing', 'metadata-failed', 'external-id-conflict']) assert.equal((await walk('films', code, '&limit=1')).found.length, films[code].count, code);
assert.deepEqual((await walk('films', 'identity-unresolved', '&limit=1')).found, ['film:c-conflict', 'film:d-bare']);
assert.deepEqual((await walk('films', 'localization-missing')).found, ['film:d-bare'], 'a Film outside the programme');
// ADR 0296 amendment: untitled Films, most useful first (programme, then watched or watchlisted, then newest), one bounded page at a time.
exec(file, [film('g-new', null), film('h-old', null), film('i-seen', null), film('j-prog', null),
  "UPDATE film SET discovered_at_ms=2000 WHERE id='film:g-new';", "UPDATE film SET discovered_at_ms=1000 WHERE id='film:h-old';",
  `INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:i-seen',${q(AT)});`,
  `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run1','programme',1,'j-prog');`].join('\n'));
assert.deepEqual((await walk('films', 'localization-missing', '&limit=2')).found, ['film:j-prog', 'film:i-seen', 'film:g-new', 'film:h-old', 'film:d-bare']);
// A Film the owner titled is stored in the owner review only: it is no candidate any more, so no page is wasted on it.
exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','i-seen',${q(JSON.stringify({localization: {status: 'reviewed', value: 'Увиденный', provenance: {authority: 'owner'}}}))},'film:i-seen','verified',1);`);
const titled = await walk('films', 'localization-missing', '&limit=2');
assert.deepEqual([titled.found, titled.pages.reduce((sum, page) => sum + page.examined, 0)], [['film:j-prog', 'film:g-new', 'film:h-old', 'film:d-bare'], 4]);

// Owner rule (30 Dec 2026): a Russian or Soviet Film, or one with no country, with a Russian original title is not missing one; a Latin or Ukrainian original, or another country, still is.
const origin = (id, title, country) => [film(id, null), `UPDATE film SET original_title=${q(title)} WHERE id=${q('film:' + id)};`,
  `INSERT INTO film_production_country (film_id,country_code,position) VALUES (${q('film:' + id)},${q(country)},0);`];
exec(file, /CREATE TABLE (IF NOT EXISTS )?film_production_country[\s\S]*?;\n/.exec(fs.readFileSync(new URL('../migrations/0116_film_tmdb_detail.sql', import.meta.url), 'utf8'))[0]);
exec(file, [...origin('k-ru', 'Чужой звонок', 'RU'), ...origin('l-su', 'Ёлки', 'SU'), ...origin('m-latin', 'F20', 'RU'), ...origin('n-ukr', 'Тіні', 'SU'), ...origin('o-kz', 'Дала', 'KZ'), film('p-none', null), `UPDATE film SET original_title='Ищите маму' WHERE id='film:p-none';`].join('\n'));
const originals = (await walk('films', 'localization-missing', '&limit=2')).found;
assert.deepEqual(['k-ru', 'l-su', 'm-latin', 'n-ukr', 'o-kz', 'p-none'].filter(id => originals.includes('film:' + id)), ['m-latin', 'n-ukr', 'o-kz']);
const missing = await walk('people', 'localization-missing');
assert.deepEqual(missing.found, [PROG, HOLDER, CLAIMER, OUTSIDE].sort());
const sparse = await walk('people', 'external-id-conflict');
assert.deepEqual(sparse.found, [CLAIMER]);
assert.deepEqual(sparse.pages.map(page => [page.population, page.examined, page.total, page.items.length]), [['all', 500, null, 0], ['all', 14, null, 1]], 'an empty batch of 500 continues to the end');

// ---- a cursor belongs to its population ----
const cursor = (await ok('/api/admin/films?population=all&queue=identity-unresolved&limit=1')).nextCursor;
for (const path of ['films?queue=identity-unresolved&limit=1', 'films?population=programme&queue=identity-unresolved&limit=1']) {
  const answer = await call('/api/admin/' + path + '&cursor=' + encodeURIComponent(cursor));
  assert.deepEqual([answer.status, answer.body.error], [400, 'stale_cursor'], path);
}
const personCursor = (await ok('/api/admin/people?population=all&queue=localization-missing&limit=1')).nextCursor;
const crossed = await call('/api/admin/people?queue=localization-missing&limit=1&cursor=' + encodeURIComponent(personCursor));
assert.deepEqual([crossed.status, crossed.body.error], [400, 'stale_cursor']);
for (const path of ['overview?population=both', 'films?population=&queue=metadata-missing', 'people?population=x&queue=localization-missing']) {
  const answer = await call('/api/admin/' + path);
  assert.deepEqual([answer.status, answer.body.error], [400, 'invalid_population'], path);
}

// ---- search inside a queue: the shared readers, then the predicate ----
const found = await ok('/api/admin/films?population=all&queue=metadata-failed&q=' + encodeURIComponent('сбой'));
assert.deepEqual([found.items.map(item => item.id), found.nextCursor], [['film:b-failed'], null]);
const outside = '&q=' + encodeURIComponent('программный');
assert.deepEqual((await ok('/api/admin/films?population=all&queue=localization-provisional' + outside)).items.map(item => item.id), ['film:a-prog']);
assert.deepEqual((await ok('/api/admin/films?population=all&queue=metadata-failed' + outside)).items, [], 'a match outside the queue is not a row');
// AIR-1053: a query of punctuation only matches nothing, over all catalogue too.
for (const queue of ['localization-provisional', 'metadata-failed']) {
  const answer = await ok('/api/admin/films?population=all&queue=' + queue + '&q=' + encodeURIComponent('!!'));
  assert.deepEqual([answer.items, answer.nextCursor], [[], null], '!! names nothing: ' + queue);
}
// AIR-1053: an id whose verdict names no Film (a conflict, an unreadable identity) is typed, never an empty "nothing found"; a proven absence stays empty.
const resolver = vm.runInContext('FilmSearchReader', context), searchOf = resolver.filmSearchResponse;
for (const [verdict, typed] of [['conflict', true], ['unavailable', true], ['unverified', true], ['absent', false]]) {
  vm.runInContext('FilmSearchReader', context).filmSearchResponse = async () => ({http: 200, body: {items: [{kind: 'identity', tier: 0, requested: {form: 'film_id', input: 'film:x'}, verdict, reason: 'why'}], next: null}});
  const answer = await ok('/api/admin/films?population=all&queue=identity-unresolved&q=film%3Ax');
  assert.deepEqual([answer.items, answer.typed], [[], typed ? [{verdict, reason: 'why', requested: {form: 'film_id', input: 'film:x'}}] : undefined], verdict);
}
resolver.filmSearchResponse = searchOf;
// AIR-1053: a page cut at the limit counts only the members up to its cursor, so the walk adds up to the population.
for (const [route, queue] of [['films', 'identity-unresolved'], ['people', 'localization-missing']]) {
  const population = (await ok('/api/admin/overview?population=all')).counts[route];
  const {pages} = await walk(route, queue, '&limit=1');
  assert.equal(pages.reduce((sum, page) => sum + page.examined, 0), population, 'examined adds up: ' + route);
}
const closed = await ok('/api/admin/people?population=all&queue=localization-missing&q=outside');
assert.deepEqual([closed.items, closed.nextCursor, closed.unavailable], [[], null, {reason: 'person_search_index_unbuilt'}]);
exec(file, INDEX_DDL);
exec(file, "INSERT INTO person_search_state (id,state) VALUES (1,'open')");
await reindex(file, [OUTSIDE, NAMED[0]]);
assert.deepEqual((await ok('/api/admin/people?population=all&queue=localization-missing&q=outside')).items.map(item => item.id), [OUTSIDE]);
assert.deepEqual((await ok('/api/admin/people?population=all&queue=localization-missing&q=bulk')).items, []);

// ---- unavailable is never zero ----
exec(file, "UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");
const legacy = await ok('/api/admin/overview?population=all');
assert.equal(legacy.counts.people, null);
assert.deepEqual(legacy.queues.filter(item => item.kind === 'person').map(item => [item.count, item.unavailable, item.uncounted]), Array(4).fill([null, 'person_authority_legacy', undefined]));
assert.deepEqual((await ok('/api/admin/people?population=all&queue=localization-missing')).unavailable, {reason: 'person_authority_legacy'});
exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1;");
exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
assert.equal((await call('/api/admin/overview?population=all')).status, 503);

assert.equal(access.stats.written, 0, 'every read above wrote nothing');
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements reach the database');
console.log('admin-live-all-catalogue: ok');
