// AIR-912. Offline planner. It does not open a database.
// Usage: node scripts/personal-control-cutover.mjs plan <base-plan.json> <next-plan.json> --pins <pins.json> --package <package.json> --freeze <freeze.json>
// pins.json is {ratingsGeneration, stages:{A:{n,state,generation,flip},B:{n,state,generation,flip}}}.
// There is no synthetic switch: a boolean or a copied digest constant is not proof, and this script never supplies one.
// Catch-up and the flip are the owner-gated operator in scripts/personal-control-production.mjs, not this planner.
import fs from 'node:fs';
import {planControlCutover} from '../src/personal-control-cutover.js';

const args=process.argv.slice(2);
const flag=name=>{const i=args.indexOf(name);return i>=0?args[i+1]:null;};
if(args[0]!=='plan'||!args[1]||!args[2]||!flag('--pins')||!flag('--package')||!flag('--freeze')||args.includes('--apply')||args.includes('--synthetic')){
 console.error('usage: node scripts/personal-control-cutover.mjs plan <base-plan.json> <next-plan.json> --pins <pins.json> --package <package.json> --freeze <freeze.json>');
 process.exit(2);
}
const pins=JSON.parse(fs.readFileSync(flag('--pins'),'utf8'));
const artifact=await planControlCutover(JSON.parse(fs.readFileSync(args[1],'utf8')),JSON.parse(fs.readFileSync(args[2],'utf8')),{approved:pins,baselinePackage:JSON.parse(fs.readFileSync(flag('--package'),'utf8')),nextFreeze:JSON.parse(fs.readFileSync(flag('--freeze'),'utf8'))});
process.stdout.write(JSON.stringify(artifact)+'\n');
