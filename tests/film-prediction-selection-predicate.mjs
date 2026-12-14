// AIR-885 (ADR 0245 node P5): the P0 oracle's no-false-negative sweep (3,000 production-shaped Films, each classified in its own real database) on the REAL planner
// (tests/film-prediction-selection-lib.mjs). The other selection cases run in tests/film-prediction-selection-oracle.mjs.
import assert from 'node:assert/strict';
import * as P0 from './prediction-p0/index.mjs';
import {adapter,SELECTION_ONLY,PREDICATE_CASE} from './film-prediction-selection-lib.mjs';

const report=await P0.runCases(adapter,{only:c=>SELECTION_ONLY(c)&&c.id===PREDICATE_CASE});
assert.equal(report.results.length,1,'the predicate sweep is one case of the harness');
assert.deepEqual(report.results.filter(r=>r.status!=='pass').map(r=>r.id+': '+(r.problems||r.missing||[]).join(' | ')),[],'the readiness predicate has no false negative on the real planner');
console.log('P0 predicate sweep on the real planner: pass');
