import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-942: the ordered discovery reader on the REAL migrated schema (full chain through 0078), not a hand-built film table.
// Functional proof: cursor paging against an independent ordering, exact typed codes for unavailable storage versus an absent schema,
// input bounds, a write-free read, and the plan of every statement the reader actually emits. The scale/VM measurement is film-discovery-order-reader-scale.mjs.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {DISCOVERY_ORDER_LIMIT, readDiscoveryOrder} from '../src/film-discovery-order.js';
import {code, cursorOf, faulty, planOf, reference, seed, seedRows} from './film-discovery-order-reader-lib.mjs';

const envOf = file => ({DB: d1Standin(file)});
const FACTS = 'SELECT id, discovered_at_ms, discovery_source, discovery_generation, discovery_programme_run_id, discovery_proof_digest FROM film ORDER BY id';

// 1. Unavailable is not end-of-catalog and not an absent schema: exact codes.
{
  const ok = migrated(78);
  const dbOf = file => d1Standin(file);
  // Missing or unusable binding.
  for (const env of [undefined, null, {}, {DB: null}, {DB: {}}, {DB: {all: async () => []}}]) assert.equal(await code(readDiscoveryOrder(env, {limit: 5})), 'film_discovery_unavailable', JSON.stringify(env));
  // Genuinely absent or partial schema is film_discovery_schema.
  assert.equal(await code(readDiscoveryOrder(envOf(migrated(77)), {limit: 5})), 'film_discovery_schema');
  const partial = migrated(77);
  sql(partial, 'ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER');
  assert.equal(await code(readDiscoveryOrder(envOf(partial), {limit: 5})), 'film_discovery_schema', 'columns without the rest');
  const noIndex = migrated(78);
  sql(noIndex, 'DROP INDEX film_discovery_order');
  assert.equal(await code(readDiscoveryOrder(envOf(noIndex), {limit: 5})), 'film_discovery_schema', 'columns without the index');
  // A thrown read, a failed envelope or a malformed result is unavailable, for the schema probes and for each page statement.
  const boom = () => { throw new Error('D1_ERROR: Network connection lost'); };
  const faults = {
    thrown: boom,
    failedEnvelope: async () => ({success: false}),
    noResults: async () => ({success: true}),
    notArray: async () => ({success: true, results: {}}),
    nullAnswer: async () => null,
    wrongShape: async () => ({success: true, results: [{film_id: 7, discovered_ms: 'x', state: 'maybe'}]})
  };
  const columns = text => text.includes('pragma_table_info'), index = text => text.includes("name='film_discovery_order'"), page = text => text.includes('ORDER BY') && text.includes('FROM film');
  for (const [name, fault] of Object.entries(faults)) {
    assert.equal(await code(readDiscoveryOrder({DB: faulty(dbOf(ok), columns, fault)}, {limit: 5})), 'film_discovery_unavailable', 'columns probe: ' + name);
    assert.equal(await code(readDiscoveryOrder({DB: faulty(dbOf(ok), index, fault)}, {limit: 5})), 'film_discovery_unavailable', 'index probe: ' + name);
    assert.equal(await code(readDiscoveryOrder({DB: faulty(dbOf(ok), page, fault)}, {limit: 5})), 'film_discovery_unavailable', 'first page: ' + name);
  }
  assert.equal((await readDiscoveryOrder({DB: faulty(dbOf(ok), columns, boom)}, {limit: 5}).catch(error => error)).cause?.message, 'D1_ERROR: Network connection lost', 'the cause is kept');
  // One page row at a time, otherwise valid: lossy or inconsistent rows are malformed; the valid zero/unknown and positive/proven controls pass.
  const rowOf = (discovered_ms, state, film_id = 'film:x') => async () => ({success: true, results: [{film_id, discovered_ms, state}]});
  const read = fault => readDiscoveryOrder({DB: faulty(dbOf(ok), page, fault)}, {limit: 5});
  for (const [name, fault] of Object.entries({
    nullKey: rowOf(null, 'proven'), falseKey: rowOf(false, 'unknown'), emptyKey: rowOf('', 'unknown'), stringKey: rowOf('5', 'proven'), numericStringZero: rowOf('0', 'unknown'),
    fractional: rowOf(1.5, 'proven'), negative: rowOf(-1, 'proven'), unsafe: rowOf(2 ** 53, 'proven'), nan: rowOf(NaN, 'unknown'), infinite: rowOf(Infinity, 'proven'),
    oneUnknown: rowOf(1, 'unknown'), zeroProven: rowOf(0, 'proven'), badState: rowOf(1, 'PROVEN'), noState: rowOf(1, undefined),
    badId: rowOf(0, 'unknown', 'x'), numericId: rowOf(0, 'unknown', 7), longId: rowOf(0, 'unknown', 'film:' + 'x'.repeat(200))
  })) assert.equal(await code(read(fault)), 'film_discovery_unavailable', 'malformed row: ' + name);
  assert.deepEqual((await read(rowOf(0, 'unknown'))).rows, [{filmId: 'film:x', discoveredMs: 0, state: 'unknown'}], 'valid zero/unknown');
  assert.deepEqual((await read(rowOf(5_000_000_000_000, 'proven'))).rows, [{filmId: 'film:x', discoveredMs: 5_000_000_000_000, state: 'proven'}], 'valid positive/proven');
  // A genuinely empty successful page stays empty.
  assert.deepEqual((await readDiscoveryOrder(envOf(ok), {limit: 5})).rows, []);

  // A failed older seek after a valid same-key tail is unavailable, not a truncated page.
  const rows = seedRows(300), file = migrated(78);
  seed(file, rows);
  const expected = reference(rows);
  const tie = expected.filter(r => r.discoveredMs === 5_000_000_000_000);
  const cursor = cursorOf(tie[tie.length - 4]); // three rows of the tie group remain
  const real = await readDiscoveryOrder(envOf(file), {after: cursor, limit: 10});
  assert.equal(real.rows.length, 10);
  assert.deepEqual(real.rows.slice(0, 3).map(r => r.discoveredMs), [5_000_000_000_000, 5_000_000_000_000, 5_000_000_000_000]);
  const olderOnly = text => /WHERE .* < \?|WHERE .*<\s*\?/.test(text.replace(/\s+/g, ' ')) && text.includes('ORDER BY') && !text.includes(' id > ');
  for (const [name, fault] of Object.entries(faults)) assert.equal(await code(readDiscoveryOrder({DB: faulty(dbOf(file), olderOnly, fault)}, {after: cursor, limit: 10})), 'film_discovery_unavailable', 'older seek: ' + name);
}

// 2. Whole-catalog cursor paging equals the independent ordering at several page sizes.
{
  const rows = seedRows(500);
  const file = migrated(78);
  seed(file, rows);
  const expected = reference(rows);
  const before = JSON.stringify(sql(file, FACTS));
  const env = envOf(file);
  for (const size of [1, 7, 33, 100]) {
    const got = [];
    let after = null;
    for (let pages = 0; pages < 2000; pages++) {
      const {rows: page} = await readDiscoveryOrder(env, {after, limit: size});
      if (!page.length) break;
      assert.ok(page.length <= size, 'bounded page');
      got.push(...page);
      after = cursorOf(page[page.length - 1]);
    }
    assert.deepEqual(got, expected, 'page size ' + size);
  }
  assert.equal(new Set(expected.map(r => r.state)).size, 2, 'both proven and unknown rows');
  // The live tuple that lacks only a generation is unknown on v78 (SQL NULL must not make it proven), and the oracle says so explicitly.
  const missingGeneration = sql(file, "SELECT id FROM film WHERE discovery_source='discovery' AND discovery_generation IS NULL AND discovered_at_ms>0 AND discovery_proof_digest IS NOT NULL AND discovery_programme_run_id IS NOT NULL").map(r => r.id);
  assert.ok(missingGeneration.length > 10);
  for (const id of missingGeneration) assert.deepEqual(expected.find(r => r.filmId === id), {filmId: id, discoveredMs: 0, state: 'unknown'});
  assert.ok(expected.some(r => r.filmId.startsWith('film:Z')) && expected.some(r => r.filmId.startsWith('film:a')), 'mixed-case ids');
  const zeros = expected.filter(r => r.discoveredMs === 0).map(r => r.filmId);
  assert.deepEqual(zeros, [...zeros].sort(), 'zero class is BINARY by id');
  assert.equal(JSON.stringify(sql(file, FACTS)), before, 'the read writes nothing');
  const resumed = await readDiscoveryOrder(env, {after: {discoveredMs: 5_000_000_000_000, filmId: 'film:0'}, limit: 3});
  assert.equal(resumed.rows[0].discoveredMs, 5_000_000_000_000, 'a cursor needs no stored row');
  assert.equal(await code(readDiscoveryOrder(env, {limit: DISCOVERY_ORDER_LIMIT + 1})), 'film_discovery_bounded');
  assert.equal(await code(readDiscoveryOrder(env, {limit: 0})), 'film_discovery_bounded');
  assert.equal(await code(readDiscoveryOrder(env, {after: {discoveredMs: -1, filmId: 'film:x'}, limit: 3})), 'film_discovery_invalid');
  assert.equal(await code(readDiscoveryOrder(env, {after: {discoveredMs: 1, filmId: 'x'}, limit: 3})), 'film_discovery_invalid');
}

// 3. The statements the reader actually emits seek the index: same/zero by expression equality and id, older by expression range, no sort.
{
  const rows = seedRows(1200);
  const file = migrated(78);
  seed(file, rows);
  const expected = reference(rows);
  const seen = [];
  const env = {DB: d1Standin(file, {onQuery: text => { if (/ORDER BY/.test(text) && /FROM film/.test(text) && !/pragma_table_info/.test(text)) seen.push(text); }})};
  const tie = expected.filter(r => r.discoveredMs === 5_000_000_000_000), zero = expected.filter(r => r.discoveredMs === 0), distinct = expected.filter(r => r.discoveredMs > 5_000_000_000_000);
  const pages = [
    {}, // first
    {after: cursorOf(distinct[Math.floor(distinct.length / 2)])}, // deep older
    {after: cursorOf(tie[Math.floor(tie.length / 2)])}, // deep tie
    {after: cursorOf(tie[tie.length - 31])}, // same tail then older
    {after: cursorOf(zero[Math.floor(zero.length / 2)])}, // deep zero
    {after: cursorOf(zero[zero.length - 31])} // terminal zero page
  ];
  for (const page of pages) await readDiscoveryOrder(env, {...page, limit: 100});
  const kinds = {first: 0, same: 0, older: 0};
  for (const text of seen) {
    const plan = planOf(file, text);
    assert.equal(/TEMP B-TREE/.test(plan), false, 'no sort: ' + plan);
    if (/discovered_ms = |= \d+ AND id > '/.test(text) || / AND id > '/.test(text)) {
      kinds.same++;
      assert.match(plan, /SEARCH film USING INDEX film_discovery_order \(<expr>=\? AND id>\?\)/, 'same-key tail seeks expression and id: ' + plan);
    } else if (/< \d+ ORDER BY/.test(text.replace(/\s+/g, ' '))) {
      kinds.older++;
      assert.match(plan, /SEARCH film USING INDEX film_discovery_order \(<expr><\?\)/, 'older seeks the expression range: ' + plan);
    } else {
      kinds.first++;
      assert.match(plan, /USING INDEX film_discovery_order/, 'first walks the index in order: ' + plan);
    }
  }
  assert.deepEqual([kinds.first > 0, kinds.same > 0, kinds.older > 0], [true, true, true], 'every statement kind was emitted: ' + JSON.stringify(kinds));
  // Two statements for a page that crosses the tie group; a terminal zero page ends without an older row.
  const crossing = await readDiscoveryOrder(env, {after: cursorOf(tie[tie.length - 31]), limit: 100});
  assert.equal(crossing.rows.slice(0, 30).every(r => r.discoveredMs === 5_000_000_000_000), true);
  assert.ok(crossing.rows[30].discoveredMs < 5_000_000_000_000);
  const terminal = await readDiscoveryOrder(env, {after: cursorOf(zero[zero.length - 31]), limit: 100});
  assert.equal(terminal.rows.length, 30);
}

console.log('film-discovery-order-reader: ok');
