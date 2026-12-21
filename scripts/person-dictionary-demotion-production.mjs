#!/usr/bin/env node
// Owner-only production operator of Canonical Person O5 dictionary demotion (ADR 0236).
// THIN: it adds no demotion SQL. It runs `demotionPreflight`, `dryRunDemotion`, `applyDemotion` and
// `retireCompatibilityProjection` of src/person-dictionary-demotion.js over the existing strict D1 REST adapter
// pattern of scripts/person-enrichment-activation-production.mjs: pinned account and database `iptv`, the owner's
// `D1_BACKFILL_*` credentials from the environment (never printed), zero retries, one atomic D1 batch per Person of
// the module, strict reads, a Time Travel bookmark before and after a write, no blind re-run.
// DORMANT: merging it authorizes nothing. `--demote` is the one production write, and only a SEPARATE owner GO may
// approve it. `--retire-projection` never writes: live `person` rows remain the identity row for enrichment
// bootstrap. `people.json` is not deleted. No flag, Scheduled Task, AI, TMDB or R2 call.
//
//   --status    (default) strictly read-only. Operator digest, preflight verdict, counts. No write.
//   --dry-run   --target iptv [--limit N] [--after person:…]
//               Read-only allowlist page and digest. No write.
//   --demote    --target iptv --by <operator id> --go <HTTPS link of the recorded owner GO> --confirm demote
//               --operator-sha256 <64 hex> --allowlist-digest <64 hex> --allowlist-file <json>
//               [--after person:…] [--max-persons N]
//               `--operator-sha256` is the digest `--status` printed. The allowlist digest must equal the GO pin
//               and the file. A repeated call is allowed ONLY after a confirmed `stopped` page, with the same
//               allowlist and GO: pass `--after` the printed cursor. `refused`, `uncertain` and a lost response
//               end the run: never retry blindly.
//   --retire-projection  --target iptv --by <operator id> --go <HTTPS> --confirm retire-projection
//               --operator-sha256 <64 hex>
//               Always refuses the drop (`projection_consumers_unreplaced`). Writes nothing.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {allowlistDigest,applyDemotion,demotionPreflight,dryRunDemotion,PAGE_DEFAULT,PAGE_MAX,retireCompatibilityProjection} from '../src/person-dictionary-demotion.js';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
export const PINNED_FILES=Object.freeze(['scripts/person-dictionary-demotion-production.mjs','src/person-dictionary-demotion.js']);
export const COMMANDS=['status','dry-run','demote','retire-projection'];
const OPTIONS={'--target':'target','--by':'by','--go':'go','--confirm':'confirm','--operator-sha256':'operatorSha256','--allowlist-digest':'allowlistDigest','--allowlist-file':'allowlistFile','--after':'after','--limit':'limit','--max-persons':'maxPersons'};
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));

function loadAllowlist(filePath){
 if(typeof filePath!=='string'||!filePath)throw new OperatorStop('allowlist_required',2);
 const resolved=path.isAbsolute(filePath)?filePath:path.resolve(filePath);
 let parsed;
 try{parsed=JSON.parse(fs.readFileSync(resolved,'utf8'));}catch{throw new OperatorStop('allowlist_unreadable',2);}
 if(!Array.isArray(parsed))throw new OperatorStop('allowlist_unreadable',2);
 return parsed;
}

export function decide({preflight}){
 const facts=preflight.facts||{};
 if(!preflight.ok)return {decision:'blocked',problems:preflight.problems};
 if(facts.counts&&facts.counts.eligible===0)return {decision:'already_demoted',problems:[]};
 return {decision:'ready',problems:[]};
}

export async function execute(command,{binding,now,ctx={},params={}}){
 const clock=typeof now==='function'?now():now;
 const at=new Date(clock).toISOString();
 if(command==='status'){
  const preflight=await demotionPreflight(binding,{now:at});
  const verdict=decide({preflight});
  return {operation:'status',writes:false,writeState:'none',at,operatorSha256:operatorSha256(),files:fileDigests(),decision:verdict.decision,problems:verdict.problems,facts:preflight.facts};
 }
 if(command==='dry-run'){
  const limit=params.limit==null?undefined:Number(params.limit);
  const result=await dryRunDemotion(binding,{limit,after:params.after||null});
  const verdict=decide({preflight:result.preflight});
  return {operation:'dry-run',writes:false,writeState:'none',at,operatorSha256:operatorSha256(),files:fileDigests(),decision:verdict.decision,problems:verdict.problems,...result};
 }
 if(command==='retire-projection'){
  if(params.operatorSha256!==operatorSha256())throw new OperatorStop('operator_digest_mismatch',3);
  if(ctx.track)ctx.track('none');
  const result=await retireCompatibilityProjection(binding,{by:params.by,at,goReference:params.go});
  return {operation:'retire-projection',at,operatorSha256:operatorSha256(),...result};
 }
 if(command!=='demote')throw new OperatorStop('usage',2);
 if(params.operatorSha256!==operatorSha256())throw new OperatorStop('operator_digest_mismatch',3);
 if(ctx.track)ctx.track('none');
 const allowlist=params.allowlist||loadAllowlist(params.allowlistFile);
 const digest=await allowlistDigest(allowlist);
 if(params.allowlistDigest!==digest)throw new OperatorStop('demote_go_mismatch',3);
 const maxPersons=params.maxPersons==null?PAGE_DEFAULT:Number(params.maxPersons);
 const result=await applyDemotion(binding,{allowlist,go:{reference:params.go,allowlistDigest:digest},by:params.by,at,after:params.after||null,maxPersons});
 return {operation:'demote',at,operatorSha256:operatorSha256(),...result};
}

export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>arg.startsWith('--')&&COMMANDS.includes(arg.slice(2)));
 if(commands.length>1)throw new OperatorStop('usage',2);
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(commands.includes(arg))continue;
  if(!OPTIONS[arg])throw new OperatorStop('usage',2);
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new OperatorStop('usage',2);
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 if(parsed.target===undefined){
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(command==='status'){
  if(Object.keys(parsed).some(key=>key!=='target'))throw new OperatorStop('usage',2);
  return {command,params:{}};
 }
 if(command==='dry-run'){
  const extra=Object.keys(parsed).filter(key=>key!=='target'&&key!=='limit'&&key!=='after');
  if(extra.length)throw new OperatorStop('usage',2);
  if(parsed.limit!==undefined){
   const n=Number(parsed.limit);
   if(!Number.isInteger(n)||n<1||n>PAGE_MAX)throw new OperatorStop('usage',2);
   parsed.limit=n;
  }
  return {command,params:{...(parsed.limit!=null?{limit:parsed.limit}:{}),...(parsed.after?{after:parsed.after}:{})}};
 }
 if(command==='retire-projection'){
  if(parsed.confirm!=='retire-projection')throw new OperatorStop('confirm',2);
  if(!/^[A-Za-z0-9._:@+-]{1,120}$/.test(parsed.by||''))throw new OperatorStop('usage',2);
  if(!/^https:\/\/[^\s]{8,300}$/.test(parsed.go||''))throw new OperatorStop('go_reference_required',2);
  if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
  if(parsed.allowlistDigest||parsed.allowlistFile||parsed.after||parsed.limit||parsed.maxPersons)throw new OperatorStop('usage',2);
  return {command,params:{by:parsed.by,go:parsed.go,operatorSha256:parsed.operatorSha256}};
 }
 if(parsed.confirm!=='demote')throw new OperatorStop('confirm',2);
 if(!/^[A-Za-z0-9._:@+-]{1,120}$/.test(parsed.by||''))throw new OperatorStop('usage',2);
 if(!/^https:\/\/[^\s]{8,300}$/.test(parsed.go||''))throw new OperatorStop('go_reference_required',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.allowlistDigest||''))throw new OperatorStop('allowlist_required',2);
 if(!parsed.allowlistFile)throw new OperatorStop('allowlist_required',2);
 if(parsed.limit!==undefined)throw new OperatorStop('usage',2);
 if(parsed.maxPersons!==undefined){
  const n=Number(parsed.maxPersons);
  if(!Number.isInteger(n)||n<1||n>PAGE_MAX)throw new OperatorStop('usage',2);
  parsed.maxPersons=n;
 }
 return {command,params:{by:parsed.by,go:parsed.go,operatorSha256:parsed.operatorSha256,allowlistDigest:parsed.allowlistDigest,allowlistFile:parsed.allowlistFile,...(parsed.after?{after:parsed.after}:{}),...(parsed.maxPersons!=null?{maxPersons:parsed.maxPersons}:{})}};
}

export const strictBinding=(binding,adapter)=>({...binding,prepare:sql=>({bind:(...params)=>{
 const inner=binding.prepare(sql).bind(...params);
 return {...inner,async all(){return {results:await adapter.allStrict(sql,params)};},async first(){return (await adapter.allStrict(sql,params))[0]??null;}};
}})});

export function judge(result){
 const outcome=result.outcome;
 if(outcome==='applied')return {exit:0,writeState:result.writes?'committed':'none',writes:!!result.writes};
 if(outcome==='stopped'&&result.writes)return {exit:3,writeState:'partial',writes:true,partial:true};
 if(outcome==='stopped')return {exit:3,writeState:'none',writes:false};
 if(outcome==='refused')return {exit:3,writeState:'none',writes:false};
 if(outcome==='uncertain')return {exit:3,writeState:'unknown',writes:null};
 return {exit:3,writeState:'none',writes:false};
}

export async function runPersonDictionaryDemotionProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,now=()=>Date.now(),deps=null}={}){
 const ctx={writeState:'none',bookmark:null};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding,adapterTarget=null,tracked=null;
  if(deps)({binding}=deps);
  else{
   adapterTarget=productionTarget(env);
   if(adapterTarget.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   const adapter=createD1Adapter({target:adapterTarget,databaseId:PRODUCTION_DATABASE_ID,fetchImpl,retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   tracked=trackProductionWrites(adapter,ctx);
   binding=strictBinding(createPublishedBinding(tracked),adapter);
   if(parsed.command==='demote')ctx.bookmark=await readBookmark(adapterTarget,fetchImpl);
  }
  const result=await execute(parsed.command,{binding,now,ctx:{track:state=>{if(!tracked)ctx.writeState=state;}},params:parsed.params});
  let after=null;
  if(parsed.command==='demote'&&adapterTarget)try{after=await readBookmark(adapterTarget,fetchImpl);}catch{after=null;}
  const bookmarks={...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})};
  if(parsed.command==='status'||parsed.command==='dry-run')return {exit:0,result:{...result,...bookmarks}};
  const verdict=judge(result);
  return {exit:verdict.exit,result:{...result,...bookmarks,writeState:verdict.writeState,writes:verdict.writes,...(verdict.partial?{partial:true}:{}),transport:{lastBatch:ctx.writeState},...(verdict.exit?{reason:result.reason||result.problems?.[0]||result.outcome,retry:false}:{})}};
 }catch(error){
  const stop=normalize(error);
  const sent=ctx.writeState==='committed'||ctx.writeState==='unknown';
  const writeState=sent?'unknown':'none';
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:sent?null:false,transport:{lastBatch:ctx.writeState},...(sent?{retry:false}:{}),...(stop.details&&Object.keys(stop.details).length?{details:stop.details}:{}),...(ctx.bookmark?{bookmark:ctx.bookmark}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runPersonDictionaryDemotionProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
