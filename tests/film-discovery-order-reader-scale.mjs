// AIR-942 (nightly): work of the statements readDiscoveryOrder actually emits, on the real v78 schema, at two catalog sizes.
// Positions scale with the cohort (the middle of the tie group, the zero class and the distinct-instant run), so a scan that grows with
// the group shows up. VM steps only; no wall-clock gate.
import assert from 'node:assert/strict';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {readDiscoveryOrder} from '../src/film-discovery-order.js';
import {cursorOf, reference, seed, seedRows, vmSteps} from './film-discovery-order-reader-lib.mjs';

const TIE = 5_000_000_000_000;
async function measure(size) {
  const rows = seedRows(size);
  const file = migrated(78);
  seed(file, rows);
  const expected = reference(rows);
  const tie = expected.filter(r => r.discoveredMs === TIE), zero = expected.filter(r => r.discoveredMs === 0), distinct = expected.filter(r => r.discoveredMs > TIE);
  const scenarios = {
    first: null,
    deepOlder: cursorOf(distinct[Math.floor(distinct.length / 2)]),
    deepTie: cursorOf(tie[Math.floor(tie.length / 2)]),
    tieThenOlder: cursorOf(tie[tie.length - 31]),
    deepZero: cursorOf(zero[Math.floor(zero.length / 2)]),
    terminalZero: cursorOf(zero[zero.length - 31])
  };
  const out = {};
  for (const [name, after] of Object.entries(scenarios)) {
    const seen = [];
    const env = {DB: d1Standin(file, {onQuery: text => { if (/ORDER BY/.test(text) && /FROM film/.test(text) && !/pragma_table_info/.test(text)) seen.push(text); }})};
    await readDiscoveryOrder(env, {after, limit: 100});
    assert.ok(seen.length >= 1 && seen.length <= 2, name + ' is at most two statements: ' + seen.length);
    out[name] = seen.reduce((sum, text) => sum + vmSteps(file, text), 0);
  }
  return out;
}
const small = await measure(2000), large = await measure(8000);
console.log('reader VM steps at 2,000 / 8,000:', JSON.stringify({small, large}));
for (const name of Object.keys(small)) assert.ok(large[name] < small[name] * 1.5, name + ' does not grow with the catalog: ' + small[name] + ' / ' + large[name]);
console.log('film-discovery-order-reader-scale: ok');
