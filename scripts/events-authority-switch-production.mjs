#!/usr/bin/env node
// AIR-720 / ADR 0240 decision 8 (H-4): the dormant operator that runs the ONE guarded Events authority switch (`switchAuthority`). DORMANT: merging this file authorizes nothing. The history-import driver
// has no switch command by design; this is the separate, single-purpose script the L3 window runs under its own recorded owner GO. It adds no logic of its own: it reads the accepted `--readiness --out-file`
// result the import driver produced, refuses anything but `accepted: true` carrying `acceptedCounts`, and hands it to the delivered library `switchAuthority`, whose single atomic batch re-checks the marker,
// the CLOSED write admission, zero unresolved legacy registrations and the accepted pass/counts at commit time. Same strict production D1 binding as the import driver (pinned target, zero write retries,
// write-uncertain latch). A lost reply is read back by the library, never re-run; an unknown outcome stops the invocation and is reconciled with --status-brief.
//
//   --pins     no credential, no network: the composite operator digest and every pinned file digest a GO must name.
//   --status-brief   ONE strict read of the marker and the admission row (the readback a transition is reconciled against). Never writes.
//   --status   strictly read-only: target identity, the authority marker (mode, generation, switched_at), the write admission state, and the exact unfiltered owed census. Never writes.
//   --seed-seq --seq-target N --target iptv --confirm seed-seq --operator-sha256 <digest> --go <https link>   the optional monotonic counter seed (only upward, only before the switch), run from the H-0 `--status` seq report.
//   --admission-close | --admission-abort-open | --admission-resume-open --reason R --expect-changed-at <the row's changed_at from --status> --expect-reason <the row's reason from --status, or none> --target iptv --confirm <the same flag name without --> --operator-sha256 <digest> --go <https link>   the temporary write admission of the window (H-2a close; abort-open only before the switch; resume-open only after it).
//   --switch --readiness-file F --target iptv --confirm switch --operator-sha256 <digest> --go <https link>   the one switch.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from './published-epg-production.mjs';
import {checkoutCommit,openProductionBinding} from './events-history-import-production.mjs';
import {createReadOnlyClient,readCredentials} from './r2-snapshot-export.mjs';
import {readEventAuthority,eventRoute} from '../src/event-authority.js';
import {readAdmissionState,seedSeqCounter,seqContinuity,setWriteAdmission,switchAuthority} from '../src/event-history-import.js';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
import {readStartedAuthority,setStartedWrites} from '../src/started-window-d1.js';
import {readOwedCensus} from '../src/events-owed-census.js';
export const PINNED_FILES=Object.freeze(['scripts/events-authority-switch-production.mjs','src/started-window-d1.js','src/events-owed-census.js','src/prediction-profile-store.js','src/sha256-sync.js','src/catalog-poster-weekly.js','src/discovery-workflow.js','scripts/events-history-import-production.mjs','src/event-history-import.js','src/event-authority.js','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs','scripts/identity-evidence-writer-production.mjs','scripts/r2-snapshot-export.mjs','migrations/0082_event_write_admission.sql']);
const R2_TIMEOUT_MS=30000,MAX_OBJECT_BYTES=4*1024*1024;
const OWED_R2_KEY=/^(?:events\/discovery-report-faults(?:-v2|-v3)?\.json|epg\/catalog-poster-weekly\.json|epg\/discovery-workflow\.json|enrichment\/profile\/current\.json|enrichment\/profile\/versions\/[1-9][0-9]*\.json|events\/pub\/taste-profile-[1-9][0-9]*\.json|events\/items\/[0-9]{13}-taste-profile-[1-9][0-9]*\.json)$/;
async function readText(body){
 const reader=body.getReader(),chunks=[];let size=0;
 for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_OBJECT_BYTES){await reader.cancel();throw new Error('owed_object_too_large');}chunks.push(value);}
 return Buffer.concat(chunks).toString('utf8');
}
export function readOnlyOwedBucket(client){
 const refuse=()=>{throw new Error('owed_census_read_only');};
 return {
  async get(key){
   if(!OWED_R2_KEY.test(String(key)))refuse();
   const object=await client.get(key);
   if(!object)return null;
   const text=await readText(object.body);
   return {etag:object.etag??null,json:async()=>JSON.parse(text),text:async()=>text};
  },
  put:refuse,list:refuse,delete:refuse,head:refuse
 };
}
function openProductionOwedBucket(env,fetchImpl){
 try{
  const credentials=readCredentials(env);
  if(credentials.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
  if(credentials.bucket!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('bucket_identity',3);
  return readOnlyOwedBucket(createReadOnlyClient({credentials,fetchImpl,strictListing:true,retries:0,timeoutMs:R2_TIMEOUT_MS}));
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  return null;
 }
}
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));
export const pinReport=()=>({operatorSha256:operatorSha256(),files:fileDigests(),checkout:checkoutCommit(),target:{database:PRODUCTION_DATABASE_NAME,id:PRODUCTION_DATABASE_ID}});
const ADMISSION_COMMANDS=Object.freeze({'--admission-close':'close','--admission-abort-open':'abort-open','--admission-resume-open':'resume-open'});
const STARTED_COMMANDS=Object.freeze({'--started-hold':'started-hold','--started-release':'started-release'});
const COMMAND_FLAGS=Object.freeze({'--pins':'pins','--status':'status','--status-brief':'status-brief','--switch':'switch','--seed-seq':'seed-seq',...STARTED_COMMANDS,...Object.fromEntries(Object.entries(ADMISSION_COMMANDS).map(([flag,action])=>[flag,'admission-'+action]))});
const VALUE_FLAGS=Object.freeze({'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--go':'go','--readiness-file':'readinessFile','--seq-target':'seqTarget','--reason':'reason','--expect-changed-at':'expectChangedAt','--expect-generation':'expectGeneration','--expect-reason':'expectReason'});
const usage=()=>new OperatorStop('usage',2);
const httpsLink=value=>typeof value==='string'&&/^https:\/\/\S+$/.test(value);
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
 if(command===null)command='status';
 if(seen.target!==undefined&&seen.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 const isAdmission=command.startsWith('admission-');
 const isStarted=command==='started-hold'||command==='started-release';
 const isWrite=command==='switch'||command==='seed-seq'||isAdmission||isStarted;
 if(isWrite){
  if(seen.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_required',2);
  if(seen.confirm!==command)throw new OperatorStop('confirm_required',2);
  if(!seen.operatorSha256||seen.operatorSha256!==expectedOperatorSha256)throw new OperatorStop('operator_sha256_mismatch',3);
  if(!httpsLink(seen.go))throw new OperatorStop('go_required',2);
 }
 if(isStarted){
  if(!/^\d{1,15}$/.test(seen.expectGeneration??''))throw new OperatorStop('expected_started_generation_required',2);
  if(seen.reason!==undefined||seen.expectChangedAt!==undefined||seen.expectReason!==undefined||seen.readinessFile!==undefined||seen.seqTarget!==undefined)throw usage();
 }else if(seen.expectGeneration!==undefined)throw usage();
 if(isAdmission){
  if(!seen.reason)throw new OperatorStop('reason_required',2);
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(seen.expectChangedAt??'')||!seen.expectReason)throw new OperatorStop('expected_admission_revision_required',2);
  if(seen.readinessFile!==undefined||seen.seqTarget!==undefined)throw usage();
 }else if(command!=='switch'&&(seen.reason!==undefined||seen.expectChangedAt!==undefined||seen.expectReason!==undefined))throw usage();
 if(command==='switch'){
  if(!seen.readinessFile)throw new OperatorStop('readiness_file_required',2);
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(seen.expectChangedAt??'')||!seen.expectReason||seen.reason!==undefined)throw new OperatorStop('expected_fence_revision_required',2);
  if(seen.seqTarget!==undefined)throw usage();
 }else if(command==='seed-seq'){
  if(!/^\d{1,15}$/.test(seen.seqTarget??''))throw new OperatorStop('seq_target_invalid',2);
  if(seen.readinessFile!==undefined)throw usage();
 }else if(!isAdmission&&!isStarted&&(seen.confirm!==undefined||seen.operatorSha256!==undefined||seen.go!==undefined||seen.readinessFile!==undefined||seen.seqTarget!==undefined))throw usage();
 return {command,...seen};
}
function readinessOf(file){
 let parsed;
 try{parsed=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new OperatorStop('input_file_unreadable',2);}
 const readiness=parsed?.detail??parsed;
 if(!readiness||typeof readiness!=='object'||Array.isArray(readiness))throw new OperatorStop('input_file_unreadable',2);
 return readiness;
}
export async function executeSwitchCommand({args,env,readiness=null,now=()=>new Date().toISOString()}={}){
 switch(args?.command){
  case 'pins':{const summary=pinReport();return {summary};}
  case 'status-brief':{
   // The light readback a transition is reconciled against: ONE strict D1 request (marker mode/generation/switched_at and the admission row, with the in-flight count). It is bounded at one 30 s request, unlike the full `--status` owed census.
   const admissionState=await readAdmissionState(env);
   return {summary:{command:'status-brief',admissionState}};
  }
  case 'status':{
   const authority=await readEventAuthority(env);
   // H-0: the legacy served high-water and the D1 record counter are reported BEFORE the window, so a seed need is found there, not at H-4.
   const seq=await seqContinuity(env);
   // When the carrier is installed, the SAME read-only evidence a lost or unavailable admission reply is reconciled against (one strict snapshot: marker, closed, changed_at, reason, unresolved registrations, drained); an absent carrier stays a legitimate `installed:false`.
   const admissionState=authority.admission?.installed?await readAdmissionState(env):null;
   // S-started / S-count: the Started marker and the exact unfiltered owed census are reported typed, each `unknown` on failure and never zero by default (the census is per-statement observations, not a drain proof).
   let started;
   try{started={state:'read',...await readStartedAuthority(env)};}catch(error){started={state:'unknown',code:typeof error?.code==='string'?error.code:'started_authority_unreadable'};}
   const owed=await readOwedCensus(env);
   return {summary:{command:'status',route:eventRoute(authority),mode:authority.mode,generation:authority.generation,switchedAt:authority.switchedAt??null,admission:authority.admission??null,admissionState,seq,started,owed}};
  }
  case 'seed-seq':{
   const done=await seedSeqCounter(env,{target:Number(args.seqTarget)});
   return {summary:{command:'seed-seq',...done}};
  }
  case 'admission-close':case 'admission-abort-open':case 'admission-resume-open':{
   // The attempted transition is fixed BEFORE dispatch and travels with any failure, so an uncertain result (committed but unconfirmed) can be reconciled later against the strict `admissionState` snapshot: the snapshot's
   // `changedAt` and reason equal this attempt only if this very invocation committed. A newer or unrelated closure never equals it. Sanitized: no credential, no target, no SQL.
   const attempt={action:args.command.slice('admission-'.length),expectChangedAt:args.expectChangedAt,expectReason:args.expectReason==='none'?null:args.expectReason,changedAt:now(),reason:args.reason};
   let done;
   try{done=await setWriteAdmission(env,attempt);}
   catch(error){if(error&&typeof error==='object'){try{error.attempt=attempt;}catch{}}throw error;}
   return {summary:{command:args.command,...done}};
  }
  case 'started-hold':case 'started-release':{
   // The attempt is fixed before dispatch and travels with any failure; a lost reply is reconciled by the exact readback (authorship stays `unproven`: the row has no window identity).
   const attempt={action:args.command.slice('started-'.length),generation:Number(args.expectGeneration)};
   let done;
   try{done=await setStartedWrites(env,attempt);}
   catch(error){if(error&&typeof error==='object'){try{error.attempt=attempt;}catch{}}throw error;}
   return {summary:{command:args.command,...done,owed:await readOwedCensus(env)}};
  }
  case 'switch':{
   // The attempted switch identity (proposed switchedAt and the closure revision it is bound to) is fixed BEFORE dispatch and travels with any failure, so an unknown outcome is reconciled against the marker's persisted `switched_at`: the marker equals this attempt only if this invocation committed.
   const attempt={action:'switch',switchedAt:now(),fence:{changedAt:args.expectChangedAt,reason:args.expectReason==='none'?null:args.expectReason}};
   let done;
   try{done=await switchAuthority(env,{readiness,switchedAt:attempt.switchedAt,fence:attempt.fence});}
   catch(error){if(error&&typeof error==='object'){try{error.attempt=attempt;}catch{}}throw error;}
   return {summary:{command:'switch',...done}};
  }
  default:throw usage();
 }
}
const stopFor=error=>{
 const stop=error instanceof OperatorStop?error:(typeof error?.code==='string'&&error.code?new OperatorStop(error.code,3):normalize(error));
 if(error?.attempt&&typeof error.attempt==='object')stop.details={...stop.details,attempt:error.attempt};
 return stop;
};
// The one report the CLI prints on a stop: reason, write state and, for an admission command, the exact attempted transition (action, expected preceding revision, proposed changedAt and reason).
// `writes` is three-valued and never rounded: true (committed), null (unknown outcome) or false (no write). An absent value is `false` only when nothing was written; an explicit null stays null.
const writesOf=stop=>stop.details&&Object.prototype.hasOwnProperty.call(stop.details,'writes')?stop.details.writes:false;
export const stopReport=stop=>({reason:stop.reason,writeState:stop.details?.writeState??'none',writes:writesOf(stop),...(stop.details?.attempt?{attempt:stop.details.attempt}:{})});
export async function runEventsAuthoritySwitchProduction({argv=process.argv.slice(2),env=process.env,fetchImpl=globalThis.fetch,binding=null,bucket=null,now,out=text=>process.stdout.write(text+'\n')}={}){
 const args=parseArgs(argv);
 const ctx={writeState:'none'};
 const readiness=args.command==='switch'?readinessOf(args.readinessFile):null;
 let resolved=binding;
 if(args.command!=='pins'&&!resolved)resolved={DB:await openProductionBinding(env,fetchImpl,ctx).binding()};
 const needsOwed=args.command==='status'||args.command==='started-hold'||args.command==='started-release';
 let resolvedBucket=bucket??resolved?.BUCKET??null;
 if(needsOwed&&!resolvedBucket&&!binding)resolvedBucket=openProductionOwedBucket(env,fetchImpl);
 try{
  const db=resolved?(resolved.DB??resolved):null;
  const {summary}=await executeSwitchCommand({args,env:db?{DB:db,...(resolvedBucket?{BUCKET:resolvedBucket}:{})}:null,readiness,now});
  out(JSON.stringify(summary,null,1));
  return summary;
 }catch(error){
  const stop=stopFor(error);
  if(ctx.writeState!=='none')stop.details={...stop.details,writeState:ctx.writeState,writes:ctx.writeState==='committed'?true:null};
  throw stop;
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 runEventsAuthoritySwitchProduction().catch(error=>{
  const stop=stopFor(error);
  process.stdout.write(JSON.stringify(stopReport(stop),null,1)+'\n');
  process.exitCode=stop.exit||3;
 });
}
