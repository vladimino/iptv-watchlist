import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S4 review fixes (ADR 0270 decision 3): the index holds a name cut at 120 characters and at most 20 distinct words per name; the reader verifies against the FULL stored name.
// Also a parity check of the test builder double against the S1 builder (src/domain/person-search-index.js, imported by this TEST only, never by the runtime chain).
import assert from 'node:assert/strict';
import {world, canonize, seedPerson, exec, rows, reindex, counting, INDEX_DDL, indexUnit} from './support/person-search-fixture.mjs';
import * as Search from '../src/person-search-reader.js';
import {buildPersonSearchRows} from '../src/domain/person-search-index.js';
import {normalizeFilmSearchText as norm} from '../src/domain/film-search.js';

globalThis.fetch = () => { throw new Error('network is forbidden'); };
const L = 'person:actor/long-name', M = 'person:actor/many-words', P = 'person:actor/plain';
const WORDS8 = ['maximilianbartholo', 'montgomeryfitzgeral', 'wellingtonalexander', 'christopherlivings', 'hargreavesthackera', 'pembertonravenscro', 'underwoodzephyrine', 'quartermainestanho'];
const LONG = WORDS8.join(' ');   // 8 words (the query limit), 150 characters
assert.ok(Array.from(norm(LONG)).length > 130, 'the fixture name is longer than the 120-character cut');
const cut = Array.from(norm(LONG)).slice(0, 120).join('').trimEnd();
const WORDS = Array.from({length: 24}, (_, i) => 'w' + String.fromCharCode(97 + i).repeat(3));   // 24 distinct words: wMMM
const MANY = WORDS.join(' ');

const file = world();
await seedPerson(file, L, [LONG]);
await seedPerson(file, M, [MANY]);
await seedPerson(file, P, ['Plain Person']);
canonize(file);
exec(file, INDEX_DDL);
await reindex(file, [L, M, P]);
exec(file, "INSERT INTO person_search_state (id,state) VALUES (1,'open')");
const respond = (env, input) => Search.personSearchResponse(env, input, {requireCanonical: true});
const ids = body => body.items.filter(item => item.kind === 'person').map(item => item.personId);
const {env} = counting(file);

// the index really holds the cut
assert.equal(rows(file, `SELECT term FROM person_search_term WHERE person_id='${L}' AND kind='name'`)[0].term, cut);

// exact: the whole full name (longer than the cut) is tier 1, found through the cut of the query and verified against the stored full name
{
  const r = await respond(env, {q: LONG});
  assert.deepEqual(ids(r.body), [L]);
  assert.equal(r.body.items[0].matched.tier, 1);
}
// a query that extends past the cut but is NOT the stored name misses (the cut text equals its cut, the full text does not)
assert.deepEqual(ids((await respond(env, {q: LONG + 'x'})).body), [], 'longer than the name (extends the last word)');
assert.deepEqual(ids((await respond(env, {q: LONG.slice(0, -1) + 'q'})).body), [], 'differs after the cut');
// prefix: a query longer than the cut that the full name extends is tier 2
{
  const prefix = WORDS8.slice(0, 7).join(' ');
  assert.ok(Array.from(norm(prefix)).length > 120);
  const r = await respond(env, {q: prefix});
  assert.deepEqual(ids(r.body), [L]);
  assert.equal(r.body.items[0].matched.tier, 2);
}
// prefix inside the cut keeps working
assert.equal((await respond(env, {q: 'maximilianbartholo montgomeryfitzgeral'})).body.items[0].matched.tier, 2);
// substring that crosses the cut (starts before char 120, ends after it) hits; one that lies wholly after the cut cannot be driven by an index row, but its leading part crossing hits
{
  const start = Array.from(norm(LONG)).slice(100, 140).join('');
  const r = await respond(env, {q: start});
  assert.deepEqual(ids(r.body), [L], 'a substring that crosses the cut');
  assert.equal(r.body.items[0].matched.tier, 3);
  assert.deepEqual(ids((await respond(env, {q: start.slice(0, -1) + 'q'})).body), [], 'a non-matching crossing query misses');
}
// a multi-token query whose last token lies after the cut: the first gram is indexed, the verification reads the full name
assert.deepEqual(ids((await respond(env, {q: 'montgomeryfitzgeral underwoodzephyrine'})).body), [L]);
assert.deepEqual(ids((await respond(env, {q: 'montgomeryfitzgeral underwoodzephyrinq'})).body), []);

// ---- 20 distinct words per name: words after the 20th are found by grams (tokens of three or more characters), a short token past word 20 is not an index term ----
assert.equal(rows(file, `SELECT COUNT(*) n FROM person_search_term WHERE person_id='${M}' AND kind='token'`)[0].n, 20);
assert.deepEqual(ids((await respond(env, {q: 'wxxx'})).body), [M], 'word 24 found through its trigrams');
assert.deepEqual(ids((await respond(env, {q: 'wsss'})).body), [M], 'word 19 found');

// ---- parity of the test builder double with the S1 builder ----
for (const id of [L, M, P]) {
  const unit = await indexUnit(file, id);
  const mine = unit.termRows.map(([kind, term, nameId, mask]) => `${kind}|${term}|${nameId}|${mask}`).sort();
  const text = id === L ? LONG : id === M ? MANY : 'Plain Person';
  const s1 = buildPersonSearchRows({personId: id, preferredName: text, originalName: null, nameFacts: [], aliases: []});
  assert.deepEqual(mine.filter(row => row.startsWith('name|')).length, s1.names.length);
  const theirs = s1.terms.map(row => `${row.kind}|${row.term}|${row.nameId}|${row.srcMask}`).sort();
  // the double derives the SAME terms from the same authority; only the src_mask of a name that is preferred AND an alias is allowed to differ in the double's source labelling
  const strip = rowsList => rowsList.map(row => row.split('|').slice(0, 3).join('|'));
  assert.deepEqual(strip(mine), strip(theirs), id + ' terms match the S1 builder');
  assert.deepEqual([unit.sortKey, unit.unnamed], [s1.sort.sortKey, s1.sort.unnamed], id + ' sort row matches the S1 builder');
}
console.log('person-search-long-names: ok');
