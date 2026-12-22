import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-896: bounded adoption of the delivered discovery order (migration 0078, AIR-942 / ADR 0257) by the P5 admission-order walk. The REAL generated partition statements on the REAL v78 schema, with
// `admission.discovered_ms` supplied by the owner's own expression. The owner reader is not re-tested (film-discovery-order-reader.mjs). eligible, model_input_ready and the availability are LABELLED constants:
// they are other owners' facts (X2 and the readiness owners), not delivered here, and nothing in this file claims them.
import assert from 'node:assert/strict';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {planOf, reference, seed, seedRows} from './film-discovery-order-reader-lib.mjs';
import * as S from '../src/film-prediction-selection.js';
import {DISCOVERY_ORDER_EXPR} from '../src/film-discovery-order.js';

const context = {now: Date.parse('2026-12-16T00:00:00Z'), profileHash: 'a'.repeat(64), profileVersion: 1, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1};
const providers = {admission: {sql: `SELECT id AS film_id, ${DISCOVERY_ORDER_EXPR} AS discovered_ms, 1 AS eligible, 1 AS model_input_ready, NULL AS input_available_ms FROM film`}};
const verdictOf = async facts => new Map(facts.map(f => [f.filmId, {verdict: 'compatible', migration: false}]));
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)/i;
const isWalk = text => /recovery_denied=0 AND tier=3 AND k5=0 AND k6=\d+ AND discovered_ms/.test(text) || /recovery_denied=0 AND tier=3 AND k5=0 AND k6=\d+ ORDER BY discovered_ms DESC/.test(text);

// 1. Page boundaries through the distinct run, the equal-instant group and the zero class: the walk equals the independent order at several page sizes, with no gap and no duplicate.
{
  const rows = seedRows(700), file = migrated(78);
  seed(file, rows);
  const expected = reference(rows).map(r => r.filmId);
  for (const pageSize of [1, 7, 33, 100]) {
    const texts = [];
    const planner = S.createSelectionPlanner(d1Standin(file, {onQuery: text => { texts.push(text); }}), {providers, verdictOf, pageSize, pageCeiling: pageSize});
    const out = await planner.select({size: rows.length, context});
    assert.equal(out.outcome, 'filled', 'page size ' + pageSize);
    assert.deepEqual(out.ids, expected, 'page size ' + pageSize + ': discoveredAt DESC then BINARY film.id');
    assert.equal(new Set(out.ids).size, out.ids.length);
    assert.ok(texts.every(text => !WRITE.test(text)), 'reads only');
    const walk = texts.filter(isWalk);
    const same = walk.filter(text => /discovered_ms=\d+ AND film_id>'/.test(text)), older = walk.filter(text => /discovered_ms<\d+ ORDER BY/.test(text));
    assert.ok(same.length > 0 && older.length > 0, 'both seeks were emitted at page size ' + pageSize);
    assert.ok(walk.length <= 2 * (Math.ceil(rows.length / pageSize) + 8), 'at most two statements per page: ' + walk.length);
    assert.equal(walk.some(text => /discovered_ms<\d+ OR \(discovered_ms=/.test(text)), false, 'the disjunction is no longer emitted by the walk');
    // Every continuation seeks the delivered index and sorts only the returned page.
    if (pageSize === 33) {
      for (const text of [same[0], same[same.length - 1], older[0], older[older.length - 1]]) {
        const plan = planOf(file, text);
        assert.match(plan, /SEARCH film USING INDEX film_discovery_order \(<expr>(=\? AND id>\?|<\?)\)/, plan);
      }
    }
  }
  // A cursor inside the zero class has no older half: nothing sorts below zero.
  const texts = [];
  const planner = S.createSelectionPlanner(d1Standin(file, {onQuery: text => { texts.push(text); }}), {providers, verdictOf, pageSize: 50, pageCeiling: 50});
  await planner.select({size: rows.length, context});
  const zeroSame = texts.filter(text => isWalk(text) && /discovered_ms=0 AND film_id>/.test(text)).length;
  assert.ok(zeroSame > 0);
  assert.equal(texts.some(text => isWalk(text) && /discovered_ms<0 /.test(text)), false, 'no statement below the zero class');
}

// 2. A failed read is typed, never a truncated page or an exhausted traversal: the older half failing after a valid same-key tail, and an absent schema.
{
  const rows = seedRows(400), file = migrated(78);
  seed(file, rows);
  const fail = which => d1Standin(file, {onQuery: text => { if (which.test(text)) throw new Error('D1_ERROR: network lost'); }});
  for (const [name, pattern] of Object.entries({same: /discovered_ms=\d+ AND film_id>'/, older: /discovered_ms<\d+ ORDER BY/})) {
    const out = await S.createSelectionPlanner(fail(pattern), {providers, verdictOf, pageSize: 25, pageCeiling: 25}).select({size: rows.length, context});
    assert.equal(out.outcome, 'unknown', name);
    assert.ok(out.ids.length < rows.length, name + ': the ids so far are a prefix, the ending is not exhausted');
    assert.ok(out.reasons.some(reason => /network lost/.test(reason)), name);
  }
  const noSchema = await S.createSelectionPlanner(d1Standin(migrated(77)), {providers, verdictOf}).select({size: 10, context});
  assert.equal(noSchema.outcome, 'unknown');
  assert.deepEqual(noSchema.ids, []);
}

console.log('film-prediction-bounded-admission-order: ok');
