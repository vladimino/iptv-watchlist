#!/usr/bin/env node
// AIR-795 / ADR 0240 decision 8 (H1 online bulk copy): the minimal production driver of the Events history import. It adds NO state machine of its own: every pass is the delivered
// library (src/event-history-import.js: listingPass, readSweep, applySweep, verifyParity, switchReadiness, legacyLinkDisposition, recordDisposition) over the delivered read-only
// R2 source (scripts/events-history-map.mjs r2Source over the bucket-scoped Object Read client, strict listing, zero retries) and the strict production D1 binding the other
// operators use (createD1Adapter over the pinned production target, createPublishedBinding, exactBinding/accountedFetch, zero write retries). DORMANT: merging this file authorizes
// nothing. Every write command requires --target iptv, --confirm <the command>, --operator-sha256 <the composite digest --pins/--status prints> and --go <the HTTPS link of the
// recorded owner GO>, so a GO names the exact bytes; a changed pin is a fresh GO. The `final` listing kind is the H-3 fenced pass and runs only under a closed, drained write admission; there is no switch command BY DESIGN (the marker belongs to scripts/events-authority-switch-production.mjs). The import is online (legacy writers keep running, authority stays r2/0, archive rows stay hidden); it never writes R2, never deletes, and never
// touches anything outside events/items/ plus the one read-only removal-queue document the operator supplies by file for --legacy-link.
//
//   --pins       no credential, no network: tool/mapping versions, the composite operator digest and every pinned file digest, the checkout commit. Prints what a GO must name.
//   --status     strictly read-only: target identity, schema version, import-schema presence, the r2 authority proof, manifest counts, latest pass, open exceptions by code. Never writes.
//   --measure    read-only R2 aggregate measurement (the real mapper over events/items/): counts/sizes/exceptions only, never a key, id, etag or body. Touches no D1. Run only under its read authority.
//   --listing --kind baseline|verification [--max-pages N]   one listingPass (resumable: an interrupted pass continues; --max-pages bounds one invocation).
//   --read    --max-rows N [--after KEY] [--carry-file F] [--out-file F]   one bounded readSweep; act on verdict (continue/done/relist/stop_absent).
//   --apply   --max-rows N [--after KEY] [--carry-file F] [--out-file F]   one bounded applySweep; act on verdict (continue/done/relist/owner_decision/stop).
//   --decisions    strictly read-only: every open exception with its exact key, etag, event id and evidence field names — the owner decision points, nothing decided here.
//   --record-conflict --key K --etag E --decision canonical|evidence --register-alias true|false --approval-source URL   one exact-etag owner decision (conflict scope).
//   --record-exception --key K --etag E --approval-source URL   one exact-etag evidence_only decision (exception scope).
//   --exceptions-apply   applyExceptionDispositions: close evidence_only exceptions for exactly their key+etag.
//   --parity [--out-file F]   read-only verifyParity; stdout is aggregates by mismatch kind, the full detail goes only to --out-file.
//   --legacy-link --queue-file F   read-only legacyLinkDisposition over the operator-read queue document; stdout is counts, entries go only to --out-file.
//   --readiness --legacy-link-file F --parity-file F   read-only switchReadiness from the two --out-file results (ready is progress evidence only; accepted needs AIR-720's final pass).
//
// Rollback/recovery: before any switch the import is invisible and additive; a stopped run resumes from the manifest (committed pages stay, held rows stay held, a lost batch is
// re-derived by the next sweep). A write whose outcome is unknown stops the invocation (writeState unknown) — reconcile with `--status`, never blind-retry. In production the adapter is
// latched on the first proven `write_uncertain` outcome: no further write is dispatched in that invocation (not even the library's listing-abandon write), so `unknown` can never be
// overwritten by a later apparent success. Code rollback never reverts D1.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {createReadOnlyClient,readCredentials} from './r2-snapshot-export.mjs';
import {legacyEventWritesDrained} from '../src/event-authority.js';
import {ARCHIVE_INSERT} from '../src/event-record-store.js';
import {r2Source} from './events-history-map.mjs';
import {TOOL_VERSION,MAPPING_VERSION,KEY_PREFIX,applyExceptionDispositions,applySweep,importAuthority,legacyLinkDisposition,listingPass,manifestCounts,measureCorpus,parseLegacyKey,passSummary,readSweep,recordDisposition,requireImportSchema,switchReadiness,verifyParity} from '../src/event-history-import.js';

// The ONE statement that may travel with bound parameters: the archive parent INSERT (see createPublishedBinding).
export const BOUND_STATEMENTS=Object.freeze(new Set([ARCHIVE_INSERT]));
export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
// The bytes a GO pins: this driver, the library it drives, the read-only source and its client, the strict D1 wiring it reuses, and the applied manifest migration.
export const PINNED_FILES=Object.freeze(['scripts/events-history-import-production.mjs','src/event-history-import.js','src/event-record-store.js','src/event-authority.js','src/events-per-tick-cohort.js','scripts/events-history-map.mjs','scripts/r2-snapshot-export.mjs','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs','scripts/identity-evidence-writer-production.mjs','migrations/0070_event_history_import.sql']);
export const WRITE_COMMANDS=Object.freeze(['listing','read','apply','record-conflict','record-exception','exceptions-apply']);
export const READ_COMMANDS=Object.freeze(['status','measure','decisions','parity','legacy-link','readiness','pins']);
// `final` is the H-3 fenced pass of the C2 window: it is accepted by the argument gates like the others (same pin, GO and write gates) but EXECUTES only while the temporary write admission is installed, CLOSED and drained (zero unresolved registrations).
export const LISTING_KINDS=Object.freeze(['baseline','verification','final']);
// Per-invocation bounds (a measurement-scale control, not a product cap: resumable sweeps continue past them). Defaults are the plan's; the hard caps refuse larger asks.
export const DEFAULT_MAX_ROWS=250,HARD_MAX_ROWS=1000,DEFAULT_PAGE_SIZE=200,HARD_PAGE_SIZE=500;
const R2_TIMEOUT_MS=30000,D1_TIMEOUT_MS=30000;

// ---- the PARITY-ONLY read guard (AIR-720) -------------------------------------------------------------------------------------------------------------
// `--parity` re-reads every retained manifest object from R2 and the matching D1 facts: thousands of sequential read requests with, before this guard, zero retries and a generic `network`
// stop that named neither the transport nor the request class. For `--parity` ONLY the production wiring passes a bounded retry to the two EXISTING adapters (their retry loops only ever
// repeat a read: the D1 adapter never repeats a write, the R2 client is read-only by construction) and wraps the fetch with this guard, which (1) PROVES every D1 request is a single SELECT
// and every R2 request a GET, so no retry can ever repeat a write, (2) counts attempts and failures per transport for sanitized diagnostics, (3) enforces a total retry budget and a deadline,
// and (4) never retries authorization, a changed or missing object, a mismatch or any invalid data. No other command, no default and no write path changes.
export const PARITY_POLICY=Object.freeze({retries:3,backoffUnitMs:8,maxFailures:60,deadlineMs:90*60*1000});
const sleepMs=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// One SELECT statement, with a `;` only as the last character outside quoted text (rendered SQL embeds its values as single-quoted literals).
export function isSingleSelect(sql){
 if(typeof sql!=='string'||!/^\s*select\b/i.test(sql))return false;
 let quoted=false;
 for(let i=0;i<sql.length;i++){
  const ch=sql[i];
  if(ch==="'"){if(quoted&&sql[i+1]==="'"){i++;continue;}quoted=!quoted;continue;}
  if(ch===';'&&!quoted&&sql.slice(i+1).trim()!=='')return false;
 }
 return !quoted;
}
export function createParityGuard({policy=PARITY_POLICY,now=Date.now}={}){
 const started=now();
 const classes={r2_get:{attempted:0,ok:0,failed:0,permanent:0},d1_read:{attempted:0,ok:0,failed:0,permanent:0},d1_describe:{attempted:0,ok:0,failed:0,permanent:0}};
 const failureKinds={};
 let failures=0,bodyFailures=0,stoppedBy=null,last=null;
 const note=(cls,kind,status=null)=>{failures++;classes[cls].failed++;failureKinds[kind]=(failureKinds[kind]||0)+1;last={transport:cls.startsWith('r2')?'r2':'d1',class:cls,kind,status};if(failures>policy.maxFailures&&!stoppedBy)stoppedBy='retry_budget';};
 const classify=(url,init)=>{
  const target=new URL(String(url));
  const method=String(init?.method||'GET').toUpperCase();
  if(target.hostname.endsWith('.r2.cloudflarestorage.com')){
   if(method!=='GET')throw new OperatorStop('parity_not_read_only',3);
   return 'r2_get';
  }
  if(/\/d1\/database\/[0-9a-f-]{36}(\/query)?$/.test(target.pathname)){
   if(method==='GET'&&!/\/query$/.test(target.pathname))return 'd1_describe';
   let body=null;try{body=JSON.parse(init.body);}catch{body=null;}
   const statements=body&&Array.isArray(body.batch)?body.batch.map(item=>item?.sql):body&&typeof body.sql==='string'?[body.sql]:null;
   if(method!=='POST'||!statements||!statements.length||!statements.every(isSingleSelect))throw new OperatorStop('parity_not_read_only',3);
   return 'd1_read';
  }
  throw new OperatorStop('parity_request_not_allowed',3);
 };
 const wrapFetch=fetchImpl=>async(url,init)=>{
  const cls=classify(url,init);
  if(!stoppedBy&&now()-started>policy.deadlineMs)stoppedBy='deadline';
  if(stoppedBy)throw new Error('parity guard stopped: '+stoppedBy);
  classes[cls].attempted++;
  let response;
  try{response=await fetchImpl(url,init);}
  catch(error){note(cls,error?.name==='TimeoutError'||error?.name==='AbortError'?'timeout':'network');throw error;}
  if(response.status===429||response.status>=500)note(cls,response.status===429?'http_429':'http_5xx',response.status);
  else if(response.status===401||response.status===403){classes[cls].permanent++;last={transport:cls.startsWith('r2')?'r2':'d1',class:cls,kind:'authorization',status:response.status};}
  else classes[cls].ok++;
  return response;
 };
 // The R2 client retries a failed request, but the body is read after it returns: a stream failure there surfaces as a raw error. Only such a raw failure (not a typed ExportError) is re-read,
 // with the same If-Match, inside the same budget; typed errors (authorization, protocol, a changed object) are never repeated.
 const wrapSource=(source,{sleep=sleepMs}={})=>({...source,async get(key,options){
  for(let attempt=0;;attempt++){
   try{return await source.get(key,options);}
   catch(error){
    const raw=!(error instanceof OperatorStop)&&error?.name!=='ExportError'&&error?.name!=='D1Error'&&typeof error?.kind!=='string';
    if(!raw||stoppedBy)throw error;
    bodyFailures++;note('r2_get','body_stream');
    if(attempt>=policy.retries||stoppedBy)throw new OperatorStop('network',1);
    await sleep(100*2**attempt*policy.backoffUnitMs);
   }
  }
 }});
 const report=()=>({transport:classes,failureKinds,retryBudget:{used:failures,max:policy.maxFailures},bodyFailures,objectsCompleted:classes.r2_get.ok,elapsedMs:now()-started,deadlineMs:policy.deadlineMs,phase:classes.r2_get.attempted===0?'before_first_object_read':'corpus_read',stoppedBy,lastFailure:last});
 return {wrapFetch,wrapSource,report,stopped:()=>stoppedBy};
}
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
 return {tool:TOOL_VERSION,mapping:MAPPING_VERSION,prefix:KEY_PREFIX,operatorSha256:operatorSha256(),files:fileDigests(),checkout:checkoutCommit(),target:{database:PRODUCTION_DATABASE_NAME,id:PRODUCTION_DATABASE_ID}};
}

// ---- argument parsing: exact, one command, write gates before anything is opened ----
const COMMAND_FLAGS=Object.freeze({'--status':'status','--pins':'pins','--measure':'measure','--decisions':'decisions','--listing':'listing','--read':'read','--apply':'apply','--record-conflict':'record-conflict','--record-exception':'record-exception','--exceptions-apply':'exceptions-apply','--parity':'parity','--legacy-link':'legacy-link','--readiness':'readiness'});
const VALUE_FLAGS=Object.freeze({'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--go':'go','--kind':'kind','--max-rows':'maxRows','--max-pages':'maxPages','--page-size':'pageSize','--after':'after','--carry-file':'carryFile','--out-file':'outFile','--key':'key','--etag':'etag','--decision':'decision','--register-alias':'registerAlias','--approval-source':'approvalSource','--queue-file':'queueFile','--legacy-link-file':'legacyLinkFile','--parity-file':'parityFile'});
const usage=()=>new OperatorStop('usage',2);
const boundedInt=(value,fallback,hard,name)=>{
 if(value===undefined)return fallback;
 if(!/^\d+$/.test(value))throw new OperatorStop(name+'_invalid',2);
 const number=Number(value);
 if(!Number.isSafeInteger(number)||number<1||number>hard)throw new OperatorStop(name+'_invalid',2);
 return number;
};
const httpsLink=value=>typeof value==='string'&&/^https:\/\/\S+$/.test(value);
export function parseArgs(argv=process.argv.slice(2),{expectedOperatorSha256=operatorSha256()}={}){
 if(!Array.isArray(argv))throw usage();
 const seen={};
 let command=null;
 for(let index=0;index<argv.length;index++){
  const flag=argv[index];
  if(Object.prototype.hasOwnProperty.call(COMMAND_FLAGS,flag)){
   if(command!==null)throw usage();
   command=COMMAND_FLAGS[flag];
   continue;
  }
  if(!Object.prototype.hasOwnProperty.call(VALUE_FLAGS,flag))throw usage();
  const value=argv[++index];
  if(value===undefined||String(value).startsWith('--'))throw usage();
  const name=VALUE_FLAGS[flag];
  if(seen[name]!==undefined)throw usage();
  seen[name]=String(value);
 }
 if(command===null)command='status';
 const args={command,...seen};
 args.maxRows=boundedInt(seen.maxRows,DEFAULT_MAX_ROWS,HARD_MAX_ROWS,'max_rows');
 args.pageSize=boundedInt(seen.pageSize,DEFAULT_PAGE_SIZE,HARD_PAGE_SIZE,'page_size');
 args.maxPages=seen.maxPages===undefined?null:boundedInt(seen.maxPages,null,1000,'max_pages');
 if(seen.after!==undefined&&!seen.after.startsWith(KEY_PREFIX))throw new OperatorStop('after_invalid',2);
 if(seen.target!==undefined&&seen.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 const isWrite=WRITE_COMMANDS.includes(command);
 if(isWrite){
  if(seen.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_required',2);
  if(seen.confirm!==command)throw new OperatorStop('confirm_required',2);
  if(!seen.operatorSha256||seen.operatorSha256!==expectedOperatorSha256)throw new OperatorStop('operator_sha256_mismatch',3);
  if(!httpsLink(seen.go))throw new OperatorStop('go_required',2);
 }
 if(command==='listing'){
  if(!LISTING_KINDS.includes(seen.kind))throw new OperatorStop('listing_kind_not_allowed',2);
  args.kind=seen.kind;
 }else if(seen.kind!==undefined)throw usage();
 if(command==='record-conflict'||command==='record-exception'){
  if(!seen.key||!seen.key.startsWith(KEY_PREFIX)||!seen.key.endsWith('.json'))throw new OperatorStop('key_invalid',2);
  if(!seen.etag||seen.etag.length>512)throw new OperatorStop('etag_required',2);
  if(!httpsLink(seen.approvalSource))throw new OperatorStop('approval_source_required',2);
  if(command==='record-conflict'){
   if(!['canonical','evidence'].includes(seen.decision))throw new OperatorStop('decision_invalid',2);
   if(seen.registerAlias!=='true'&&seen.registerAlias!=='false')throw new OperatorStop('register_alias_required',2);
   args.registerAlias=seen.registerAlias==='true';
  }else{
   if(seen.decision!==undefined&&seen.decision!=='evidence_only')throw new OperatorStop('decision_invalid',2);
   if(seen.registerAlias!==undefined)throw usage();
   args.decision='evidence_only';args.registerAlias=false;
  }
 }else if(seen.key!==undefined||seen.etag!==undefined||seen.decision!==undefined||seen.registerAlias!==undefined||seen.approvalSource!==undefined)throw usage();
 if(command==='legacy-link'&&!seen.queueFile)throw new OperatorStop('queue_file_required',2);
 if(command==='readiness'&&(!seen.legacyLinkFile||!seen.parityFile))throw new OperatorStop('readiness_files_required',2);
 if(!['read','apply'].includes(command)&&(seen.after!==undefined||seen.carryFile!==undefined))throw usage();
 if(seen.maxRows!==undefined&&!['read','apply'].includes(command))throw usage();
 if(seen.pageSize!==undefined&&!['read','apply'].includes(command))throw usage();
 if(seen.maxPages!==undefined&&command!=='listing')throw usage();
 return args;
}

// ---- the commands over an injected binding/source (the only logic; production wiring below only hands these in) ----
const byKind=list=>{
 const out={};
 for(const item of list)out[item.kind||item.reason||'unknown']=(out[item.kind||item.reason||'unknown']||0)+1;
 return out;
};
export async function executeImportCommand({args,env,source,queue=null,carry=null,legacyLink=null,parity=null}={}){
 const command=args?.command;
 switch(command){
  case 'pins':{
   const summary=pinReport();
   return {summary,detail:summary};
  }
  case 'measure':{
   const report=await measureCorpus(source);
   const summary={tool:TOOL_VERSION,mapping:MAPPING_VERSION,...report};
   return {summary,detail:summary};
  }
  case 'status':{
   const versionRow=(await env.DB.prepare('SELECT version FROM schema_contract WHERE id=1').bind().all()).results?.[0]??null;
   let authority=null;
   try{const proven=await importAuthority(env);authority={mode:proven.mode,proof:proven.proof,generation:proven.generation};}
   catch(error){authority={error:String(error?.code||error?.message||'unavailable')};} // report, never guess a route
   let importSchema='present',manifest=null,latestCompletePass=null,latestAttemptedPass=null,openExceptions=null;
   try{await requireImportSchema(env);}
   catch(error){if(error?.code==='import_schema_absent')importSchema='absent';else throw error;}
   if(importSchema==='present'){
    manifest=await manifestCounts(env);
    const latest=(await env.DB.prepare("SELECT pass_id FROM event_import_pass WHERE state='complete' ORDER BY pass_id DESC LIMIT 1").bind().all()).results?.[0]??null;
    latestCompletePass=latest?await passSummary(env,Number(latest.pass_id)):null;
    const attempted=(await env.DB.prepare("SELECT pass_id,cursor FROM event_import_pass ORDER BY pass_id DESC LIMIT 1").bind().all()).results?.[0]??null;
    latestAttemptedPass=attempted?{...await passSummary(env,Number(attempted.pass_id)),cursorPresent:attempted.cursor!=null}:null;
    openExceptions=Object.fromEntries(((await env.DB.prepare("SELECT code,count(*) AS n FROM event_import_exception WHERE state='open' GROUP BY code ORDER BY code").bind().all()).results??[]).map(row=>[row.code,Number(row.n)]));
   }
   const summary={tool:TOOL_VERSION,mapping:MAPPING_VERSION,operatorSha256:operatorSha256(),schemaVersion:versionRow?Number(versionRow.version):null,importSchema,authority,manifest,latestCompletePass,latestAttemptedPass,openExceptions};
   return {summary,detail:summary};
  }
  case 'listing':{
   if(args.kind==='final'){
    const drain=await legacyEventWritesDrained(env);
    if(drain.drained!==true)throw new OperatorStop('final_pass_requires_drained_admission',3,{installed:drain.installed,closed:drain.closed,unresolved:drain.unresolved.length});
   }
   const pass=await listingPass(env,source,{kind:args.kind,maxPages:args.maxPages??Infinity});
   return {summary:{command,kind:args.kind,pass},detail:pass};
  }
  case 'read':{
   const swept=await readSweep(env,source,{after:args.after??null,pageSize:args.pageSize,maxRows:args.maxRows,carry});
   const openExceptions=Number((await env.DB.prepare("SELECT count(*) AS n FROM event_import_exception WHERE state='open'").bind().all()).results?.[0]?.n??0);
   const summary={command,verdict:swept.verdict,read:swept.read,held:swept.held,exceptions:swept.exceptions,openExceptions,examined:swept.examined,remaining:swept.remaining,absent:swept.absent,gone:swept.gone.length,changed:swept.changed.length,next:swept.next,normalized:swept.normalized,stats:swept.stats};
   return {summary,detail:swept};
  }
  case 'apply':{
   const swept=await applySweep(env,source,{after:args.after??null,pageSize:args.pageSize,maxRows:args.maxRows,carry});
   const summary={command,verdict:swept.verdict,imported:swept.imported,aliased:swept.aliased,evidence:swept.evidence,exceptions:swept.exceptions,examined:swept.examined,pending:swept.pending,absent:swept.absent,openExceptions:swept.openExceptions,skippedByReason:byKind(swept.skipped),waiting:swept.waiting,outcomes:swept.outcomes,next:swept.next};
   return {summary,detail:swept};
  }
  case 'decisions':{
   await requireImportSchema(env);
   const rows=(await env.DB.prepare("SELECT x.code AS code,x.legacy_key AS legacy_key,x.etag AS etag,x.evidence AS evidence,m.event_id AS event_id,m.state AS manifest_state,m.size AS size,m.read_digest AS read_digest FROM event_import_exception x JOIN event_import_manifest m ON m.legacy_key=x.legacy_key AND m.etag=x.etag WHERE x.state='open' ORDER BY x.code,x.legacy_key").bind().all()).results??[];
   const open=rows.map(row=>{
    let evidence=null;
    try{evidence=JSON.parse(row.evidence);}catch{evidence=null;}
    const parsed=parseLegacyKey(row.legacy_key);
    return {code:row.code,legacyKey:row.legacy_key,etag:row.etag,eventId:row.event_id,manifestState:row.manifest_state,size:row.size==null?null:Number(row.size),readDigest:row.read_digest??null,keyMs:parsed.ok?parsed.ms:null,differing:Array.isArray(evidence?.differing)?evidence.differing:null,siblings:Array.isArray(evidence?.siblings)?evidence.siblings.map(sibling=>({key:sibling.key,etag:sibling.etag,state:sibling.state})):null};
   });
   const summary={command,open:open.length,conflicts:open.filter(item=>item.code==='conflict_multi_key'),exceptions:open.filter(item=>item.code!=='conflict_multi_key')};
   return {summary,detail:summary};
  }
  case 'record-conflict':{
   await recordDisposition(env,{scope:'conflict',legacyKey:args.key,etag:args.etag,decision:args.decision,registerAlias:args.registerAlias,approvalSource:args.approvalSource});
   const summary={command,recorded:true,scope:'conflict',decision:args.decision,registerAlias:args.registerAlias};
   return {summary,detail:summary};
  }
  case 'record-exception':{
   await recordDisposition(env,{scope:'exception',legacyKey:args.key,etag:args.etag,decision:'evidence_only',registerAlias:false,approvalSource:args.approvalSource});
   const summary={command,recorded:true,scope:'exception',decision:'evidence_only',registerAlias:false};
   return {summary,detail:summary};
  }
  case 'exceptions-apply':{
   const done=await applyExceptionDispositions(env);
   const summary={command,...done};
   return {summary,detail:done};
  }
  case 'parity':{
   const full=await verifyParity(env,source);
   const summary={command,ok:full.ok,pass:full.pass,checked:full.checked,mismatchCount:full.mismatches.length,mismatchesByKind:byKind(full.mismatches),order:full.order};
   return {summary,detail:full};
  }
  case 'legacy-link':{
   const full=await legacyLinkDisposition(env,queue);
   const summary={command,candidates:full.candidates,noMatch:full.noMatch,match:full.match,settled:full.settled};
   return {summary,detail:full};
  }
  case 'readiness':{
   const full=await switchReadiness(env,{legacyLink,parity});
   const summary={command,...full};
   return {summary,detail:full};
  }
  default:throw usage();
 }
}
function stopFor(error){
 if(error instanceof OperatorStop)return error;
 if(typeof error?.code==='string'&&error.code)return new OperatorStop(error.code,3);
 return normalize(error);
}
function readJsonFile(file){
 let parsed;
 try{parsed=JSON.parse(fs.readFileSync(file,'utf8'));}
 catch{throw new OperatorStop('input_file_unreadable',2);}
 return parsed?.detail??parsed;
}
function unwrapResultFile(file){
 const parsed=readJsonFile(file);
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new OperatorStop('input_file_unreadable',2);
 return parsed;
}

// ---- production wiring (only reached without injected binding/source; never in the offline tests) ----
// Sticky latch on a PROVEN uncertain write outcome only (`D1Error.kind === 'write_uncertain'`: a lost/transient/unproven write response). A proven statement rejection does not latch —
// its batch is known not to have committed. Once latched, no write is dispatched again in this invocation (reads still pass), so a later apparent success can never overwrite the
// original unknown outcome in the write tracker, and the library's own follow-up writes (e.g. listing abandon) are refused before dispatch.
export const isWriteUncertain=error=>{
 for(let current=error,depth=0;current&&depth<6;depth++,current=current.cause)if(current?.kind==='write_uncertain')return true;
 return false;
};
export function latchWriteUncertain(adapter,state={uncertain:false}){
 const guarded=method=>async(...args)=>{
  if(state.uncertain)throw new OperatorStop('write_uncertain',3);
  try{return await adapter[method](...args);}
  catch(error){if(isWriteUncertain(error))state.uncertain=true;throw error;}
 };
 return {...adapter,run:guarded('run'),executeRendered:guarded('executeRendered'),...(typeof adapter.executeEntries==='function'?{executeEntries:guarded('executeEntries')}:{}),executeSql:guarded('executeSql'),transaction:guarded('transaction'),writeUncertainLatched:()=>state.uncertain};
}
export function openProductionBinding(env,fetchImpl,ctx,{retries=0,sleep}={}){
 const target=productionTarget(env);
 const adapter=trackProductionWrites(latchWriteUncertain(createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(fetchImpl),retries,...(sleep?{sleep}:{}),timeoutMs:D1_TIMEOUT_MS})),ctx);
 return {adapter,target,async binding(){
  const described=await adapter.describe();
  if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
  return exactBinding(createPublishedBinding(adapter,{boundStatements:BOUND_STATEMENTS}),adapter);
 }};
}
function openProductionSource(env,fetchImpl,{retries=0,sleep}={}){
 const credentials=readCredentials(env);
 if(credentials.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
 if(credentials.bucket!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('bucket_identity',3);
 return r2Source(createReadOnlyClient({credentials,fetchImpl,strictListing:true,retries,...(sleep?{sleep}:{}),timeoutMs:R2_TIMEOUT_MS}));
}
export async function runEventsHistoryImportProduction({argv=process.argv.slice(2),env=process.env,fetchImpl=globalThis.fetch,binding=null,source=null,out=text=>process.stdout.write(text+'\n'),parityPolicy=PARITY_POLICY,parityNow=Date.now,paritySleep=sleepMs}={}){
 const args=parseArgs(argv);
 const needsBinding=['status','decisions','listing','read','apply','record-conflict','record-exception','exceptions-apply','parity','legacy-link','readiness'].includes(args.command);
 const needsSource=['measure','listing','read','apply','parity'].includes(args.command);
 const ctx={writeState:'none'};
 // `--parity` only: bounded read retry, a read-only proof for every request, a retry budget and a deadline, and sanitized diagnostics. Every other command keeps zero retries.
 const guard=args.command==='parity'?createParityGuard({policy:parityPolicy,now:parityNow}):null;
 const wire=guard?{fetchImpl:guard.wrapFetch(fetchImpl),retry:{retries:parityPolicy.retries,sleep:ms=>paritySleep(ms*parityPolicy.backoffUnitMs)}}:{fetchImpl,retry:{}};
 let resolvedBinding=binding,resolvedSource=source;
 try{
  if(needsBinding&&!resolvedBinding){
   const opened=openProductionBinding(env,wire.fetchImpl,ctx,wire.retry);
   resolvedBinding={DB:await opened.binding()};
  }
  if(needsSource&&!resolvedSource){
   resolvedSource=openProductionSource(env,wire.fetchImpl,wire.retry);
   if(guard)resolvedSource=guard.wrapSource(resolvedSource,{sleep:ms=>paritySleep(ms)});
  }
 }catch(error){
  const stop=stopFor(error);
  if(guard)stop.details={...stop.details,diagnostics:guard.report()};
  throw stop;
 }
 const carry=args.carryFile?unwrapResultFile(args.carryFile):null;
 const queue=args.command==='legacy-link'?readJsonFile(args.queueFile):null;
 const legacyLink=args.command==='readiness'?unwrapResultFile(args.legacyLinkFile):null;
 const parity=args.command==='readiness'?unwrapResultFile(args.parityFile):null;
 let outcome;
 try{
  outcome=await executeImportCommand({args,env:resolvedBinding?{DB:resolvedBinding.DB??resolvedBinding}:null,source:resolvedSource,queue,carry,legacyLink,parity});
 }catch(error){
  const stop=stopFor(error);
  if(ctx.writeState!=='none')stop.details={...stop.details,writeState:ctx.writeState,writes:ctx.writeState==='committed'?true:null};
  if(guard)stop.details={...stop.details,diagnostics:guard.report()};
  throw stop;
 }
 const {summary,detail}=outcome;
 if(args.outFile){
  // A local evidence-file failure after a committed operation is not "no write": preserve the actual writeState on the stop.
  try{fs.writeFileSync(args.outFile,JSON.stringify({command:args.command,summary,detail},null,1)+'\n');}
  catch(error){
   const stop=stopFor(error);
   if(ctx.writeState!=='none')stop.details={...stop.details,writeState:ctx.writeState,writes:ctx.writeState==='committed'?true:null};
   throw stop;
  }
 }
 // The parity DIAGNOSTICS accompany the printed summary only: the --out-file detail that `--readiness` consumes is unchanged.
 out(JSON.stringify(guard?{...summary,diagnostics:guard.report()}:summary,null,1));
 return summary;
}
// The CLI stop report: `writes` is three-valued (true committed, null unknown, false no write) and an explicit null is never rounded to false.
export const stopReport=stop=>({reason:stop.reason,writeState:stop.details?.writeState??'none',writes:stop.details&&Object.prototype.hasOwnProperty.call(stop.details,'writes')?stop.details.writes:false,...(stop.details?.diagnostics?{diagnostics:stop.details.diagnostics}:{})});
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 runEventsHistoryImportProduction().catch(error=>{
  const stop=stopFor(error);
  process.stdout.write(JSON.stringify(stopReport(stop),null,1)+'\n');
  process.exitCode=stop.exit||3;
 });
}
