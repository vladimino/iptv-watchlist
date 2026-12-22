import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-896 X1 acceptance of the ORDERED admission provider (consumer side). The owner contract is AIR-942 / ADR 0257 (migration 0078); this file does not re-test it.
// It proves, on the REAL migrated v78 schema and the REAL P5 planner, that the delivered order expression is a usable `admission.discovered_ms`:
// the planner returns the accepted order (zero class, BINARY ids, mixed case, a tuple that lacks only its generation is unknown), reads only, calls nothing outside D1,
// and a missing schema ends the traversal `unknown` (never an empty or exhausted admission). eligible and model_input_ready are LABELLED constants: they are other gates, not delivered here.
// The cost of the consumer shapes is the nightly sibling film-prediction-x1-ordered-provider-scale.mjs.
import assert from 'node:assert/strict';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {reference, seed, seedRows} from './film-discovery-order-reader-lib.mjs';
import * as S from '../src/film-prediction-selection.js';
import {DISCOVERY_ORDER_EXPR, DISCOVERY_ORDER_STATE} from '../src/film-discovery-order.js';

const context = {now: Date.parse('2026-12-16T00:00:00Z'), profileHash: 'a'.repeat(64), profileVersion: 1, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1};
const providers = {admission: {sql: `SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, 1 AS eligible, 1 AS model_input_ready, NULL AS input_available_ms FROM film`}};
const verdictOf = async facts => new Map(facts.map(f => [f.filmId, {verdict: 'compatible', migration: false}]));
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)/i;

// 1. The planner over the delivered expression returns exactly the independent oracle order, and only reads.
{
  const rows = seedRows(600), file = migrated(78);
  seed(file, rows);
  const expected = reference(rows);
  const texts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('no external call'); };
  try {
    const planner = S.createSelectionPlanner(d1Standin(file, {onQuery: text => { texts.push(text); }}), {providers, verdictOf});
    const out = await planner.select({size: rows.length, context});
    assert.equal(out.outcome, 'filled');
    assert.deepEqual(out.ids, expected.map(r => r.filmId), 'planner order equals discoveredAt DESC then BINARY film.id');
  } finally { globalThis.fetch = realFetch; }
  assert.ok(texts.length > 0 && texts.every(text => !WRITE.test(text)), 'reads only');
  assert.equal(new Set(expected.map(r => r.state)).size, 2, 'proven and unknown rows are both present');
  const zero = expected.filter(r => r.discoveredMs === 0).map(r => r.filmId);
  assert.deepEqual(zero, [...zero].sort(), 'the zero class is ordered by BINARY id');
  assert.ok(expected.some(r => r.filmId.startsWith('film:Z')) && expected.some(r => r.filmId.startsWith('film:a')), 'mixed-case ids');
  // The order value of a Film whose proven tuple lacks only its generation is the zero class, exactly as the owner reader says.
  const state = rows.length && (await d1Standin(file).prepare(`SELECT COUNT(*) AS n FROM film WHERE ${DISCOVERY_ORDER_STATE}='unknown' AND discovered_at_ms>0`).all()).results[0].n;
  assert.ok(state > 10, 'a positive raw time without a proven tuple is unknown and sorts as 0: ' + state);
}

// 2. Absent or incomplete schema is a typed failure of the traversal, never an empty or exhausted admission.
for (const version of [77]) {
  const planner = S.createSelectionPlanner(d1Standin(migrated(version)), {providers, verdictOf});
  const out = await planner.select({size: 10, context});
  assert.equal(out.outcome, 'unknown', 'v' + version);
  assert.deepEqual(out.ids, []);
  assert.ok(out.reasons.some(reason => /discovered_at_ms/.test(reason)), 'the cause names the missing column');
}

console.log('film-prediction-x1-ordered-provider: ok');
