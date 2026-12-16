// AIR-896 (nightly): VM steps of the REAL generated P5 admission-walk continuation statements on the real v78 schema at two catalog sizes. Every walk statement of a full traversal is measured, including the pages
// inside the equal-instant group and the zero class, so a continuation that grows with its class shows up as a larger maximum at the larger catalog. VM steps only; no wall-clock gate.
import assert from 'node:assert/strict';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {reference, seed, seedRows, vmSteps} from './film-discovery-order-reader-lib.mjs';
import * as S from '../src/film-prediction-selection.js';
import {DISCOVERY_ORDER_EXPR} from '../src/film-discovery-order.js';

const context = {now: Date.parse('2026-12-16T00:00:00Z'), profileHash: 'a'.repeat(64), profileVersion: 1, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1};
const providers = {admission: {sql: `SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, 1 AS eligible, 1 AS model_input_ready, NULL AS input_available_ms FROM film`}};
const verdictOf = async facts => new Map(facts.map(f => [f.filmId, {verdict: 'compatible', migration: false}]));
// every continuation statement of the no-start walk, whatever its shape (two seeks or the former disjunction)
const walk = text => /recovery_denied=0 AND tier=3 AND k5=0 AND k6=\d+ AND \(?discovered_ms/.test(text);

async function measure(size) {
  const rows = seedRows(size), file = migrated(78);
  seed(file, rows);
  const texts = [];
  const planner = S.createSelectionPlanner(d1Standin(file, {onQuery: text => { texts.push(text); }}), {providers, verdictOf, pageSize: 100, pageCeiling: 100});
  const out = await planner.select({size, context});
  assert.deepEqual(out.ids, reference(rows).map(r => r.filmId));
  const steps = texts.filter(walk).map(text => vmSteps(file, text));
  assert.ok(steps.length > 0, 'continuation statements were emitted');
  return {statements: steps.length, max: Math.max(...steps), median: steps.sort((a, b) => a - b)[steps.length >> 1]};
}
const small = await measure(2000), large = await measure(8000);
console.log('admission-walk continuation VM steps at 2,000 / 8,000:', JSON.stringify({small, large}));
assert.ok(large.max < small.max * 1.5, 'the worst continuation page does not grow with the catalog: ' + small.max + ' / ' + large.max);
assert.ok(large.median < small.median * 1.5, 'nor the typical one: ' + small.median + ' / ' + large.median);
console.log('film-prediction-bounded-admission-order-scale: ok');
