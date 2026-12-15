// AIR-942: the ordered discovery reader on the REAL migrated schema (full chain through 0078), not a hand-built film table.
// Pages the whole catalog by cursor and compares every page with an independent in-test ordering; proves typed unavailability on v77,
// bounded seeks (plan + VM steps at two sizes) and that a read writes nothing. Offline sqlite only.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {DISCOVERY_ORDER_EXPR, DISCOVERY_ORDER_LIMIT, DISCOVERY_ORDER_STATE, discoveryOrderSql, readDiscoveryOrder} from '../src/film-discovery-order.js';

const envOf = file => ({DB: d1Standin(file)});
const digest = 'a'.repeat(64);
const code = async promise => { try { await promise; } catch (error) { return error.code || error.message; } return null; };
const vmSteps = (file, text) => { const r = sqliteSync(['-bail', file], {input: '.stats vmstep\n' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const m = /VM-steps:\s*(\d+)/.exec(String(r.stdout)); assert.ok(m, String(r.stdout)); return Number(m[1]); };
const planOf = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'EXPLAIN QUERY PLAN ' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const q = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replace(/'/g, "''") + "'";

// Classes: proven live (distinct and tied instants), proven historical, bare timestamp (unknown), digest without instant (unknown), nothing (unknown).
function seedRows(size) {
  const rows = [];
  for (let i = 1; i <= size; i++) {
    const id = 'film:' + (i % 7 === 0 ? 'Z' : i % 11 === 0 ? 'a' : 'm') + String(i).padStart(5, '0'); // mixed case: BINARY order differs from localeCompare
    const kind = i % 6;
    let fact = [null, null, null, null, null];
    if (kind === 1) fact = [9_000_000_000_000 - i * 1_000_000, 'discovery', 4, 'run-1', digest];
    else if (kind === 2) fact = [5_000_000_000_000, 'discovery', 4, 'run-1', digest]; // one big tie group
    else if (kind === 3) fact = [5_000_000_000_000, 'historical', null, null, digest]; // same instant, historical provenance
    else if (kind === 4) fact = [7_000_000_000_000, null, null, null, null]; // bare timestamp: unknown
    else if (kind === 5) fact = [null, null, null, null, digest]; // digest alone: unknown
    rows.push({id, fact});
  }
  return rows;
}
const keyOf = fact => (fact[0] > 0 && fact[4] && ((fact[1] === 'discovery' && fact[2] >= 0 && fact[3] !== null) || (fact[1] === 'historical' && fact[2] === null && fact[3] === null))) ? fact[0] : 0;
const reference = rows => rows.map(r => ({filmId: r.id, discoveredMs: keyOf(r.fact), state: keyOf(r.fact) > 0 ? 'proven' : 'unknown'}))
  .sort((a, b) => b.discoveredMs - a.discoveredMs || (a.filmId < b.filmId ? -1 : a.filmId > b.filmId ? 1 : 0));
function seed(file, rows) {
  for (let i = 0; i < rows.length; i += 400) {
    const values = rows.slice(i, i + 400).map(r => `(${q(r.id)},1,'t',${r.fact.map(q).join(',')})`).join(',');
    sql(file, `INSERT INTO film (id,contract_version,updated_at,discovered_at_ms,discovery_source,discovery_generation,discovery_programme_run_id,discovery_proof_digest) VALUES ${values}`);
  }
}

// 1. v77 has no columns: typed unavailable, never an empty page or a guess. v78 reads.
{
  const old = migrated(77);
  assert.equal(await code(readDiscoveryOrder(envOf(old), {limit: 5})), 'film_discovery_schema');
  const empty = migrated(78);
  assert.deepEqual((await readDiscoveryOrder(envOf(empty), {limit: 5})).rows, []);
  assert.equal(await code(readDiscoveryOrder({}, {limit: 5})) !== null, true, 'missing binding is typed, not an empty page');
}

// 2. Whole-catalog cursor paging equals the independent ordering for several page sizes, including pages that start inside the tie group and the zero class.
{
  const rows = seedRows(500);
  const file = migrated(78);
  seed(file, rows);
  const expected = reference(rows);
  const before = JSON.stringify(sql(file, 'SELECT id, discovered_at_ms, discovery_source, discovery_generation, discovery_programme_run_id, discovery_proof_digest FROM film ORDER BY id'));
  const env = envOf(file);
  for (const size of [1, 7, 33, 100]) {
    const got = [];
    let after = null;
    for (let pages = 0; pages < 2000; pages++) {
      const {rows: page} = await readDiscoveryOrder(env, {after, limit: size});
      if (!page.length) break;
      assert.ok(page.length <= size, 'bounded page');
      got.push(...page);
      const last = page[page.length - 1];
      after = {discoveredMs: last.discoveredMs, filmId: last.filmId};
    }
    assert.deepEqual(got, expected, 'page size ' + size);
  }
  assert.equal(new Set(expected.map(r => r.state)).size, 2, 'fixture has both proven and unknown rows');
  assert.ok(expected.some(r => r.filmId.startsWith('film:Z')) && expected.some(r => r.filmId.startsWith('film:a')), 'mixed-case ids present');
  // BINARY: uppercase 'Z' sorts before lowercase 'a' and 'm' inside one class.
  const zeros = expected.filter(r => r.discoveredMs === 0).map(r => r.filmId);
  assert.deepEqual(zeros, [...zeros].sort(), 'zero class is BINARY by id');
  // The reader never writes.
  assert.equal(JSON.stringify(sql(file, 'SELECT id, discovered_at_ms, discovery_source, discovery_generation, discovery_programme_run_id, discovery_proof_digest FROM film ORDER BY id')), before);
  // A cursor on a row that no longer exists still resumes after its position (no row required).
  const resumed = await readDiscoveryOrder(env, {after: {discoveredMs: 5_000_000_000_000, filmId: 'film:0'}, limit: 3});
  assert.equal(resumed.rows[0].discoveredMs, 5_000_000_000_000);
  assert.ok(resumed.rows.every(r => r.discoveredMs <= 5_000_000_000_000));
  // Input contract.
  assert.equal(await code(readDiscoveryOrder(env, {limit: DISCOVERY_ORDER_LIMIT + 1})), 'film_discovery_bounded');
  assert.equal(await code(readDiscoveryOrder(env, {limit: 0})), 'film_discovery_bounded');
  assert.equal(await code(readDiscoveryOrder(env, {after: {discoveredMs: -1, filmId: 'film:x'}, limit: 3})), 'film_discovery_invalid');
  assert.equal(await code(readDiscoveryOrder(env, {after: {discoveredMs: 1, filmId: 'x'}, limit: 3})), 'film_discovery_invalid');
}

// 3. Bounded access on the real schema: every page kind seeks the index without a sort, and the work does not grow with the catalog.
{
  const measure = size => {
    const file = migrated(78);
    seed(file, seedRows(size));
    const e = DISCOVERY_ORDER_EXPR, s = DISCOVERY_ORDER_STATE;
    const first = discoveryOrderSql('first').replace('LIMIT ?', 'LIMIT 100');
    const older = `SELECT id AS film_id, ${e} AS discovered_ms, ${s} AS state FROM film WHERE ${e} < 8998500000000 ORDER BY ${e} DESC, id LIMIT 100`;
    const tie = `SELECT id AS film_id, ${e} AS discovered_ms, ${s} AS state FROM film WHERE ${e} = 5000000000000 AND id > 'film:Z00014' ORDER BY id LIMIT 100`;
    const zero = `SELECT id AS film_id, ${e} AS discovered_ms, ${s} AS state FROM film WHERE ${e} = 0 AND id > 'film:Z00014' ORDER BY id LIMIT 100`;
    const offset = `SELECT id FROM film ORDER BY ${e} DESC, id LIMIT 100 OFFSET ${Math.floor(size * 0.75)}`;
    for (const [name, text] of Object.entries({first, older, tie, zero})) {
      const plan = planOf(file, text);
      assert.match(plan, /USING INDEX film_discovery_order/, name + ': ' + plan);
      assert.equal(/TEMP B-TREE|SCAN film(?! USING)/.test(plan), false, name + ' neither sorts nor scans: ' + plan);
    }
    return {first: vmSteps(file, first), older: vmSteps(file, older), tie: vmSteps(file, tie), zero: vmSteps(file, zero), offset: vmSteps(file, offset)};
  };
  const small = measure(2000), large = measure(8000);
  console.log('v78 reader VM steps at 2,000 / 8,000:', JSON.stringify({small, large}));
  for (const key of ['first', 'older', 'tie', 'zero']) assert.ok(large[key] < small[key] * 1.5, key + ' does not grow with the catalog: ' + small[key] + ' / ' + large[key]);
  assert.ok(large.zero < large.offset && large.older < large.offset, 'keyset beats walking an offset');
}

console.log('film-discovery-order-reader: ok');
