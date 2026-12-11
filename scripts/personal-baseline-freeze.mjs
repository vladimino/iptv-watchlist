// AIR-902 (ADR 0246 G2, Stage A): the OFFLINE freeze tool. It performs NO live read.
//   node scripts/personal-baseline-freeze.mjs --print-reads          prints the exact read-only statements an owner-approved freeze runs
//   node scripts/personal-baseline-freeze.mjs <raw.json> --id <manifest id> --at <ISO instant>   assembles the manifest-pinned bundle
// <raw.json> is the saved output of `collectFreezeRaw` ({pins:{before,after}, documents, claims, watchlist}); the assembler refuses an unstable pin set,
// a missing required document and any rows that do not equal the inventory. The bundle goes to stdout.
// Producing <raw.json> from production is a separate owner-gated operation (see docs/runbooks/personal-baseline-import.md).
import fs from 'node:fs';
import {FREEZE_READS,assembleFreezeBundle,isReadOnlyStatement} from '../src/personal-baseline-freeze.js';

const args=process.argv.slice(2);
const usage=()=>{console.error(JSON.stringify({error:'usage',message:'node scripts/personal-baseline-freeze.mjs --print-reads | <raw.json> --id <manifest id> --at <ISO instant>'}));process.exit(2);};
if(args.length===1&&args[0]==='--print-reads'){
 const reads=Object.fromEntries(Object.entries(FREEZE_READS).map(([name,build])=>{const [sql,params]=build();if(!isReadOnlyStatement(sql))throw new Error('non read-only freeze statement '+name);return [name,{sql,firstPageParams:params}];}));
 process.stdout.write(JSON.stringify({tool:'personal-baseline-freeze',readOnly:true,liveExecution:false,reads},null,1)+'\n');
 process.exit(0);
}
const file=args[0];
const option=name=>{const i=args.indexOf(name);return i<0?null:args[i+1]??usage();};
const id=option('--id'),at=option('--at');
if(!file||file.startsWith('--')||!id||!at||args.length!==5)usage();
try{
 const raw=JSON.parse(fs.readFileSync(file,'utf8'));
 process.stdout.write(JSON.stringify(await assembleFreezeBundle(raw,{manifestId:id,frozenAt:at}),null,1)+'\n');
}catch(error){
 const body=error&&typeof error.code==='string'?{error:error.code,message:error.message}:{error:'invalid_raw',message:String(error?.message??error)};
 console.error(JSON.stringify(body));
 process.exit(1);
}
