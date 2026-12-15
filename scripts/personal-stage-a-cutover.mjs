// AIR-903. Offline planner only. Reads two verified baseline plan files and prints the Stage A cutover
// plan. It does not open a database and it does not apply a catch-up or a flip.
// Usage: node scripts/personal-stage-a-cutover.mjs base-plan.json next-plan.json [--synthetic]
// Without --synthetic the baseline pin must be the imported 2026-12-15 package (the constant in
// src/personal-baseline-stage-a-cutover.js). A production apply is not a command of this script.
import fs from 'node:fs';
import {planStageACutover,IMPORTED_BASELINE_20261215} from '../src/personal-baseline-stage-a-cutover.js';

const [basePath,nextPath,flag]=process.argv.slice(2);
if(!basePath||!nextPath||process.argv.includes('--apply')){
 console.error('usage: node scripts/personal-stage-a-cutover.mjs <base-plan.json> <next-plan.json> [--synthetic]');
 process.exit(2);
}
const base=JSON.parse(fs.readFileSync(basePath,'utf8'));
const next=JSON.parse(fs.readFileSync(nextPath,'utf8'));
const importedBaseline=flag==='--synthetic'?{synthetic:true}:IMPORTED_BASELINE_20261215;
const {plan,delta}=await planStageACutover(base,next,{importedBaseline});
process.stdout.write(JSON.stringify({plan,safeForCatchUp:delta.safeForCatchUp,blockers:delta.blockers,rows:delta.rows},null,2)+'\n');
