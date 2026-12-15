// AIR-903. Offline planner. It does not open a database.
// Usage: node scripts/personal-stage-a-cutover.mjs plan <base-plan.json> <next-plan.json> --pins <pins.json>
// pins.json is {ratingsGeneration, listing:{generation, capturedThrough, pointerVersion, legacyFacts}}.
// There is no synthetic switch: a boolean or a copied digest constant is not proof, and this script never supplies one.
// Catch-up and the flip are the owner-gated operator in scripts/personal-stage-a-production.mjs, not this planner.
import fs from 'node:fs';
import {planStageACutover} from '../src/personal-baseline-stage-a-cutover.js';

const [command,basePath,nextPath,pinsFlag,pinsPath]=process.argv.slice(2);
if(command!=='plan'||!basePath||!nextPath||pinsFlag!=='--pins'||!pinsPath||process.argv.includes('--apply')||process.argv.includes('--synthetic')){
 console.error('usage: node scripts/personal-stage-a-cutover.mjs plan <base-plan.json> <next-plan.json> --pins <pins.json>');
 process.exit(2);
}
const pins=JSON.parse(fs.readFileSync(pinsPath,'utf8'));
const {plan,delta}=await planStageACutover(JSON.parse(fs.readFileSync(basePath,'utf8')),JSON.parse(fs.readFileSync(nextPath,'utf8')),{approved:pins});
process.stdout.write(JSON.stringify({plan,safeForCatchUp:delta.safeForCatchUp,blockers:delta.blockers,rows:delta.rows},null,2)+'\n');
