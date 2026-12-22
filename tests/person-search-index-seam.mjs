import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-982 S4 (ADR 0270 decisions 3 and 4): the conformance contract of the ONE narrow seam between the Person search reader and the Person-owned derived term index (src/person-search-index-access.js).
// S1 delivers the real migration and builder under its own physical names; whatever it chooses, THIS file is the check that the reader still reaches every row through an index: each seam statement runs on the
// index schema, is a SELECT, binds only its parameters, and its query plan is a SEARCH over a key or covering index (never a SCAN of the term table, never a temp B-tree sort). The schema here is the in-test
// stand-in of tests/support/person-search-fixture.mjs, which follows the provisional names; changing the names means changing the seam and this fixture together.
import assert from 'node:assert/strict';
import {world, exec, INDEX_DDL} from './support/person-search-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import {PersonSearchIndex, READY_SQL, PERSON_SEARCH_TABLES, NO_SUCH_SCHEMA} from '../src/person-search-index-access.js';

const file = world();
exec(file, INDEX_DDL + "INSERT INTO person_search_state (id,state) VALUES (1,'open');");
const db = d1Standin(file);
const plan = async ({sql, params}) => (await db.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...params).all()).results.map(row => row.detail);
const POS2 = ['person:a', 1], POS3 = ['term', 'person:a', 1], SORT = ['key', 'person:a'];
const statements = {
  exact: [PersonSearchIndex.exact('abc', null, 5), PersonSearchIndex.exact('abc', POS2, 5)],
  prefix: [PersonSearchIndex.prefix('abc', null, 5), PersonSearchIndex.prefix('abc', POS3, 5)],
  gram: [PersonSearchIndex.gram('abc', null, 5), PersonSearchIndex.gram('abc', POS2, 5)],
  token: [PersonSearchIndex.token('ab', null, 5), PersonSearchIndex.token('ab', POS3, 5)],
  gramCount: [PersonSearchIndex.gramCount('abc', 9)], tokenCount: [PersonSearchIndex.tokenCount('ab', 9)],
  gramPostings: [PersonSearchIndex.gramPostings('abc', 9)], tokenPostings: [PersonSearchIndex.tokenPostings('ab', 9)],
  sortNamed: [PersonSearchIndex.sortNamed(false, null, 5), PersonSearchIndex.sortNamed(false, SORT, 5), PersonSearchIndex.sortNamed(true, null, 5), PersonSearchIndex.sortNamed(true, SORT, 5)],
  sortUnnamed: [PersonSearchIndex.sortUnnamed(false, null, 5), PersonSearchIndex.sortUnnamed(false, ['person:a'], 5), PersonSearchIndex.sortUnnamed(true, ['person:a'], 5)],
  namesOf: [PersonSearchIndex.namesOf(['person:a', 'person:b'])], sortOf: [PersonSearchIndex.sortOf(['person:a', 'person:b'])],
};
for (const [name, list] of Object.entries(statements)) {
  for (const statement of list) {
    assert.ok(/^SELECT/i.test(statement.sql), name + ' is a SELECT');
    assert.equal((statement.sql.match(/\?/g) || []).length, statement.params.length, name + ' binds exactly its parameters');
    const detail = (await plan(statement)).join(' | ');
    assert.ok(/SEARCH|SCAN person_search_sort USING (COVERING )?INDEX person_search_sort_order/.test(detail), name + ' reaches rows through a key or covering index: ' + detail);
    assert.equal(/USE TEMP B-TREE/.test(detail), false, name + ' needs no sort of its own: ' + detail);
    assert.equal(/SCAN person_search_term(?! USING)/.test(detail), false, name + ' never scans the term table: ' + detail);
  }
}
assert.ok(/person_search_term_by_person/.test((await plan(statements.namesOf[0])).join(' ')), 'the per-Person probe uses the covering by-person index');
// the readiness statement is one SELECT over both covering indexes and the one-row marker
const ready = (await db.prepare(READY_SQL).bind().all()).results[0];
assert.deepEqual({term: ready.term, sort: ready.sort, state: ready.state}, {term: null, sort: null, state: 'open'}, 'an open marker over an empty (but built) index');
assert.ok(NO_SUCH_SCHEMA.test('no such table: person_search_term') && NO_SUCH_SCHEMA.test('no such index: person_search_term_by_person'));
assert.deepEqual(Object.values(PERSON_SEARCH_TABLES).sort(), ['person_search_sort', 'person_search_sort_order', 'person_search_state', 'person_search_term', 'person_search_term_by_person']);
console.log('person-search-index-seam: ok');
