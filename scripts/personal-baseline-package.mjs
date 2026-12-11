// AIR-902 (ADR 0246 G2, Stage A): the OFFLINE package builder. Reads one frozen local bundle (the output of the freeze assembler),
// plans it (AIR-838), and prints the create-only import package JSON. Reads one file, writes only to stdout, performs no network or
// database access and never executes an import: running a package is a separate owner-approved L3 operation.
//   node scripts/personal-baseline-package.mjs <bundle.json> --at <ISO instant> [--chunk-statements N] > package.json
import fs from 'node:fs';
import {planPersonalBaseline} from '../src/personal-baseline.js';
import {manifestDigest} from '../src/personal-baseline-freeze.js';
import {buildImportPackage,DEFAULT_CHUNK_STATEMENTS} from '../src/personal-baseline-import.js';

const usage=()=>{console.error(JSON.stringify({error:'usage',message:'node scripts/personal-baseline-package.mjs <bundle.json> --at <ISO instant> [--chunk-statements N]'}));process.exit(2);};
const args=process.argv.slice(2);
const file=args[0];
if(!file||file.startsWith('--'))usage();
const option=name=>{const i=args.indexOf(name);return i<0?null:args[i+1]??usage();};
const at=option('--at');
const size=option('--chunk-statements');
const known=new Set([file,'--at',at,'--chunk-statements',size]);
if(!at||args.some(a=>!known.has(a)))usage();
try{
 const bundle=JSON.parse(fs.readFileSync(file,'utf8'));
 const plan=await planPersonalBaseline(bundle);
 const pkg=await buildImportPackage(plan,{at,chunkStatements:size===null?DEFAULT_CHUNK_STATEMENTS:Number(size),manifestDigest:await manifestDigest(bundle)});
 process.stdout.write(JSON.stringify(pkg,null,1)+'\n');
}catch(error){
 const body=error&&typeof error.code==='string'?{error:error.code,message:error.message}:{error:'invalid_bundle',message:String(error?.message??error)};
 console.error(JSON.stringify(body));
 process.exit(1);
}
