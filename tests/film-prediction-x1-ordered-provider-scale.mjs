// AIR-896 X1 acceptance, cost of the two ways a consumer can continue the delivered discovery order, on the REAL v78 schema, at two catalog sizes (VM steps, no wall clock).
// (a) the owner reader's two seeks (same-key tail by id, then strictly older keys): flat, the contract AIR-942 delivered;
// (b) the P5 provider-shaped continuation `discovered_ms < ? OR (discovered_ms = ? AND film_id > ?)` over the same expression: it grows with the equal-key and zero classes.
// (b) is pinned as a consumer finding for the Predictions adoption (P5 composition), not as a defect of the owner contract. If P5 adopts the two-seek, replace its assertions.
import assert from 'node:assert/strict';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {cursorOf, planOf, reference, seed, seedRows, vmSteps} from './film-discovery-order-reader-lib.mjs';
import {DISCOVERY_ORDER_EXPR as E} from '../src/film-discovery-order.js';

const TIE = 5_000_000_000_000;
const q = value => "'" + String(value).replace(/'/g, "''") + "'";
function measure(size) {
  const rows = seedRows(size), file = migrated(78);
  seed(file, rows);
  const expected = reference(rows);
  const tie = expected.filter(r => r.discoveredMs === TIE), zero = expected.filter(r => r.discoveredMs === 0), distinct = expected.filter(r => r.discoveredMs > TIE);
  const at = {deepUnique: distinct[distinct.length >> 1], tieMid: tie[tie.length >> 1], tieEnd: tie[tie.length - 31], zeroMid: zero[zero.length >> 1], zeroEnd: zero[zero.length - 31]};
  const out = {};
  let plan = '';
  for (const [name, row] of Object.entries(at)) {
    const c = cursorOf(row);
    const provider = `WITH admission AS (SELECT id AS film_id, ${E} AS discovered_ms FROM film) SELECT film_id, discovered_ms FROM admission WHERE discovered_ms < ${c.discoveredMs} OR (discovered_ms = ${c.discoveredMs} AND film_id > ${q(c.filmId)}) ORDER BY discovered_ms DESC, film_id LIMIT 100`;
    const same = `SELECT id FROM film WHERE ${E} = ${c.discoveredMs} AND id > ${q(c.filmId)} ORDER BY id LIMIT 100`;
    const older = `SELECT id FROM film WHERE ${E} < ${c.discoveredMs} ORDER BY ${E} DESC, id LIMIT 100`;
    out[name] = {providerShaped: vmSteps(file, provider), twoSeek: vmSteps(file, same) + vmSteps(file, older)};
    if (name === 'zeroMid') plan = planOf(file, provider);
  }
  return {steps: out, plan};
}
const small = measure(2000), large = measure(8000);
console.log('ordered provider VM steps at 2,000 / 8,000:', JSON.stringify({small: small.steps, large: large.steps}));
for (const name of Object.keys(small.steps)) {
  assert.ok(large.steps[name].twoSeek < small.steps[name].twoSeek * 1.5 + 50, name + ': the owner two-seek does not grow with the catalog');
}
for (const name of ['tieMid', 'tieEnd', 'zeroMid', 'zeroEnd']) {
  assert.ok(large.steps[name].providerShaped > small.steps[name].providerShaped * 2, name + ': the provider-shaped disjunction grows with the class: ' + small.steps[name].providerShaped + ' / ' + large.steps[name].providerShaped);
  assert.ok(large.steps[name].providerShaped > large.steps[name].twoSeek * 5, name + ': and costs several times the two-seek at 8,000');
}
assert.ok(large.steps.deepUnique.providerShaped < small.steps.deepUnique.providerShaped * 1.5, 'a page of distinct instants stays flat in either shape');
assert.match(large.plan, /SEARCH film USING INDEX film_discovery_order \(<expr><\?\)/, 'the disjunction names the delivered index and seeks only its range half: ' + large.plan);
console.log('film-prediction-x1-ordered-provider-scale: ok');
