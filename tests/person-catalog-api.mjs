// AIR-997 (ADR 0271): the user Person catalog `person-catalog/1` on the REAL migration chain, the staged Person index and the shared readers. Offline scratch sqlite only; no network.
// The core check is differential: every filter combination and order is walked page by page and compared with an answer computed in plain JavaScript from the stored rows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {AT, INDEX_DDL, bulkPersons, canonize, counting, credit, exec, films, merge, ownerName, q, reindex, rows, seedPerson, world} from './support/person-search-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {list as frozenList} from './support/person-catalog-shapes.mjs';
import * as Catalog from '../src/person-catalog-reader.js';
import * as Search from '../src/person-search-reader.js';
import {buildPersonSearchRows} from '../src/domain/person-search-index.js';
import {readCanonicalPerson} from '../src/canonical-person-reader.js';

globalThis.fetch = () => { throw new Error('network is forbidden for the Person catalog'); };
const F = n => 'film:tmdb:' + n, P = n => 'person:tmdb_actor/' + (100 + n);
const file = world();
films(file, Array.from({length: 24}, (_, i) => F(i + 1)));

// ---- the people: 36 plain ones, then the special cases ----
const COUNT = 36;
bulkPersons(file, Array.from({length: COUNT}, (_, i) => [P(i), i % 9 === 8 ? 'Same Name' : 'Common ' + String.fromCharCode(97 + (i * 7) % 26) + 'person ' + i]));
const creditSql = [];
const cast = (person, film, role, ordinal = 0) => creditSql.push(credit(person, person, film, role, ordinal));
for (let i = 0; i < COUNT; i += 1) {
  if (i % 12 === 11) continue; // a Person without any credit stays in the catalog
  for (let k = 0; k <= i % 5; k += 1) cast(P(i), F((i * 5 + k * 7) % 24 + 1), (i + k) % 3 === 0 ? 'director' : 'actor');
}
cast(P(1), F((1 * 5) % 24 + 1), 'director', 3); // a second role in the same Film
cast(P(1), F((1 * 5) % 24 + 1), 'actor', 9); // and a duplicate credit: still one Film
// ADR 0311: the readers' statements ask `film_removed`; an empty stand-in for the view of migration 0113, which production has.
exec(file, 'CREATE TABLE film_removed (film_id TEXT);');
exec(file, creditSql.join('\n'));
const NAMELESS = 'person:actor/nameless', ALIASED = 'person:tmdb_actor/900', M1 = 'person:tmdb_actor/901', M2 = 'person:tmdb_director/901', PUNCT = 'person:actor/punct';
await seedPerson(file, NAMELESS, []);
await seedPerson(file, ALIASED, ['Clint Eastwood', 'Dirty Harry']);
await seedPerson(file, M1, ['Merge Human']);
await seedPerson(file, M2, ['Merge Human']);
await seedPerson(file, PUNCT, ['!!!']);
ownerName(file, ALIASED, 'Клинт Иствуд');
exec(file, [credit(ALIASED, ALIASED, F(1), 'director'), credit(NAMELESS, NAMELESS, F(1), 'actor'), credit(M1, M1, F(2), 'actor'), credit(M2, M2, F(2), 'director'), credit(M2, M2, F(3), 'director')].join('\n'));
const fact = (film, kind, value) => `INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F(film))},'${kind}',${value === null ? 'NULL' : value},'${AT}','letterboxd_export','k','${(film * 2 + (kind === 'rating' ? 1 : 0)).toString(16).padStart(64, '0')}',1,'${AT}');`;
exec(file, [fact(1, 'watched', 1), fact(2, 'watched', 0), fact(3, 'rating', 4), fact(4, 'watched', 0), fact(4, 'rating', 3.5), fact(5, 'rating', null), fact(6, 'watched', 1), fact(6, 'rating', 5)].join('\n'));
exec(file, [2, 3, 9, 14].map(n => `INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F(n))},'${AT}');`).join(''));
exec(file, `INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,license,license_url,attribution,observed_at,updated_at) VALUES (${q(ALIASED)},${q(ALIASED)},'tmdb','present','https://image.tmdb.org/t/p/w500/a.jpg','TMDB API Terms of Use','https://www.themoviedb.org/api-terms-of-use','TMDB','${AT}','${AT}');`);
const WATCHED = new Set([1, 3, 4, 6].map(F)), WATCHLIST = new Set([2, 3, 9, 14].map(F)), PROGRAMME = [F(3), F(7), F(8)];
canonize(file);

const programme = (state = 'complete', filmIds = PROGRAMME) => async () => ({state, reason: state === 'complete' ? null : 'window_truncated', marks: new Map(filmIds.map(id => [id, id === F(8) ? 'soon' : 'archive'])), filmIds});
const ask = async (input, deps = {}, env = counting(file).env) => {
  const answer = await Catalog.personCatalogResponse(env, input, {programme: programme(), ...deps});
  frozenList(answer.body);
  assert.equal(answer.http === 200, answer.body.state === 'ok');
  return answer;
};
const refusal = answer => [answer.http, answer.body.error?.code, answer.body.error?.reason];
const idsOf = body => body.items.map(item => item.personId);

// ---- 1. request parsing ----
{
  const parse = Catalog.parsePersonCatalogRequest;
  const shown = input => { const r = parse(input); return [r.order, r.direction, r.mode]; };
  assert.deepEqual(shown({}), ['watched', 'desc', 'browse']);
  assert.deepEqual(shown({sort: 'name'}), ['name', 'asc', 'browse']);
  assert.deepEqual(shown({q: 'clint'}), ['relevance', 'asc', 'text']);
  assert.deepEqual(shown({q: 'clint', sort: 'name', dir: 'desc'}), ['name', 'desc', 'text']);
  assert.deepEqual(shown({sort: 'films'}), ['films', 'desc', 'browse']);
  assert.deepEqual(shown({sort: 'watched', dir: 'asc'}), ['watched', 'asc', 'browse']);
  assert.equal(parse(new URLSearchParams('limit=50&unknown=1')).limit, 50);
  // The exact requests the /people screen builds (public/person-catalog.js `requestPath`): every state it can hold is read back as the same search, filters, order and direction.
  const Screen = vm.runInNewContext(fs.readFileSync('public/person-catalog.js', 'utf8') + ';PersonCatalog', {URLSearchParams, PersonCard: {escape: String}});
  let states = 0;
  for (const text of ['', 'клинт иствуд', 'O\'Brien & Co + 1']) for (const role of ['', 'actor', 'director', 'both']) for (let bits = 0; bits < 64; bits += 1) for (const [sort, dir] of [[], ['relevance'], ['name', 'asc'], ['name', 'desc'], ['films', 'asc'], ['films', 'desc'], ['watched', 'asc'], ['watched', 'desc']]) {
    const state = Screen.normalize({q: text, role, watched: bits & 1, watchlist: bits & 2, programme: bits & 4, archive: bits & 8, soon: bits & 16, subscribed: bits & 32, sort, dir});
    const url = new URL(Screen.requestPath(state, 'next'), 'https://x'), request = parse(Object.fromEntries(url.searchParams.entries()));
    assert.equal(url.pathname, '/api/catalog/persons');
    assert.deepEqual([request.order, request.direction, request.filters, request.q, request.cursor, request.limit], [state.sort, state.dir, {role: role || null, watched: !!(bits & 1), watchlist: !!(bits & 2), programme: !!(bits & 4) && !(bits & 24), archive: !!(bits & 8), soon: !!(bits & 16) && !(bits & 8), subscribed: !!(bits & 32)}, text, 'next', 25], url.search);
    states += 1;
  }
  assert.equal(states, 6144);
  assert.deepEqual(refusal(await ask({q: Array.from({length: 60}, (_, i) => 'w' + i).join(' ')})).slice(0, 2), [400, 'invalid_request'], 'a query with too many words');
  for (const [input, reason] of [[{role: 'writer'}, 'invalid_role'], [{watched: '0'}, 'invalid_watched'], [{watchlist: 'true'}, 'invalid_watchlist'], [{programme: '2'}, 'invalid_programme'], [{archive: '2'}, 'invalid_archive'], [{soon: 'yes'}, 'invalid_soon'], [{sort: 'alphabetical'}, 'invalid_sort'], [{dir: 'up'}, 'invalid_direction'], [{sort: 'films', dir: 'up'}, 'invalid_direction'],
    [{sort: 'relevance'}, 'sort_requires_query'], [{q: 'a', dir: 'desc'}, 'direction_not_supported'], [{limit: '51'}, 'invalid_limit'], [{q: 'a'.repeat(201)}, 'query_too_long']]) {
    assert.deepEqual(refusal(await ask(input)), [400, 'invalid_request', reason], JSON.stringify(input));
  }
}

// ---- 2. the index is unbuilt (production today): the typed 503, no fallback, and an id still answers ----
for (const input of [{}, {q: 'clint'}, {sort: 'films'}, {q: 'clint', sort: 'watched'}, {programme: '1'}]) assert.deepEqual(refusal(await ask(input)), [503, 'person_search_index_unbuilt', null], JSON.stringify(input));
assert.deepEqual(idsOf((await ask({q: ALIASED})).body), [ALIASED], 'an id query reads no index');
exec(file, INDEX_DDL + "INSERT INTO person_search_state (id,state) VALUES (1,'closed');");
assert.deepEqual(refusal(await ask({})), [503, 'person_search_index_unbuilt', null], 'an index that is still building is not ready');
const EVERYONE = rows(file, 'SELECT DISTINCT person_id FROM person_record').map(row => row.person_id);
await reindex(file, EVERYONE);
exec(file, "UPDATE person_search_state SET state='open'");

// ---- a text with nothing to search for matches nobody; it is not a browse of everybody ----
for (const q of ['!!!', ' … ', '—']) for (const rest of [{}, {sort: 'relevance'}, {sort: 'name', dir: 'desc'}, {sort: 'films'}, {role: 'actor', watchlist: '1'}]) {
  assert.deepEqual((await ask({q, ...rest})).body, {contract: 'person-catalog/1', state: 'ok', items: [], total: 0}, JSON.stringify([q, rest]));
}
assert.ok((await ask({q: '   ', sort: 'name'})).body.total > 0, 'blank text is no text, as in the /people screen');
assert.deepEqual(refusal(await ask({q: '!!!', dir: 'desc'})), [400, 'invalid_request', 'direction_not_supported']);
assert.deepEqual(refusal(await ask({q: '!!!', cursor: (await ask({limit: '3', sort: 'name'})).body.next})), [400, 'cursor_mismatch', 'query_digest']);

// ---- 3. the personal facts are not cut over: a null counter, and a typed refusal of what needs them ----
{
  const open = await ask({sort: 'name'});
  assert.ok(open.body.items.length && open.body.items.every(item => item.counters.watched === null && Number.isInteger(item.counters.films)), 'an unreadable counter is null, never 0');
  for (const input of [{watched: '1'}, {sort: 'watched'}, {dir: 'desc'}, {q: 'common', watched: '1'}, {q: 'no such person at all', watched: '1'}]) {
    const answer = refusal(await ask(input));
    assert.deepEqual(answer.slice(0, 2), [503, 'unavailable'], JSON.stringify(input));
    assert.match(answer[2], /^personal_/, 'the reason names the authority');
  }
  // The default order is our own choice: names stand in for it, with their own cursor.
  const first = (await ask({limit: '3'})).body, byName = (await ask({limit: '3', sort: 'name'})).body;
  assert.deepEqual([first.fallbackSort, idsOf(first)], ['name', idsOf(byName)]);
  const second = (await ask({limit: '3', cursor: first.next})).body;
  assert.deepEqual([second.fallbackSort, idsOf(second)], ['name', idsOf((await ask({limit: '3', sort: 'name', cursor: byName.next})).body)]);
  assert.equal(byName.fallbackSort, undefined);
}
exec(file, `INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,'${AT}');`);

// ---- 4. every filter combination and order, walked to the end, against a plain computation ----
const stored = () => {
  const people = new Map();
  for (const row of rows(file, 'SELECT person_id,sort_key FROM person_search_sort WHERE unnamed=0')) people.set(row.person_id, {id: row.person_id, key: row.sort_key, films: new Set(), roles: new Set()});
  for (const row of rows(file, 'SELECT person_id,film_id,role FROM film_person_credit_record')) { const person = people.get(row.person_id); if (person) { person.films.add(row.film_id); person.roles.add(row.role); } }
  return [...people.values()].map(person => ({...person, watched: [...person.films].filter(id => WATCHED.has(id)).length}));
};
const ON = new Set(PROGRAMME);
function expected(people, {role, watched, watchlist, programme: current, sort = 'watched', dir}) {
  const has = (person, set) => [...person.films].some(id => set.has(id));
  const kept = people.filter(person => (!role || (role === 'both' ? person.roles.size === 2 : person.roles.has(role))) && (!watched || has(person, WATCHED)) && (!watchlist || has(person, WATCHLIST)) && (!current || has(person, ON)));
  const byName = (a, b) => Search.comparePersonSearchText(a.key, b.key) || Search.comparePersonSearchText(a.id, b.id);
  const n = person => (sort === 'films' ? person.films.size : person.watched);
  const down = (dir ?? (sort === 'name' ? 'asc' : 'desc')) === 'desc';
  return kept.sort((a, b) => (sort === 'name' ? (down ? -1 : 1) * byName(a, b) : (down ? -1 : 1) * (n(a) - n(b)) || byName(a, b)));
}
async function walk(input, deps) {
  const seen = [];
  let cursor, first = null;
  for (let page = 0; page < 60; page += 1) {
    const {http, body} = await ask({...input, ...(cursor ? {cursor} : {})}, deps);
    assert.equal(http, 200, JSON.stringify([input, body.error]));
    first ??= body;
    if (cursor) assert.equal(Object.hasOwn(body, 'total'), false, 'the total comes with the first page only');
    seen.push(...body.items);
    if (!body.next) return {items: seen, first};
    cursor = body.next;
  }
  throw new Error('the traversal does not end');
}
{
  const people = stored();
  assert.ok(people.length > 36 && people.every(person => person.id !== NAMELESS && person.id !== PUNCT), 'unnamed Persons are not part of the catalog');
  const flag = on => (on ? '1' : undefined);
  let traversals = 0, wide = 0;
  for (const role of [undefined, 'actor', 'director', 'both']) for (let bits = 0; bits < 8; bits += 1) {
    const filters = {role, watched: flag(bits & 1), watchlist: flag(bits & 2), programme: flag(bits & 4)};
    const orders = [{}, {sort: 'films'}, {sort: 'watched'}, ...(bits === 0 || bits === 7 ? [{sort: 'name', dir: 'desc'}, {sort: 'films', dir: 'asc'}, {sort: 'watched', dir: 'asc'}] : [])];
    for (const order of orders) {
      const input = Object.fromEntries(Object.entries({...filters, ...order, limit: '7'}).filter(([, value]) => value !== undefined));
      const want = expected(people, {...filters, ...order}), {items, first} = await walk(input);
      assert.deepEqual(items.map(item => item.personId), want.map(person => person.id), JSON.stringify(input));
      assert.deepEqual(items.map(item => item.counters), want.map(person => ({films: person.films.size, watched: person.watched})), 'counters describe the Person, not the filter: ' + JSON.stringify(input));
      assert.equal(first.total, want.length, 'an exact total: ' + JSON.stringify(input));
      assert.equal(first.items.length, Math.min(7, want.length), 'browse pages are full');
      assert.deepEqual(first.programme, filters.programme ? {state: 'complete'} : undefined);
      traversals += 1;
      if (want.length > 7) wide += 1;
    }
  }
  assert.ok(wide > 40, traversals + ' traversals, ' + wide + ' of several pages');
  const tied = expected(people, {}).filter(person => person.key === 'same name');
  assert.ok(tied.length >= 3, 'equal names are ordered by id');
}

// ---- the window split: «Есть в архиве» and «Скоро» are one presence filter each, `programme` is both ----
{
  const people = stored(), has = (person, ids) => ids.some(id => person.films.has(id));
  const shapes = [[{archive: '1'}, person => has(person, [F(3), F(7)])], [{soon: '1'}, person => has(person, [F(8)])], [{archive: '1', soon: '1'}, person => has(person, [F(3), F(7)]) && has(person, [F(8)])],
    [{programme: '1'}, person => has(person, PROGRAMME)], [{soon: '1', watchlist: '1'}, person => has(person, [F(8)]) && has(person, [...WATCHLIST])]];
  for (const [filters, keeps] of shapes) for (const sort of ['name', 'films']) {
    const want = expected(people, {sort}).filter(keeps).map(person => person.id);
    const {items, first} = await walk({...filters, sort, limit: '5'});
    assert.deepEqual([items.map(item => item.personId), first.total, first.programme], [want, want.length, {state: 'complete'}], JSON.stringify([filters, sort]));
    const text = (await walk({...filters, sort, q: 'common', limit: '50'})).items.map(item => item.personId);
    assert.deepEqual(text, want.filter(id => people.find(person => person.id === id).key.startsWith('common')), JSON.stringify(['text', filters, sort]));
  }
  assert.deepEqual(idsOf((await ask({soon: '1'}, {programme: programme('complete', [F(3)])})).body), [], 'an archive Film is not «Скоро»');
}

// ---- 5. the card ----
{
  const [card] = (await ask({q: 'иствуд'})).body.items;
  assert.deepEqual(card, {personId: ALIASED, path: '/person/900-clint-eastwood', name: 'Клинт Иствуд', originalName: 'Clint Eastwood', roles: ['director'], counters: {films: 1, watched: 1},
    portrait: {status: 'present', reference: 'https://image.tmdb.org/t/p/w500/a.jpg', source: 'tmdb', license: 'TMDB API Terms of Use', attribution: 'TMDB', licenseUrl: 'https://www.themoviedb.org/api-terms-of-use'}});
  const plain = (await ask({q: 'common person 3'})).body.items[0];
  assert.deepEqual([plain.name, plain.originalName !== null, plain.portrait.status], [null, true, 'absent'], 'a Person with only an original name');
}

// ---- 6. text search: names, aliases, ids, filters inside the traversal ----
{
  for (const text of ['Clint', 'dirty harry', 'ИСТВУД']) assert.deepEqual(idsOf((await ask({q: text})).body), [ALIASED], text);
  for (const id of [ALIASED, 'tmdb_person:900']) assert.deepEqual(idsOf((await ask({q: id})).body), [ALIASED], id);
  assert.equal(Object.hasOwn((await ask({q: 'clint'})).body, 'total'), false, 'a text query has no total');
  assert.deepEqual(idsOf((await ask({q: 'tmdb_person:424242'})).body), [], 'an unknown id is an empty answer');
  assert.deepEqual(idsOf((await ask({q: NAMELESS})).body), [], 'an unnamed Person is not found by id');
  assert.deepEqual(idsOf((await ask({q: PUNCT})).body), [], 'nor is one whose name is empty for search');
  assert.deepEqual(idsOf((await ask({q: ALIASED, role: 'actor'})).body), [], 'filters apply to an id query');
  assert.deepEqual(refusal(await ask({q: 'tmdb_person:901'})), [503, 'unavailable', 'key_ambiguous'], 'a key that two Persons hold is not an absence');
  const people = stored(), common = new Set(people.filter(person => person.key.startsWith('common')).map(person => person.id));
  for (const filters of [{role: 'director'}, {watched: '1'}, {watchlist: '1', role: 'both'}, {programme: '1'}, {watched: '1', programme: '1'}]) for (const sort of ['relevance', 'name', 'films', 'watched']) {
    const want = expected(people, {...filters, sort: sort === 'relevance' ? 'name' : sort}).map(person => person.id).filter(id => common.has(id));
    const {items} = await walk({q: 'common', ...filters, sort, limit: '4'});
    const got = items.map(item => item.personId);
    assert.deepEqual(sort === 'relevance' ? [...got].sort() : got, sort === 'relevance' ? [...want].sort() : want, JSON.stringify([filters, sort]));
    assert.equal(new Set(got).size, got.length, 'one row per Person');
  }
  // The work bound of the shared reader holds: a page may be empty and still carry `next`; the walk still reaches everything. An alphabetical walk (no complete set) behaves the same.
  const bounded = {options: {workBound: 5, setMax: 1}};
  const empty = [];
  for (const sort of ['relevance', 'name']) {
    let cursor, got = [];
    do {
      const {body} = await ask({q: 'common', role: 'both', watchlist: '1', sort, limit: '3', ...(cursor ? {cursor} : {})}, bounded);
      got.push(...idsOf(body));
      if (!body.items.length && body.next) empty.push(sort);
      cursor = body.next;
    } while (cursor);
    assert.deepEqual([...got].sort(), expected(people, {role: 'both', watchlist: '1'}).map(person => person.id).filter(id => common.has(id)).sort());
  }
  assert.ok(empty.includes('relevance') && empty.includes('name'), 'empty pages that continue were met');
  assert.deepEqual(refusal(await ask({q: 'common', sort: 'films'}, bounded)), [422, 'sort_unavailable', 'query_too_broad'], 'a partial set is never sorted');
}

// ---- 7. cursors ----
{
  const next = async input => (await ask({limit: '3', ...input})).body.next;
  const browse = await next({sort: 'name'}), text = await next({q: 'common'}), count = await next({sort: 'films'});
  for (const [cursor, other] of [[browse, {sort: 'name', role: 'actor'}], [browse, {sort: 'name', dir: 'desc'}], [browse, {sort: 'films'}], [browse, {q: 'common'}], [text, {q: 'common', watched: '1'}], [text, {q: 'person'}], [text, {}], [count, {sort: 'watched'}], [count, {sort: 'films', programme: '1'}]]) {
    assert.deepEqual(refusal(await ask({...other, cursor})), [400, 'cursor_mismatch', 'query_digest'], JSON.stringify(other));
  }
  for (const cursor of ['x', browse + '0', 'a'.repeat(2001)]) assert.deepEqual(refusal(await ask({cursor})).slice(0, 2), [400, 'invalid_cursor']);
  const payload = Search.openPersonSearchCursor(count);
  for (const change of [{k: ['one', 'a', 'b']}, {k: [1, 'a']}, {k: null}, {d: 'asc'}, {extra: 1}]) assert.deepEqual(refusal(await ask({sort: 'films', cursor: Search.encodePersonSearchCursor({...payload, ...change})})).slice(0, 2), [400, 'invalid_cursor'], JSON.stringify(change));
  const admin = await Search.personSearchResponse(counting(file).env, {limit: '3'}, {requireCanonical: true});
  assert.deepEqual(refusal(await ask({cursor: admin.body.next})).slice(0, 2), [400, 'cursor_mismatch'], 'an Admin cursor does not continue the catalog');
  // The generation of the Person authority moved.
  const moved = {gate: async () => ({authority: {mode: 'canonical', generation: 2}})};
  for (const [input, cursor] of [[{sort: 'name'}, browse], [{q: 'common'}, text], [{sort: 'films'}, count]]) assert.deepEqual(refusal(await ask({...input, cursor}, moved)), [409, 'stale_cursor', 'authority_moved']);
}

// ---- 8. a merge between two pages ----
{
  const first = await ask({limit: '50', q: 'merge human'});
  assert.deepEqual(idsOf(first.body).sort(), [M1, M2].sort());
  const start = (await ask({limit: '5'})).body;
  await merge(file, [M1, M2]);
  const survivor = rows(file, `SELECT person_id FROM person_record WHERE record_id=${q(M1)}`)[0].person_id;
  await reindex(file, [M1, M2]);
  const all = [...idsOf(start)];
  for (let cursor = start.next; cursor;) { const {body} = await ask({limit: '5', cursor}); all.push(...idsOf(body)); cursor = body.next; }
  assert.deepEqual(all, expected(stored(), {}).map(person => person.id), 'a merge does not move the authority generation: the live keyset continues without a gap or a repeat');
  assert.equal(all.filter(id => id === M1 || id === M2).length, 1);
  const [card] = (await ask({q: 'merge human'})).body.items;
  assert.deepEqual([card.personId, card.roles, card.counters.films], [survivor, ['director', 'actor'], 2], 'one human, both roles, distinct Films');
  assert.deepEqual(idsOf((await ask({q: survivor === M1 ? M2 : M1})).body), [survivor], 'a retired id answers with the survivor');
}

// ---- 9. `unnamed` of the index and the display rule agree ----
for (const id of rows(file, 'SELECT DISTINCT person_id FROM person_record').map(row => row.person_id)) {
  const {name} = await readCanonicalPerson(counting(file).env, id);
  const unnamed = buildPersonSearchRows({personId: id, preferredName: name.value, originalName: name.original}).sort.unnamed;
  assert.equal(Catalog.isNamed(name.value, name.original), unnamed === 0, id);
  assert.equal(rows(file, `SELECT unnamed FROM person_search_sort WHERE person_id=${q(id)}`)[0].unnamed, unnamed, id);
}
for (const [preferred, original] of [[null, null], ['', ' '], ['!!!', null], [' ', 'Имя'], ['Имя', null], ['—', '…']]) {
  assert.equal(Catalog.isNamed(preferred, original), buildPersonSearchRows({personId: 'person:x', preferredName: preferred, originalName: original}).sort.unnamed === 0, JSON.stringify([preferred, original]));
}

// ---- 10. one unreadable domain at a time ----
{
  const personal = {ok: true, generation: 3}, watchlist = {ok: true, mode: 'sync', generation: 1};
  const noList = {authorities: async () => ({personal, watchlist: {ok: false, reason: 'watchlist_unavailable'}})};
  assert.equal((await ask({}, noList)).http, 200);
  assert.deepEqual(refusal(await ask({watchlist: '1'}, noList)), [503, 'unavailable', 'watchlist_unavailable']);
  const gone = {programme: async () => ({state: 'unavailable', reason: 'availability_unavailable', marks: new Map(), filmIds: []})};
  assert.equal((await ask({}, gone)).http, 200);
  for (const input of [{programme: '1'}, {q: 'nobody at all', programme: '1'}, {q: ALIASED, programme: '1'}]) assert.deepEqual(refusal(await ask(input, gone)), [503, 'unavailable', 'availability_unavailable'], 'never an empty list');
  assert.deepEqual(refusal(await ask({programme: '1'}, {programme: undefined})).slice(0, 2), [503, 'unavailable'], 'the real reader without a published programme');
  const cut = await ask({programme: '1'}, {programme: programme('incomplete')});
  assert.deepEqual([cut.http, cut.body.programme, cut.body.items.length > 0], [200, {state: 'incomplete'}, true]);
  assert.deepEqual((await ask({programme: '1'}, {programme: programme('complete', [])})).body, {contract: 'person-catalog/1', state: 'ok', items: [], total: 0, programme: {state: 'complete'}}, 'a readable empty programme is a proven empty list');
  // An authority that moves during the read.
  const moving = () => { let calls = 0; return {authorities: async () => ({personal: {...personal, generation: (calls += 1)}, watchlist})}; };
  assert.ok((await ask({sort: 'name'}, moving())).body.items.every(item => item.counters.watched === null), 'an unfiltered page only loses the counter');
  for (const input of [{watched: '1'}, {sort: 'watched'}]) assert.deepEqual(refusal(await ask(input, moving())), [503, 'unavailable', 'film_facts_moved']);
  // Only the authority that moved counts: a moved Watchlist costs nothing but a Watchlist filter, and a moved personal authority does not refuse one.
  const listMoves = () => { let calls = 0; return {authorities: async () => ({personal, watchlist: {...watchlist, generation: (calls += 1)}})}; };
  assert.deepEqual((await ask({}, listMoves())).body, (await ask({})).body, 'the watched counters stay');
  assert.equal((await ask({watched: '1', sort: 'watched'}, listMoves())).http, 200);
  assert.deepEqual(refusal(await ask({sort: 'name', watchlist: '1'}, listMoves())), [503, 'unavailable', 'film_facts_moved']);
  const stood = await ask({}, moving());
  assert.deepEqual([stood.http, stood.body.fallbackSort, stood.body.items.every(item => item.counters.watched === null)], [200, 'name', true], 'facts that move mid-read cost the order and the counter, not the list');
  const watchedCursor = (await ask({limit: '3'})).body.next;
  assert.deepEqual(refusal(await ask({limit: '3', cursor: watchedCursor}, moving())), [409, 'stale_cursor', 'order_unavailable'], 'a list never changes order between pages');
  const listed = await ask({sort: 'name', watchlist: '1'}, moving());
  assert.ok(listed.http === 200 && listed.body.items.length > 0 && listed.body.items.every(item => item.counters.watched === null && item.counters.films !== null));
  let generation = 0;
  assert.deepEqual(refusal(await ask({}, {gate: async () => ({authority: {mode: 'canonical', generation: (generation += 1)}})})), [503, 'unavailable', 'person_generation_moved']);
  assert.deepEqual(refusal(await ask({}, {gate: async () => ({authority: {mode: 'legacy', generation: 0}})})), [503, 'unavailable', 'person_authority_legacy']);
  exec(file, 'ALTER TABLE person_portrait_source RENAME COLUMN reference TO reference_hidden');
  const blind = await ask({limit: '2'});
  assert.ok(blind.body.items.every(item => item.portrait.status === 'unavailable' && item.counters.films !== null), 'an unreadable portrait hides nobody');
  exec(file, 'ALTER TABLE person_portrait_source RENAME COLUMN reference_hidden TO reference');
  assert.deepEqual(refusal(await Catalog.personCatalogResponse({}, {})).slice(0, 2), [503, 'unavailable'], 'no database');
}

// ---- 10a. «Особо жду» (AIR-1136): only subscribed Persons, over the whole list and every plan ----
{
  const chosen = [P(2), P(5), P(14), ALIASED];
  const env = () => counting(file).env;
  const walk = async input => { const seen = []; let cursor; do { const {http, body} = await ask({subscribed: '1', limit: '1', ...input, ...(cursor ? {cursor} : {})}, {}, env()); assert.equal(http, 200, JSON.stringify(body)); seen.push(...idsOf(body)); cursor = body.next; } while (cursor); return seen; };
  assert.deepEqual(refusal(await ask({subscribed: '1'}, {}, env())), [503, 'unavailable', 'person_subscriptions_unavailable'], 'no table yet');
  // Only the table of 0105: this fixture's chain ends before the versions that migration checks for.
  exec(file, /CREATE TABLE person_subscription[\s\S]*?STRICT;/.exec(fs.readFileSync(new URL('../migrations/0105_person_subscription.sql', import.meta.url), 'utf8'))[0]);
  assert.deepEqual(await walk({}), [], 'no subscription, nobody');
  // One row under a retired id: it names the survivor.
  exec(file, chosen.map((id, i) => `INSERT INTO person_subscription (person_id,subscribed_at) VALUES (${q(id === P(14) ? 'person:actor/retired' : id)},'2026-12-0${i + 1}T00:00:00.000Z');`).join('') + `INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:actor/retired',${q(P(14))},'${AT}');`);
  for (const sort of ['watched', 'films', 'name']) assert.deepEqual((await walk({sort})).sort(), [...chosen].sort(), sort);
  assert.equal((await ask({subscribed: '1', sort: 'name'}, {}, env())).body.total, 4);
  assert.deepEqual(await walk({q: 'Clint'}), [ALIASED]);
  assert.deepEqual(await walk({q: 'common', sort: 'name'}), (await walk({sort: 'name'})).filter(id => id !== ALIASED));
  assert.deepEqual((await walk({q: 'common', sort: 'watched'})).sort(), [P(14), P(2), P(5)].sort());
  assert.deepEqual(await walk({q: ALIASED}), [ALIASED]);
  assert.deepEqual(await walk({q: P(3)}), []);
  // Combined with the other filters: the intersection, computed from the same route without the bell.
  for (const input of [{role: 'director'}, {watched: '1'}, {watchlist: '1'}, {programme: '1'}, {watchlist: '1', programme: '1'}]) {
    const all = idsOf((await ask({...input, sort: 'name', limit: '50'})).body);
    assert.deepEqual((await walk({...input, sort: 'name'})).sort(), all.filter(id => chosen.includes(id)).sort(), JSON.stringify(input));
  }
  assert.equal((await ask({subscribed: '1'}, {}, {...env(), NOTIFICATIONS: 'off'})).http, 200, 'the retired binding changes nothing');
  assert.deepEqual(refusal(await ask({subscribed: '2'})), [400, 'invalid_request', 'invalid_subscribed']);
  exec(file, "DELETE FROM person_subscription; DELETE FROM person_redirect WHERE from_id='person:actor/retired';");
}

// ---- 11. the published programme through its real reader: `available` and `soon` count, an expired show does not ----
const NOW = Date.parse(AT), H = 3600000;
{
  const show = (n, start) => `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,source_tmdb,canonical_film_id) VALUES ('run-1','tmdb_${n}','c1',${start},${start + 2 * H},'C','T','title_year','${n}',${q(F(n))});`;
  exec(file, "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-1',generation=5;" + `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('run-1','published','${AT}','${'a'.repeat(64)}','${AT}','${AT}');` + [1, 2, 5].map(n => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(F(n))},'tmdb','${n}',1,0);`).join('') + show(1, NOW - 4 * H) + show(2, NOW + 3 * H) + show(5, NOW - 200 * H));
  const {body} = await ask({programme: '1', limit: '50'}, {programme: undefined, now: () => NOW});
  const on = new Set([F(1), F(2)]), off = F(5);
  const want = stored().filter(person => [...person.films].some(id => on.has(id)));
  assert.deepEqual([body.programme, idsOf(body).sort()], [{state: 'complete'}, want.map(person => person.id).sort()]);
  // A stored show without a canonical Film makes the window partial: true members stay, absence is not proven, and the answer says so.
  exec(file, `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis) VALUES ('run-1','unbound','c9',${NOW},${NOW + H},'C','T','title_year');`);
  // Film 1 is in the archive (its show ended), Film 2 only airs later.
  for (const [filter, film] of [['archive', F(1)], ['soon', F(2)]]) {
    const one = await ask({[filter]: '1', limit: '50'}, {programme: undefined, now: () => NOW});
    assert.deepEqual(idsOf(one.body).sort(), stored().filter(person => person.films.has(film)).map(person => person.id).sort(), filter);
  }
  const partial = await ask({programme: '1', limit: '50'}, {programme: undefined, now: () => NOW});
  assert.deepEqual([partial.http, partial.body.programme, idsOf(partial.body)], [200, {state: 'incomplete'}, idsOf(body)]);
  exec(file, "DELETE FROM published_epg_show WHERE film_id='unbound'");
  // A window of 200 more Films, with 20 more credits in it: the whole set is read, so every order and text gives the full, exact list.
  const many = Array.from({length: 200}, (_, i) => 1001 + i);
  films(file, many.map(F));
  exec(file, many.map(n => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(F(n))},'tmdb','${n}',1,0);` + show(n, NOW + H)).join(''));
  exec(file, many.slice(0, 20).map((n, i) => credit(P(i), P(i), F(n), 'actor', 20)).join('\n'));
  const inWindow = new Set([...on, ...many.map(F)]), real = {programme: undefined, now: () => NOW};
  const member = person => [...person.films].some(id => inWindow.has(id));
  assert.ok(stored().filter(member).length > want.length, 'the larger window adds people');
  for (const input of [{}, {sort: 'films'}, {sort: 'watched', watched: '1'}, {role: 'director'}]) {
    const {items, first} = await walk({...input, programme: '1', limit: '7'}, real);
    const list = expected(stored(), input).filter(member).map(person => person.id);
    assert.deepEqual([first.programme, first.total, items.map(item => item.personId)], [{state: 'complete'}, list.length, list], JSON.stringify(input));
  }
  for (const input of [{q: 'common'}, {q: 'nobody at all'}, {q: ALIASED}]) {
    const plain = (await walk({...input, limit: '50'}, real)).items.map(item => item.personId), {items, first} = await walk({...input, programme: '1', limit: '50'}, real);
    const people = new Map(stored().map(person => [person.id, person]));
    assert.deepEqual([first.programme, items.map(item => item.personId)], [{state: 'complete'}, plain.filter(id => member(people.get(id)))], JSON.stringify(input));
  }
  assert.ok((await ask({}, {programme: undefined, now: () => NOW})).body.total > 0, 'a list without the filter does not read the window');
  exec(file, `DELETE FROM published_epg_show WHERE film_id IN (${many.map(n => q('tmdb_' + n)).join(',')})`);
  assert.ok(stored().some(person => person.films.has(off) && !want.some(item => item.id === person.id)), 'somebody has only the expired Film');
}

// ---- 12. the built Worker serves the route (bundle wiring) ----
{
  const {default: worker} = await import(pathToFileURL(workerBundle().index).href);
  const BUCKET = {async get() { return null; }, async put() { throw new Error('a read must not write'); }, async list() { return {objects: [], truncated: false}; }};
  const call = async (search, method = 'GET', env = {DB: d1Standin(file), BUCKET}) => worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/persons' + search, {method}), env, {waitUntil() {}});
  for (const search of ['', '?q=%D0%B8%D1%81%D1%82%D0%B2%D1%83%D0%B4', '?role=director&watched=1&watchlist=1&sort=watched', '?q=common&sort=films']) {
    const response = await call(search), body = await response.json();
    frozenList(body);
    assert.deepEqual([response.status, body.state, body.items.length > 0], [200, 'ok', true], search);
    assert.deepEqual(body, (await Catalog.personCatalogResponse(counting(file).env, new URLSearchParams(search))).body, 'the bundle answers what the module answers');
  }
  const wrong = await call('?sort=age');
  assert.deepEqual([wrong.status, (await wrong.json()).error], [400, {code: 'invalid_request', reason: 'invalid_sort'}], 'the typed error class survives the bundle');
  const head = await call('?sort=age', 'HEAD');
  assert.deepEqual([head.status, await head.text(), head.headers.get('Cache-Control')], [400, '', 'no-store']);
}

// ---- 13. reads only, and every plan is indexed ----
{
  // Every statement, those of a read batch included, under the D1 limits on bound parameters, compound SELECTs and expression depth.
  const statements = [], stats = {read: 0, written: 0};
  const env = {DB: d1Standin(file, {rowStats: stats, maxBinds: 100, compoundSelect: 5, exprDepth: 100, onQuery: text => { statements.push(text); }, onBatch: list => { statements.push(...list.map(item => item.text)); }})};
  const requests = [{}, {sort: 'name'}, {sort: 'name', role: 'both'}, {role: 'both'}, {watched: '1'}, {watchlist: '1'}, {programme: '1'}, {archive: '1'}, {soon: '1', watched: '1'}, {watched: '1', watchlist: '1', programme: '1', role: 'both'}, {sort: 'films'}, {sort: 'watched', watched: '1'}, {sort: 'watched', programme: '1'}, {q: 'common', watched: '1', watchlist: '1', programme: '1'}, {q: 'common', sort: 'watched'}, {q: ALIASED}];
  for (const input of requests) {
    const before = statements.length;
    assert.equal((await ask({...input, limit: '3'}, {}, env)).http, 200);
    assert.ok(statements.length - before <= 60, 'a bounded number of statements: ' + (statements.length - before) + ' for ' + JSON.stringify(input));
  }
  assert.equal(stats.written, 0, 'a GET writes nothing');
  assert.ok(statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements');
  const plans = statements.filter(text => /\) s( ON | WHERE)/.test(text));
  assert.ok(plans.length > 15);
  for (const text of plans) {
    const detail = (await env.DB.prepare('EXPLAIN QUERY PLAN ' + text).all()).results.map(row => row.detail.replace(/^[|`\s-]*/, '')).join('\n');
    assert.match(detail, /^(SEARCH|SCAN) /m);
    assert.equal(/^SCAN (c|s|film_person_credit_record|person_search_sort|person|person_record|film)\b(?! USING COVERING INDEX person_search_sort_order)/m.test(detail), false, 'no scan of Persons, credits or Films:\n' + text + '\n' + detail);
  }
}

// ---- 14. the held count order: one binding, as one isolate serves it ----
{
  const seen = [], stats = {read: 0, written: 0};
  const env = {DB: d1Standin(file, {rowStats: stats, onQuery: text => { seen.push(text); }, onBatch: list => { seen.push(...list.map(item => item.text)); }})};
  let at = 1000;
  const deps = {now: () => at};
  const built = () => seen.filter(text => /GROUP BY c\.person_id/.test(text)).length;
  const all = async input => {
    const items = [];
    let cursor, total;
    do {
      const {http, body} = await ask({...input, limit: '7', ...(cursor ? {cursor} : {})}, deps, env);
      assert.equal(http, 200, JSON.stringify([input, body.error]));
      total ??= body.total;
      items.push(...body.items);
      cursor = body.next;
    } while (cursor);
    assert.equal(total, items.length);
    return items;
  };
  const fresh = async input => (await walk({...input, limit: '7'})).items;
  const inputs = [{}, {sort: 'films'}, {sort: 'watched', dir: 'asc'}, {sort: 'films', dir: 'asc', role: 'actor'}, {watched: '1'}, {watchlist: '1'}, {sort: 'films', programme: '1'}];
  for (const input of inputs) {
    const before = built(), items = await all(input);
    assert.equal(built(), before + 1, 'one computation for every page of ' + JSON.stringify(input));
    assert.deepEqual(items, await fresh(input), JSON.stringify(input));
    await all(input);
    assert.equal(built(), before + 1, 'a repeat computes nothing');
  }
  assert.equal(stats.written, 0, 'holding the order writes nothing');
  // The owner's own changes show on the next request.
  for (const [change, input] of [
    [fact(7, 'watched', 1), {}],
    [`UPDATE personal_fact SET value=0,rev=rev+1,updated_at='2026-12-30T00:00:00.000Z' WHERE film_id=${q(F(1))} AND kind='watched';`, {}],
    [`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F(5))},'2026-12-30T00:00:00.000Z');`, {watchlist: '1'}],
    [`INSERT INTO film_removed (film_id) VALUES (${q(F(3))});`, {sort: 'films'}],
  ]) {
    await all(input);
    const before = built();
    exec(file, change);
    assert.deepEqual(await all(input), await fresh(input), change);
    assert.equal(built(), before + 1, change);
  }
  // Another producer's change waits for the hour; the card counters are read live.
  const held = await all({sort: 'films'}), last = held.at(-1).personId;
  exec(file, [8, 10, 11, 12, 13, 15, 16, 17].map(n => credit(last, last, F(n), 'actor', 40 + n)).join('\n'));
  at += Catalog.PERSON_CATALOG_ORDER_TTL_MS - 1;
  const still = await all({sort: 'films'});
  assert.deepEqual(still.map(item => item.personId), held.map(item => item.personId));
  assert.ok(still.at(-1).counters.films > held.at(-1).counters.films);
  at += 1;
  assert.deepEqual(await all({sort: 'films'}), await fresh({sort: 'films'}));
  assert.notEqual((await all({sort: 'films'})).at(-1).personId, last);
}

// ---- 14b. one computation per version: shared, dropped on failure, given up on when it never settles ----
{
  const gates = [];
  let computed = 0, plan = () => null;
  const DB = d1Standin(file), batch = DB.batch.bind(DB);
  DB.batch = async list => {
    if (list.some(item => /GROUP BY c\.person_id/.test(item.text))) await plan(computed++);
    return batch(list);
  };
  const env = {DB}, films = (deps = {}) => ask({sort: 'films', limit: '7'}, deps, env);
  const tick = () => new Promise(resolve => setTimeout(resolve, 200));

  plan = () => new Promise(resolve => gates.push(resolve));
  const both = [films(), films()];
  await tick();
  gates.splice(0).forEach(open => open());
  const [one, two] = await Promise.all(both);
  assert.deepEqual([computed, one.http, idsOf(one.body)], [1, 200, idsOf(two.body)], 'concurrent requests share one computation');

  // A merged Film changes the version; the list of the shape is replaced, not kept beside it.
  exec(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:999001',${q(F(1))},'${AT}');`);
  plan = () => null;
  await films();
  await films();
  assert.equal(computed, 2, 'a Film merge rebuilds once');

  exec(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:999002',${q(F(1))},'${AT}');`);
  plan = async () => { await tick(); throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.'); };
  const failed = await Promise.all([films(), films()]);
  assert.deepEqual([computed, failed.map(answer => answer.http)], [3, [503, 503]], 'a failed computation fails its waiters and is not repeated at once');
  plan = () => null;
  assert.equal((await films()).http, 200);
  assert.equal(computed, 4, 'the next request computes again');

  exec(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:999003',${q(F(1))},'${AT}');`);
  plan = at => (at === 4 ? new Promise(() => {}) : null);
  films(); // its computation never settles, as after a cancelled request
  await tick();
  const waiter = await films({orderWaitMs: 50});
  assert.deepEqual([computed, waiter.http], [6, 200], 'a waiter gives up and computes itself');
  await films();
  assert.equal(computed, 6);
}

// ---- 15. the refusal line names the class of the failed D1 call ----
{
  const {default: worker} = await import(pathToFileURL(workerBundle().index).href);
  const BUCKET = {async get() { return null; }};
  const lines = [], log = console.log;
  const DB = d1Standin(file, {onQuery: text => { if (/person_search_state/.test(text)) throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.'); }});
  console.log = line => lines.push(String(line));
  try {
    assert.equal((await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/persons'), {DB, BUCKET}, {waitUntil() {}})).status, 503);
  } finally {
    console.log = log;
  }
  const line = lines.map(text => JSON.parse(text)).find(item => item.event === 'person_catalog_unavailable');
  assert.deepEqual([line.reason, line.d1Error], ['person_search_unavailable', 'queued_too_long']);
}
console.log('person-catalog-api: ok');
