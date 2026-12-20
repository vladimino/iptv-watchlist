#!/usr/bin/env node
// Owner-only production operator of Catalog Enrichment episode admission (AIR-739; ADR 0247 decision 7, ADR 0268).
// THIN: it adds no admission SQL. It runs `episodeAdmissionPreflight` and `admitEpisode` of src/catalog-enrichment-episode-admission.js
// (`openAdmission` INSERT lower_gen=attempt_gen+1 in one statement). DORMANT: merging it authorizes nothing. `--admit` is the one
// production write, and only a SEPARATE owner L3 GO may approve it. It does not apply or re-apply migration 0088, set a flag,
// start a producer, reset a lease, or mutate Access / Tasks.
//
//   --status    (default) strictly read-only. Schema, Events authority, open episode, attempt_gen, lease, control. No write.
//   --admit     --target iptv --by <operator id> --go <HTTPS link of the recorded owner GO> --confirm admit --operator-sha256 <64 hex>
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {strictBinding} from './catalog-enrichment-activation-production.mjs';
import {admitEpisode,episodeAdmissionPreflight} from '../src/catalog-enrichment-episode-admission.js';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
export const PINNED_FILES=Object.freeze(['scripts/catalog-enrichment-episode-admission-production.mjs','src/catalog-enrichment-episode-admission.js','src/catalog-enrichment-episode-d1.js']);
export const COMMANDS=['status','admit'];
const OPTIONS={'--target':'target','--by':'by','--go':'go','--confirm':'confirm','--operator-sha256':'operatorSha256'};
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));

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
 if(parsed.confirm!=='admit')throw new OperatorStop('confirm',2);
 if(!/^[A-Za-z0-9._:@+-]{1,120}$/.test(parsed.by||''))throw new OperatorStop('usage',2);
 if(!/^https:\/\/[^\s]{8,300}$/.test(parsed.go||''))throw new OperatorStop('go_reference_required',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
 return {command,params:{by:parsed.by,go:parsed.go,operatorSha256:parsed.operatorSha256}};
}

export async function execute(command,{binding,now,params={}}){
 const clock=typeof now==='function'?now():now;
 const at=new Date(clock).toISOString();
 if(command==='status'){
  const preflight=await episodeAdmissionPreflight(binding,{now:at});
  const decision=preflight.ok?(preflight.facts.openLowerGen!=null?'already_open':'ready'):'blocked';
  return {operation:'status',writes:false,writeState:'none',at,operatorSha256:operatorSha256(),files:fileDigests(),decision,problems:preflight.problems,facts:preflight.facts};
 }
 if(command!=='admit')throw new OperatorStop('usage',2);
 if(params.operatorSha256!==operatorSha256())throw new OperatorStop('operator_digest_mismatch',3);
 const result=await admitEpisode(binding,{now:at,by:params.by,goReference:params.go});
 return {operation:'admit',at,operatorSha256:operatorSha256(),...result};
}

export function judge(result){
 if(result.opened&&result.already)return {exit:0,writeState:'none',writes:false};
 if(result.opened)return {exit:0,writeState:'committed',writes:true};
 return {exit:3,writeState:'none',writes:false};
}

export async function runCatalogEnrichmentEpisodeAdmissionProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,now=()=>Date.now(),deps=null}={}){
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
   if(parsed.command==='admit')ctx.bookmark=await readBookmark(adapterTarget,fetchImpl);
  }
  const result=await execute(parsed.command,{binding,now,params:parsed.params});
  let after=null;
  if(parsed.command==='admit'&&adapterTarget)try{after=await readBookmark(adapterTarget,fetchImpl);}catch{after=null;}
  const bookmarks={...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})};
  if(parsed.command==='status')return {exit:0,result:{...result,...bookmarks}};
  const verdict=judge(result);
  return {exit:verdict.exit,result:{...result,...bookmarks,writeState:verdict.writeState,writes:verdict.writes,...(verdict.exit?{reason:result.reason||result.problems?.[0],retry:false}:{})}};
 }catch(error){
  const stop=normalize(error);
  const sent=ctx.writeState==='committed'||ctx.writeState==='unknown';
  const writeState=sent?'unknown':'none';
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:sent?null:false,transport:{lastBatch:ctx.writeState},...(sent?{retry:false}:{}),...(stop.details&&Object.keys(stop.details).length?{details:stop.details}:{}),...(ctx.bookmark?{bookmark:ctx.bookmark}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCatalogEnrichmentEpisodeAdmissionProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
