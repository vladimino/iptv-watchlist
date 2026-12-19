#!/usr/bin/env node
// AIR-720 S-ledger: dormant production operator that invokes the EXISTING bounded Discovery report-fault drain.
// DORMANT: merging this file authorizes nothing. A write needs --target iptv, --confirm ledger-drain,
// --operator-sha256 <the digest --pins prints>, --go <the HTTPS link of the recorded owner GO> and
// --events-publication <the live EVENTS_PUBLICATION value>. It never switches authority, never closes admission,
// never deletes, and never cleans an unknown, malformed or filtered ledger. One invocation drains at most 64
// oldest entries through the Worker's own deliverDiscoveryReportFaults. A sequential zero is not a drain proof.
//
//   --pins           no credential, no network: the composite operator digest and every pinned file digest.
//   --ledger-drain   one bounded drain, only while the marker is legacy and admission is open.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createS3Store,readInstallCredentials} from './r2-s3-store.mjs';
import {openProductionBinding} from './events-history-import-production.mjs';
import {normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_NAME} from './published-epg-production.mjs';
import {DrainStop,invokeBoundedDrain,requirePublicationFlag} from './discovery-ledger-drain.mjs';
import {LEDGER_KEYS} from './discovery-ledger-census.mjs';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
export const PINNED_FILES=Object.freeze([
 'scripts/discovery-ledger-drain-production.mjs','scripts/discovery-ledger-drain.mjs','scripts/discovery-ledger-census.mjs',
 'src/discovery-workflow.js','src/worker.js','src/event-authority.js','src/event-publication.js','src/film-person-authority.js',
 'scripts/r2-s3-store.mjs','scripts/r2-snapshot-export.mjs','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs',
 'scripts/identity-evidence-writer-production.mjs','scripts/events-history-import-production.mjs'
]);
const R2_TIMEOUT_MS=30000;
const JOURNAL_KEY=/^(?:events\/items\/\d{13}-[A-Za-z0-9_.:-]+\.json|events\/pub\/[A-Za-z0-9_.:-]+\.json)$/;
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));
export function checkoutCommit(){
 try{
  const out=spawnSync('git',['rev-parse','HEAD'],{cwd:ROOT,encoding:'utf8'});
  const commit=String(out.stdout||'').trim();
  return /^[0-9a-f]{40}$/.test(commit)?commit:null;
 }catch{return null;}
}
export function pinReport(){
 return {operatorSha256:operatorSha256(),files:fileDigests(),checkout:checkoutCommit(),target:{database:PRODUCTION_DATABASE_NAME}};
}

const COMMAND_FLAGS=Object.freeze({'--pins':'pins','--ledger-drain':'ledger-drain'});
const VALUE_FLAGS=Object.freeze({'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--go':'go','--events-publication':'eventsPublication','--deadline-ms':'deadlineMs'});
const usage=()=>new OperatorStop('usage',2);
const httpsLink=value=>typeof value==='string'&&/^https:\/\/\S+$/.test(value);
const DEFAULT_DEADLINE_MS=10*60*1000,HARD_DEADLINE_MS=30*60*1000;
export function parseArgs(argv=process.argv.slice(2),{expectedOperatorSha256=operatorSha256()}={}){
 if(!Array.isArray(argv))throw usage();
 const seen={};let command=null;
 for(let index=0;index<argv.length;index++){
  const flag=argv[index];
  if(Object.prototype.hasOwnProperty.call(COMMAND_FLAGS,flag)){if(command!==null)throw usage();command=COMMAND_FLAGS[flag];continue;}
  if(!Object.prototype.hasOwnProperty.call(VALUE_FLAGS,flag))throw usage();
  const value=argv[++index];
  if(value===undefined||String(value).startsWith('--'))throw usage();
  const name=VALUE_FLAGS[flag];
  if(seen[name]!==undefined)throw usage();
  seen[name]=String(value);
 }
 if(command===null)command='pins';
 if(seen.target!==undefined&&seen.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(command==='ledger-drain'){
  if(seen.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_required',2);
  if(seen.confirm!=='ledger-drain')throw new OperatorStop('confirm_required',2);
  if(!seen.operatorSha256||seen.operatorSha256!==expectedOperatorSha256)throw new OperatorStop('operator_sha256_mismatch',3);
  if(!httpsLink(seen.go))throw new OperatorStop('go_required',2);
  seen.eventsPublication=requirePublicationFlag(seen.eventsPublication);
  if(seen.deadlineMs!==undefined){
   if(!/^\d+$/.test(seen.deadlineMs))throw new OperatorStop('deadline_ms_invalid',2);
   const number=Number(seen.deadlineMs);
   if(!Number.isSafeInteger(number)||number<1||number>HARD_DEADLINE_MS)throw new OperatorStop('deadline_ms_invalid',2);
   seen.deadlineMs=number;
  }else seen.deadlineMs=DEFAULT_DEADLINE_MS;
 }else if(seen.confirm!==undefined||seen.operatorSha256!==undefined||seen.go!==undefined||seen.eventsPublication!==undefined||seen.deadlineMs!==undefined)throw usage();
 return {command,...seen};
}

export function drainBucket(store){
 const allowed=key=>LEDGER_KEYS.includes(key)||JOURNAL_KEY.test(String(key));
 const refuse=()=>{throw new OperatorStop('drain_key_refused',3);};
 return {
  async get(key){if(!allowed(key))refuse();return store.get(key);},
  async put(key,body,options){if(!allowed(key))refuse();return store.put(key,body,options);},
  list:refuse,delete:refuse,head:refuse
 };
}

function clampFetch(fetchImpl,deadlineAt){
 return (url,init={})=>{
  if(Date.now()>=deadlineAt)throw new OperatorStop('command_deadline',3);
  const remaining=Math.max(1,Math.min(R2_TIMEOUT_MS,deadlineAt-Date.now()));
  return fetchImpl(url,{...init,signal:AbortSignal.timeout(remaining)});
 };
}

function openProductionBucket(env,fetchImpl){
 const credentials=readInstallCredentials(env);
 if(credentials.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
 if(credentials.bucket!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('bucket_identity',3);
 const allowedWrites={has:key=>LEDGER_KEYS.includes(key)||JOURNAL_KEY.test(String(key))};
 return drainBucket(createS3Store({credentials,fetchImpl,allowedWrites,allowedDeletes:null,retries:0}));
}

const stopFor=error=>{
 if(error instanceof OperatorStop)return error;
 if(error instanceof DrainStop)return new OperatorStop(error.reason,error.exit,error.details);
 if(typeof error?.code==='string'&&error.code)return new OperatorStop(error.code,3);
 return normalize(error);
};
export const stopReport=stop=>({reason:stop.reason,writeState:stop.details?.writeState??'none',writes:stop.details&&Object.prototype.hasOwnProperty.call(stop.details,'writes')?stop.details.writes:false,...(stop.details?.reconciliationRequired?{reconciliationRequired:true}:{})});

export async function runDiscoveryLedgerDrainProduction({argv=process.argv.slice(2),env=process.env,fetchImpl=globalThis.fetch,binding=null,bucket=null,out=text=>process.stdout.write(text+'\n')}={}){
 const args=parseArgs(argv);
 if(args.command==='pins'){const report=pinReport();out(JSON.stringify(report,null,1));return report;}
 const deadlineAt=Date.now()+args.deadlineMs;
 const wireFetch=clampFetch(fetchImpl,deadlineAt);
 const ctx={writeState:'none'};
 let resolvedBinding=binding,resolvedBucket=bucket;
 try{
  if(!resolvedBinding){
   const opened=openProductionBinding(env,wireFetch,ctx);
   resolvedBinding={DB:await opened.binding()};
  }
  if(!resolvedBucket)resolvedBucket=openProductionBucket(env,wireFetch);
 }catch(error){throw stopFor(error);}
 try{
  const outcome=await invokeBoundedDrain({env:{DB:resolvedBinding.DB??resolvedBinding,BUCKET:resolvedBucket},eventsPublication:args.eventsPublication});
  out(JSON.stringify(outcome,null,1));
  return outcome;
 }catch(error){
  const stop=stopFor(error);
  if(ctx.writeState!=='none')stop.details={...stop.details,writeState:ctx.writeState,writes:ctx.writeState==='committed'?true:null};
  throw stop;
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 runDiscoveryLedgerDrainProduction().catch(error=>{
  const stop=stopFor(error);
  process.stdout.write(JSON.stringify(stopReport(stop),null,1)+'\n');
  process.exitCode=stop.exit||3;
 });
}
