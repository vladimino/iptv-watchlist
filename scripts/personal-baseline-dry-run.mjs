// AIR-838 (ADR 0246 node I3): the offline baseline dry run over ONE frozen local bundle file.
// Read-only by construction: reads the given JSON file, prints the plan JSON to stdout, writes nothing anywhere,
// performs no network or database access and never executes a live import. Refusals print a typed JSON error to
// stderr and exit 1; usage errors exit 2. The bundle and manifest contract is src/personal-baseline.js; the
// production export that produces a bundle and every G2/G3 operation stay owner-gated separate work.
import fs from 'node:fs';
import {planPersonalBaseline} from '../src/personal-baseline.js';

const [file,...extra]=process.argv.slice(2);
if(!file||extra.length){console.error(JSON.stringify({error:'usage',message:'node scripts/personal-baseline-dry-run.mjs <bundle.json>'}));process.exit(2);}
try{
 const bundle=JSON.parse(fs.readFileSync(file,'utf8'));
 const plan=await planPersonalBaseline(bundle);
 process.stdout.write(JSON.stringify(plan,null,2)+'\n');
}catch(error){
 const body=error&&typeof error.code==='string'?{error:error.code,message:error.message}:{error:'invalid_bundle',message:String(error?.message??error)};
 console.error(JSON.stringify(body));
 process.exit(1);
}
