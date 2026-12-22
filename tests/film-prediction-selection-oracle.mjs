import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-885 (ADR 0245 node P5): every P0 reference-oracle selection case (AIR-810) except the 3,000-Film predicate sweep, and the required query plans, on the REAL planner over the
// real migration chain (tests/film-prediction-selection-lib.mjs). The sweep runs in tests/film-prediction-selection-predicate.mjs; the focused proofs in tests/film-prediction-selection.mjs.
import assert from 'node:assert/strict';
import * as P0 from './prediction-p0/index.mjs';
import {adapter,SELECTION_ONLY,SELECTION_IDS,PREDICATE_CASE} from './film-prediction-selection-lib.mjs';

assert.ok(SELECTION_IDS.includes(PREDICATE_CASE),'the predicate sweep is a selection case of the harness, run by its own file');
const report=await P0.runCases(adapter,{only:c=>SELECTION_ONLY(c)&&c.id!==PREDICATE_CASE});
assert.deepEqual(report.results.map(r=>r.id).concat(PREDICATE_CASE).sort(),[...SELECTION_IDS].sort(),'this file and the predicate file together run every selection case exactly once');
const failures=report.results.filter(r=>r.status!=='pass');
assert.deepEqual(failures.map(r=>r.id+': '+(r.problems||r.missing||[]).join(' | ')),[],'every selection case of the P0 harness passes on the real planner');
const queryPlanCase=await P0.runCases(adapter,{only:c=>c.id==='meta:query_plans'});
assert.equal(queryPlanCase.summary.pass,1,JSON.stringify(queryPlanCase.results));
console.log('P0 selection cases on the real planner:',report.summary.pass,'pass, plus the query plans');
