// AIR-903. Offline planner. It does not open a database.
// Usage: node scripts/personal-stage-a-cutover.mjs plan <base-plan.json> <next-plan.json> --pins <pins.json> --package <package.json> --freeze <freeze.json>
// pins.json is {ratingsGeneration, listing:{generation, capturedThrough, pointerVersion, legacyFacts}}.
// There is no synthetic switch: a boolean or a copied digest constant is not proof, and this script never supplies one.
// Catch-up and the flip are the owner-gated operator in scripts/personal-stage-a-production.mjs, not this planner.
import fs from 'node:fs';
import {planStageACutover} from '../src/personal-baseline-stage-a-cutover.js';

const args=process.argv.slice(2);
const flag=name=>{const i=args.indexOf(name);return i>=0?args[i+1]:null;};
// Recovered base (AIR-903): the baseline is the RETAINED capture of the imported rows, read from a separate private file and pinned by an externally recorded SHA-256. There is no base plan and
// no package: none is fabricated. The emitted artifact never carries the retained bytes; the operator is given the same file and pin again.
//   node scripts/personal-stage-a-cutover.mjs plan-recovered <next-plan.json> --retained <capture file> --capture-sha256 <hex> --pins <pins.json> --freeze <freeze.json>
if(args[0]==='plan-recovered'){
 if(!args[1]||!flag('--retained')||!flag('--capture-sha256')||!flag('--pins')||!flag('--freeze')||args.includes('--package')||args.includes('--apply')||args.includes('--synthetic')){
  console.error('usage: node scripts/personal-stage-a-cutover.mjs plan-recovered <next-plan.json> --retained <capture file> --capture-sha256 <hex> --pins <pins.json> --freeze <freeze.json>');
  process.exit(2);
 }
 const stat=fs.lstatSync(flag('--retained'));
 if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||stat.size>64*1024*1024){console.error('retained_unreadable');process.exit(2);}
 const bytes=new Uint8Array(fs.readFileSync(flag('--retained')));
 const artifact=await planStageACutover(null,JSON.parse(fs.readFileSync(args[1],'utf8')),{approved:JSON.parse(fs.readFileSync(flag('--pins'),'utf8')),nextFreeze:JSON.parse(fs.readFileSync(flag('--freeze'),'utf8')),recovered:{bytes,captureSha256:flag('--capture-sha256')}});
 delete artifact.recovered;
 process.stdout.write(JSON.stringify(artifact)+'\n');
 process.exit(0);
}
if(args[0]!=='plan'||!args[1]||!args[2]||!flag('--pins')||!flag('--package')||!flag('--freeze')||args.includes('--apply')||args.includes('--synthetic')){
 console.error('usage: node scripts/personal-stage-a-cutover.mjs plan <base-plan.json> <next-plan.json> --pins <pins.json> --package <package.json> --freeze <freeze.json>');
 process.exit(2);
}
const pins=JSON.parse(fs.readFileSync(flag('--pins'),'utf8'));
const artifact=await planStageACutover(JSON.parse(fs.readFileSync(args[1],'utf8')),JSON.parse(fs.readFileSync(args[2],'utf8')),{approved:pins,baselinePackage:JSON.parse(fs.readFileSync(flag('--package'),'utf8')),nextFreeze:JSON.parse(fs.readFileSync(flag('--freeze'),'utf8'))});
process.stdout.write(JSON.stringify(artifact)+'\n');
