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
//   (listing, read and apply all take [--deadline-ms N]: a lower-only total deadline of one invocation, default 10 min, hard ceiling 30 min; no request is dispatched after it and every R2 request is clamped to what is left, so one invocation ends within the deadline plus at most one 30 s D1 request.)
//   --read    --max-rows N [--after KEY] [--carry-file F] [--out-file F]   one bounded readSweep; act on verdict (continue/done/relist/stop_absent).
//   --apply   --max-rows N [--after KEY] [--carry-file F] [--out-file F]   one bounded applySweep; act on verdict (continue/done/relist/owner_decision/stop).
//   --decisions    strictly read-only: every open exception with its exact key, etag, event id and evidence field names — the owner decision points, nothing decided here.
//   --record-conflict --key K --etag E --decision canonical|evidence --register-alias true|false --approval-source URL   one exact-etag owner decision (conflict scope).
//   --record-exception --key K --etag E --approval-source URL   one exact-etag evidence_only decision (exception scope).
//   --exceptions-apply   applyExceptionDispositions: close evidence_only exceptions for exactly their key+etag.
//   --parity [--parity-deadline-ms N] [--parity-concurrency C] [--out-file F]   read-only verifyParity (N only lowers the 90-minute ceiling, hard budget incl. last attempt and backoff; C is 1 to 16 independent If-Match body re-reads, default 8); stdout is aggregates by mismatch kind, the full detail goes only to --out-file.
//   --tail-inventory --out-file F [--baseline-file B]   read-only, bounded, complete key/etag/size inventory of BOTH events/items/ and events/pub/ (no D1, no import manifest); with a baseline it compares and reports new/removed/changed keys.
//   --fetch-removal-queue --out-file F   read-only SELECTs of the D1-owned removal queue document (Ratings authority d1/open pinned before and after, stage B probe, bounded, strict shape); private exclusive out-file for --legacy-link --queue-file.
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
import {ledgerCensus} from './discovery-ledger-census.mjs';
import {readRatingsAuthority} from '../src/ratings-d1.js';
import {legacyLinkCandidate,TOOL_VERSION,MAPPING_VERSION,KEY_PREFIX,applyExceptionDispositions,applySweep,importAuthority,legacyLinkDisposition,listingPass,manifestCounts,measureCorpus,parseLegacyKey,passSummary,readSweep,recordDisposition,requireImportSchema,switchReadiness,verifyParity} from '../src/event-history-import.js';

// The ONE statement that may travel with bound parameters: the archive parent INSERT (see createPublishedBinding).
export const BOUND_STATEMENTS=Object.freeze(new Set([ARCHIVE_INSERT]));
export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
// The bytes a GO pins: this driver, the library it drives, the read-only source and its client, the strict D1 wiring it reuses, and the applied manifest migration.
export const PINNED_FILES=Object.freeze(['scripts/events-history-import-production.mjs','src/event-history-import.js','src/ratings-d1.js','src/event-record-store.js','src/event-authority.js','src/events-per-tick-cohort.js','scripts/events-history-map.mjs','scripts/discovery-ledger-census.mjs','src/discovery-workflow.js','scripts/r2-snapshot-export.mjs','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs','scripts/identity-evidence-writer-production.mjs','migrations/0070_event_history_import.sql']);
export const WRITE_COMMANDS=Object.freeze(['listing','read','apply','record-conflict','record-exception','exceptions-apply']);
export const READ_COMMANDS=Object.freeze(['status','measure','decisions','parity','legacy-link','readiness','pins','tail-inventory','fetch-removal-queue','ledger-census']);
// `final` is the H-3 fenced pass of the C2 window: it is accepted by the argument gates like the others (same pin, GO and write gates) but EXECUTES only while the temporary write admission is installed, CLOSED and drained (zero unresolved registrations).
export const LISTING_KINDS=Object.freeze(['baseline','verification','final']);
// Per-invocation bounds (a measurement-scale control, not a product cap: resumable sweeps continue past them). Defaults are the plan's; the hard caps refuse larger asks.
export const DEFAULT_MAX_ROWS=250,HARD_MAX_ROWS=1000,DEFAULT_PAGE_SIZE=200,HARD_PAGE_SIZE=500;
const R2_TIMEOUT_MS=30000,D1_TIMEOUT_MS=30000;
// ---- the TOTAL deadline of one listing, read or apply invocation (AIR-720 budget slice) ----------------------------------------------------------------
// Before this, those three commands were bounded only per request (30 s) and per row/page count, so the hard bound of one invocation was requests x 30 s (up to 250 rows x 30 s for one read). The window budget
// needs a bound that holds whatever the transport does. Two layers, because the D1 adapter turns ANY exception of a write request into `write_uncertain` (a refusal raised inside the fetch is indistinguishable
// from a lost response, and `trackProductionWrites` books `unknown` before the attempt):
//  (1) WRITE GATE, outside `trackProductionWrites`: a write call (`run`, `executeRendered`, `executeEntries`) is admitted only while time remains; after the deadline it is refused with a typed `command_deadline` stop BEFORE
//      the write is attempted, so `ctx.writeState` and the write-uncertainty latch are untouched: a refused write is a certain non-write. An admitted write is never refused or aborted by the fetch layer below
//      (it finishes under its own 30 s bound), so a write is never turned into an unknown outcome by this deadline.
//  (2) FETCH WRAPPER: every other request is refused before dispatch after the deadline (reads, describe, R2), and every R2 request is clamped to what is left. A D1 request that does not belong to an admitted write
//      is refused the same way; a read refused this way writes nothing.
// The hard bound of one invocation is therefore the deadline plus one admitted D1 write (30 s) or one R2/D1 read (30 s). A command that FINISHES after the deadline is not rejected: the bound is on dispatch, and its
// result is accepted as it was produced (the printed summary reports `deadline.elapsedMs`).
export const COMMAND_DEADLINE_DEFAULT_MS=10*60*1000,COMMAND_DEADLINE_HARD_MS=30*60*1000;
export function createCommandDeadline({deadlineMs=COMMAND_DEADLINE_DEFAULT_MS,now=Date.now}={}){
 const started=now();let refused=false,admitted=0;
 const remainingMs=()=>deadlineMs-(now()-started);
 const isD1=url=>/\/d1\/database\//.test(String(url?.url??url));
 const refuse=()=>{refused=true;throw new OperatorStop('command_deadline',3);};
 const wrapFetch=fetchImpl=>async(url,init={})=>{
  const remaining=remainingMs();
  // an admitted write is already past its gate: it is never refused here
  if(isD1(url)&&admitted>0)return fetchImpl(url,init);
  if(remaining<=0)refuse();
  return fetchImpl(url,isD1(url)?init:{...init,signal:AbortSignal.timeout(Math.max(1,Math.min(R2_TIMEOUT_MS,remaining)))});
 };
 const gate=adapter=>{
  const gated=method=>typeof adapter[method]!=='function'?undefined:async(...args)=>{
   if(remainingMs()<=0)refuse();
   admitted++;
   try{return await adapter[method](...args);}finally{admitted--;}
  };
  const out={...adapter};
  for(const method of ['run','executeRendered','executeEntries'])if(gated(method))out[method]=gated(method);
  return out;
 };
 // The deadline stop wins over the generic error a spent budget produces, but only for the refusal itself or a transport error of the command: a write-uncertain outcome, an OperatorStop with its own reason
 // and any error of another phase (a local output failure) keep their own meaning.
 const stopFor=(error,phase='command')=>{
  if(error instanceof OperatorStop&&error.reason==='command_deadline')return error;
  if(refused&&['binding_open','command'].includes(phase)&&!isWriteUncertain(error)&&!(error instanceof OperatorStop))return new OperatorStop('command_deadline',3);
  if(remainingMs()<=0&&['binding_open','command'].includes(phase)&&!isWriteUncertain(error)&&!(error instanceof OperatorStop))return new OperatorStop('command_deadline',3);
  return null;
 };
 return {wrapFetch,gate,stopFor,remainingMs,report:()=>({deadlineMs,elapsedMs:now()-started,refused})};
}

// ---- the PARITY-ONLY read guard (AIR-720) -------------------------------------------------------------------------------------------------------------
// `--parity` re-reads every retained manifest object from R2 and the matching D1 facts: thousands of read requests, bounded-concurrent by default, with, before this guard, zero retries and a generic `network`
// stop that named neither the transport nor the request class. For `--parity` ONLY the production wiring wraps the fetch under BOTH existing adapters (which keep their zero retries) with this
// guard, the single owner of retry: (1) every request is PROVEN read-only before dispatch (an R2 GET, a D1 describe, or one exactly-shaped single SELECT), so no retry can repeat a write;
// (2) one attempt counter per LOGICAL request covers the headers, the retryable status and the body consumption (the body is read inside the attempt, with the identical request), so
// nothing nests; (3) a global retry budget and a deadline are enforced exactly; (4) a D1 read whose accounting is missing, ambiguous or states a written row is terminal, never retried and
// never turned into rows; (5) authorization, a changed or missing object and every other status pass through untouched. No other command, no default and no write path changes.
export const PARITY_POLICY=Object.freeze({retries:3,backoffUnitMs:8,maxRetries:60,deadlineMs:90*60*1000,attemptTimeoutMs:30000});
// Default sized so the E4 nominal sequence can start at or before :32 on the dated 2,253-object corpus; the GO checkout may lower or raise C within the hard cap from the live retained count.
export const PARITY_CONCURRENCY_DEFAULT=8,PARITY_CONCURRENCY_MAX=16;
const PARITY_RETRYABLE_STATUS=new Set([429,500,502,503,504]);
const sleepMs=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// FAIL-CLOSED read-only proof: one SELECT whose only lexical forms outside single-quoted literals are plain tokens. A literal is parsed with `''` as its only escape. Comments (`--`, `/* */`),
// double-quoted, backtick and bracket identifiers, NUL, and a `;` anywhere but the very end are refused, so no hidden separator can survive the scan. Values rendered by the adapter are literals.
export function isSingleSelect(sql){
 if(typeof sql!=='string'||!/^\s*select\b/i.test(sql)||sql.includes('\0'))return false;
 let i=0;
 while(i<sql.length){
  const ch=sql[i];
  if(ch==="'"){
   i++;
   for(;;){
    if(i>=sql.length)return false;
    if(sql[i]==="'"){if(sql[i+1]==="'"){i+=2;continue;}i++;break;}
    i++;
   }
   continue;
  }
  if(ch==='"'||ch==='`'||ch==='['||(ch==='-'&&sql[i+1]==='-')||(ch==='/'&&sql[i+1]==='*'))return false;
  if(ch===';')return sql.slice(i+1).trim()==='';
  i++;
 }
 return true;
}
const D1_BASE=`/accounts/${PRODUCTION_ACCOUNT_ID}/d1/database/${PRODUCTION_DATABASE_ID}`;
export function createParityGuard({policy=PARITY_POLICY,now=Date.now,sleep=sleepMs}={}){
 const started=now();
 const blank=()=>({logical:0,attempts:0,retries:0,completed:0,failed:0,statusOutcomes:{}});
 const classes={r2_get:blank(),d1_read:blank(),d1_describe:blank()};
 const failureKinds={};
 let retriesUsed=0,terminal=null,last=null;
 const transportOf=cls=>cls.startsWith('r2')?'r2':'d1';
 // `writeUnknown` marks a terminal whose accounting is not proven zero: the stop is serialized with a conservative `unknown` write state and requires reconciliation, never `none`/`false`.
 const stopWith=(reason,exit,by,scope,{writeUnknown=false,observed=null}={})=>{
  // A proven write-unknown terminal is sticky: an overlapping ordinary stop never masks it. Other terminals keep the delivered overwrite so a later refusal still names its own reason.
  if(terminal?.writeUnknown&&!writeUnknown)return new OperatorStop(terminal.reason,terminal.exit);
  terminal={reason,exit,by,scope,writeUnknown,observed};
  return new OperatorStop(reason,exit);
 };
 const classify=(url,init)=>{
  const target=new URL(String(url));
  const method=String(init?.method||'GET').toUpperCase();
  if(target.hostname.endsWith('.r2.cloudflarestorage.com')){
   if(method!=='GET')throw stopWith('parity_not_read_only',3,'read_only_violation','terminal');
   return 'r2_get';
  }
  if(target.pathname.endsWith(D1_BASE)){
   if(method!=='GET')throw stopWith('parity_not_read_only',3,'read_only_violation','terminal');
   return 'd1_describe';
  }
  if(target.pathname.endsWith(D1_BASE+'/query')){
   let body=null;try{body=JSON.parse(init?.body);}catch{body=null;}
   // The two shapes the existing read adapters emit, and nothing else: exactly {sql} (one SELECT) or exactly {batch} (a non-empty list of exactly {sql} SELECTs). A body carrying both is ambiguous and refused.
   const keys=body&&typeof body==='object'&&!Array.isArray(body)?Object.keys(body):[];
   const single=keys.length===1&&keys[0]==='sql'&&isSingleSelect(body.sql);
   const batch=keys.length===1&&keys[0]==='batch'&&Array.isArray(body.batch)&&body.batch.length>0&&body.batch.every(item=>item&&typeof item==='object'&&!Array.isArray(item)&&Object.keys(item).length===1&&isSingleSelect(item.sql));
   if(method!=='POST'||!(single||batch))throw stopWith('parity_not_read_only',3,'read_only_violation','terminal');
   return 'd1_read';
  }
  throw stopWith('parity_request_not_allowed',3,'request_not_allowed','terminal');
 };
 const overDeadline=()=>now()-started>policy.deadlineMs;
 const deadlineStop=()=>stopWith('network',1,'deadline','global');
 // The accounting proof of one D1 read answer. Any statement of written rows is checked FIRST, even inside a response that also states `success:false`, so a contradictory answer cannot hide it;
 // every terminal outcome here leaves the write state UNKNOWN (the request was dispatched read-only, but the observed accounting does not prove zero writes) and is never retried.
 const accounting=(text,status)=>{
  const ambiguous=()=>stopWith('read_accounting',3,'invalid_accounting','terminal',{writeUnknown:true,observed:'missing_or_invalid'});
  let payload;try{payload=JSON.parse(text);}catch{if(status>=200&&status<300)throw ambiguous();return;}
  const results=Array.isArray(payload?.result)?payload.result:null;
  for(const item of results??[])if(item?.meta&&item.meta.rows_written!==undefined&&item.meta.rows_written!==0)throw stopWith('unexpected_write',3,'unexpected_rows_written','terminal',{writeUnknown:true,observed:'nonzero'});
  if(!(status>=200&&status<300)||payload?.success===false)return;
  if(!results)throw ambiguous();
  for(const item of results)if(item?.success!==true||!Number.isInteger(item?.meta?.rows_written))throw ambiguous();
 };
 const wrapFetch=fetchImpl=>async(url,init)=>{
  const cls=classify(url,init);
  const counters=classes[cls];
  counters.logical++;
  for(let attempt=0;;attempt++){
   if(terminal)throw new OperatorStop(terminal.reason,terminal.exit);
   if(overDeadline())throw deadlineStop();
   counters.attempts++;
   let kind=null,phase='headers',response=null,bytes=null;
   // The adapters create ONE AbortSignal.timeout per call, which a retry would reuse after it fired: every admitted attempt gets its own fresh bounded signal instead.
   const remaining=policy.deadlineMs-(now()-started);
   if(remaining<=0)throw deadlineStop();
   const attemptInit={...init,signal:AbortSignal.timeout(Math.max(1,Math.min(policy.attemptTimeoutMs,remaining)))};
   try{
    response=await fetchImpl(url,attemptInit);
    if(!response||typeof response.arrayBuffer!=='function')throw stopWith('guard_untyped_error',3,'untyped_error','terminal');
    const retryable=PARITY_RETRYABLE_STATUS.has(response.status),success=response.status>=200&&response.status<300;
    if(retryable&&cls!=='d1_read'){
     kind='http_'+response.status;phase='status';
     try{await response.body?.cancel();}catch{}
    }else if(success||cls==='d1_read'){
     // A D1 read body is inspected for stated written rows BEFORE its status decides anything (precedence: observed accounting over a retryable status, the deadline or a permanent status).
     phase='body';
     try{bytes=new Uint8Array(await response.arrayBuffer());}
     catch(error){
      if(error instanceof OperatorStop)throw error;
      // A retryable status with an unreadable diagnostic body is an ordinary transient failure; a conclusive permanent status is never made retryable by an unavailable body: stop, keep the status and the uncertainty.
      if(retryable){kind='http_'+response.status;phase='status';bytes=null;}
      else if(!success){last={transport:transportOf(cls),class:cls,kind:'permanent_status_unreadable_body',phase:'body',status:response.status};throw stopWith('read_accounting',3,'unreadable_permanent_body','terminal',{writeUnknown:true,observed:'unreadable'});}
      else throw error;
     }
     if(bytes&&retryable){accounting(new TextDecoder().decode(bytes),response.status);kind='http_'+response.status;phase='status';}
    }
   }catch(error){
    if(error instanceof OperatorStop)throw error;
    // Only a transport fault (fetch failure, timeout/abort, stream termination, a system error code) is retried; any other error is a defect, never repeated.
    if(!(error&&(error.name==='TypeError'||error.name==='TimeoutError'||error.name==='AbortError'||typeof error.code==='string')))throw stopWith('guard_untyped_error',3,'untyped_error','terminal');
    kind=error?.name==='TimeoutError'||error?.name==='AbortError'?'timeout':phase==='body'?'body_stream':'network';
   }
   if(!kind){
    if(cls==='d1_read')accounting(new TextDecoder().decode(bytes),response.status);
    // An overlapping sibling may have stopped the run while this read was in flight: its success is not accepted, and no further dispatch follows.
    if(terminal)throw new OperatorStop(terminal.reason,terminal.exit);
    if(overDeadline())throw deadlineStop();
    if(response.status>=200&&response.status<300){
     counters.completed++;
     return new Response([204,205].includes(response.status)?null:bytes,{status:response.status,statusText:response.statusText,headers:response.headers});
    }
    counters.statusOutcomes[response.status]=(counters.statusOutcomes[response.status]||0)+1;
    if(response.status===401||response.status===403)last={transport:transportOf(cls),class:cls,kind:'authorization',phase:'status',status:response.status};
    return bytes?new Response([204,205,304].includes(response.status)?null:bytes,{status:response.status,statusText:response.statusText,headers:response.headers}):response;
   }
   counters.failed++;failureKinds[kind]=(failureKinds[kind]||0)+1;
   last={transport:transportOf(cls),class:cls,kind,phase,status:response?.status??null};
   if(terminal)throw new OperatorStop(terminal.reason,terminal.exit);
   if(attempt>=policy.retries)throw stopWith('network',1,'request_attempts','request');
   // Shared retry budget: the check and the increment are synchronous, so overlapping retries cannot both take the last slot.
   if(retriesUsed>=policy.maxRetries)throw stopWith('network',1,'retry_budget','global');
   retriesUsed++;counters.retries++;
   // The backoff is part of the hard budget: a sleep that would cross the deadline is a deadline stop, never an overshoot.
   const backoff=100*2**attempt*policy.backoffUnitMs;
   if(backoff>=policy.deadlineMs-(now()-started))throw deadlineStop();
   await sleep(backoff);
  }
 };
 // The result of the command is accepted only if the promised deadline was kept (a request in flight when it expired is not accepted either).
 const assertWithinDeadline=()=>{if(overDeadline())throw deadlineStop();};
 const stopFor=error=>terminal?new OperatorStop(terminal.reason,terminal.exit):null;
 const writeUnknown=()=>Boolean(terminal?.writeUnknown);
 const report=(stopPhase=null)=>({transport:classes,failureKinds,retryBudget:{used:retriesUsed,max:policy.maxRetries,perRequest:policy.retries},objectsFullyRead:classes.r2_get.completed,elapsedMs:now()-started,deadlineMs:policy.deadlineMs,phase:classes.r2_get.attempts===0?'before_first_object_read':'corpus_read',stopPhase,stoppedBy:terminal?{by:terminal.by,scope:terminal.scope}:null,dispatchIntent:'read_only',observedAccounting:terminal?.observed??'zero_rows_written_on_every_completed_read',lastFailure:last});
 return {wrapFetch,assertWithinDeadline,stopFor,writeUnknown,report};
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
const COMMAND_FLAGS=Object.freeze({'--status':'status','--pins':'pins','--measure':'measure','--decisions':'decisions','--listing':'listing','--read':'read','--apply':'apply','--record-conflict':'record-conflict','--record-exception':'record-exception','--exceptions-apply':'exceptions-apply','--parity':'parity','--legacy-link':'legacy-link','--readiness':'readiness','--tail-inventory':'tail-inventory','--fetch-removal-queue':'fetch-removal-queue','--ledger-census':'ledger-census'});
const VALUE_FLAGS=Object.freeze({'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--go':'go','--kind':'kind','--max-rows':'maxRows','--max-pages':'maxPages','--page-size':'pageSize','--after':'after','--carry-file':'carryFile','--out-file':'outFile','--key':'key','--etag':'etag','--decision':'decision','--register-alias':'registerAlias','--approval-source':'approvalSource','--queue-file':'queueFile','--legacy-link-file':'legacyLinkFile','--parity-file':'parityFile','--baseline-file':'baselineFile','--tail-deadline-ms':'tailDeadlineMs','--parity-deadline-ms':'parityDeadlineMs','--parity-concurrency':'parityConcurrency','--deadline-ms':'deadlineMs'});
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
 args.maxPages=seen.maxPages===undefined||command==='tail-inventory'?null:boundedInt(seen.maxPages,null,1000,'max_pages');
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
 if(command==='tail-inventory'&&!seen.outFile)throw new OperatorStop('out_file_required',2);
 if((seen.baselineFile!==undefined||seen.tailDeadlineMs!==undefined)&&command!=='tail-inventory')throw usage();
 if(command==='tail-inventory'){
  // caller-LOWERABLE budgets with hard ceilings: the defaults are the command's own safety bounds, never the L3 window budget
  args.maxPages=boundedInt(seen.maxPages,TAIL_DEFAULT_PAGES,TAIL_HARD_PAGES,'max_pages');
  args.tailDeadlineMs=boundedInt(seen.tailDeadlineMs,TAIL_DEFAULT_DEADLINE_MS,TAIL_HARD_DEADLINE_MS,'tail_deadline_ms');
 }
 if(command==='fetch-removal-queue'&&!seen.outFile)throw new OperatorStop('out_file_required',2);
 if(seen.deadlineMs!==undefined&&!['listing','read','apply'].includes(command))throw usage();
 if(['listing','read','apply'].includes(command))args.deadlineMs=boundedInt(seen.deadlineMs,COMMAND_DEADLINE_DEFAULT_MS,COMMAND_DEADLINE_HARD_MS,'deadline_ms');
 if(seen.parityDeadlineMs!==undefined){
  if(command!=='parity')throw usage();
  // LOWER-ONLY: the delivered PARITY_POLICY.deadlineMs is the ceiling; the flag can only shorten the budget of one read-only run.
  args.parityDeadlineMs=boundedInt(seen.parityDeadlineMs,null,PARITY_POLICY.deadlineMs,'parity_deadline_ms');
 }
 if(seen.parityConcurrency!==undefined){
  if(command!=='parity')throw usage();
  args.parityConcurrency=boundedInt(seen.parityConcurrency,null,PARITY_CONCURRENCY_MAX,'parity_concurrency');
 }
 if(command==='parity')args.parityConcurrency=args.parityConcurrency??PARITY_CONCURRENCY_DEFAULT;
 if(command==='legacy-link'&&!seen.queueFile)throw new OperatorStop('queue_file_required',2);
 if(command==='readiness'&&(!seen.legacyLinkFile||!seen.parityFile))throw new OperatorStop('readiness_files_required',2);
 if(!['read','apply'].includes(command)&&(seen.after!==undefined||seen.carryFile!==undefined))throw usage();
 if(seen.maxRows!==undefined&&!['read','apply'].includes(command))throw usage();
 if(seen.pageSize!==undefined&&!['read','apply'].includes(command))throw usage();
 if(seen.maxPages!==undefined&&command!=='listing'&&command!=='tail-inventory')throw usage();
 return args;
}

// ---- the commands over an injected binding/source (the only logic; production wiring below only hands these in) ----
const byKind=list=>{
 const out={};
 for(const item of list)out[item.kind||item.reason||'unknown']=(out[item.kind||item.reason||'unknown']||0)+1;
 return out;
};
// ---- the read-only TAIL INVENTORY (AIR-720) --------------------------------------------------------------------------------------------------------
// The post-switch tail check is NOT a verification import pass (that is a write command and refuses after the switch). This is a genuinely read-only listing of BOTH legacy prefixes
// (`events/items/` and `events/pub/`): a strict, zero-retry R2 list under an enforceable BUDGET (a total page cap across both prefixes and a total deadline that also clamps the last request; reaching
// either is a terminal `tail_listing_incomplete` refusal, never a partial answer and never a retry), explicit completeness, and a deterministic digest per prefix over an unambiguous canonical encoding.
// Captured once before the switch under the accepted final fenced pass and run again after it with `--baseline-file`, it reports whether any legacy key was added, removed or changed under either prefix.
// It is EVIDENCE of a key/etag/size difference, never proof of quiescence (the carrier and the positive drain are the fence). It touches no D1 table and no import manifest. The defaults below are the
// command's own safety bounds and are explicitly NOT the L3 window budget: the E4 plan passes lower values derived from its own end-to-end clock.
export const TAIL_PREFIXES=Object.freeze(['events/items/','events/pub/']);
export const TAIL_DEFAULT_PAGES=100,TAIL_HARD_PAGES=5000,TAIL_DEFAULT_DEADLINE_MS=10*60*1000,TAIL_HARD_DEADLINE_MS=30*60*1000;
export const TAIL_MAX_ENTRIES=1000000,TAIL_MAX_KEY=1024,TAIL_MAX_ETAG=512,TAIL_MAX_BASELINE_BYTES=256*1024*1024;
const tailPlain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const tailLine=([key,etag,size])=>JSON.stringify([key,etag,size])+'\n';
const tailDigest=entries=>{const digest=createHash('sha256');for(const entry of entries)digest.update(tailLine(entry));return digest.digest('hex');};
export function createTailBudget({maxPages=TAIL_DEFAULT_PAGES,deadlineMs=TAIL_DEFAULT_DEADLINE_MS,now=Date.now}={}){
 const started=now();let pages=0;
 return {maxPages,deadlineMs,
  pagesUsed:()=>pages,
  remainingMs:()=>deadlineMs-(now()-started),
  expired(){return this.remainingMs()<=0;},
  takePage(){if(pages>=maxPages||this.expired())throw new OperatorStop('tail_listing_incomplete',3);pages++;},
  elapsedMs:()=>now()-started};
}
// The R2 transport of this command only: every request gets a fresh signal clamped to the REMAINING budget (the last request cannot outlive the deadline) and nothing is dispatched after it.
export function createTailDeadlineFetch(fetchImpl,budget,attemptTimeoutMs=R2_TIMEOUT_MS){
 return async(url,init={})=>{
  const remaining=budget.remainingMs();
  if(remaining<=0)throw new OperatorStop('tail_listing_incomplete',3);
  return fetchImpl(url,{...init,signal:AbortSignal.timeout(Math.max(1,Math.min(attemptTimeoutMs,remaining)))});
 };
}
export async function listPrefixInventory(client,prefix,budget=createTailBudget()){
 const entries=[];let cursor=null,pages=0,previous=null,bytes=0;const cursors=new Set();
 for(;;){
  budget.takePage();pages++;
  let page;
  try{page=await client.list(cursor,prefix);}
  catch(error){
   // a request that the clamped deadline aborted is the terminal incomplete refusal, not a generic network stop
   if(budget.expired())throw new OperatorStop('tail_listing_incomplete',3);
   throw error;
  }
  // A page that came back (or was processed) after the deadline is not accepted: the budget is checked after EVERY response, not only before the next request.
  if(budget.expired())throw new OperatorStop('tail_listing_incomplete',3);
  if(!page||!Array.isArray(page.objects)||typeof page.truncated!=='boolean')throw new OperatorStop('tail_listing_invalid',3);
  for(const object of page.objects){
   if(typeof object?.key!=='string'||object.key.length>TAIL_MAX_KEY||!object.key.startsWith(prefix)||typeof object.etag!=='string'||!object.etag||object.etag.length>TAIL_MAX_ETAG||!Number.isSafeInteger(object.size)||object.size<0)throw new OperatorStop('tail_listing_invalid',3);
   if(previous!==null&&object.key<=previous)throw new OperatorStop('tail_listing_order',3);
   if(entries.length>=TAIL_MAX_ENTRIES)throw new OperatorStop('tail_listing_incomplete',3);
   previous=object.key;entries.push([object.key,object.etag,object.size]);bytes+=object.size;
   // an aggregate the validator itself would reject is never emitted
   if(!Number.isSafeInteger(bytes))throw new OperatorStop('tail_listing_invalid',3);
  }
  if(!page.truncated)break;
  if(typeof page.nextCursor!=='string'||!page.nextCursor||cursors.has(page.nextCursor))throw new OperatorStop('tail_listing_incomplete',3);
  cursors.add(page.nextCursor);cursor=page.nextCursor;
 }
 return {prefix,complete:true,pages,count:entries.length,bytes,sha256:tailDigest(entries),entries};
}
// STRICT baseline validation: the file is hostile input until proven. Exact shape, only the two prefixes, every tuple exactly [key,etag,size], keys within their prefix and STRICTLY increasing (so unique),
// typed non-empty bounded etag, safe integer size, an explicit boolean `complete:true`, and `pages`, `count`, `bytes` consistent with the entries; the digest is recomputed over the canonical encoding.
function validateBaseline(baseline){
 const bad=()=>new OperatorStop('tail_baseline_invalid',2);
 if(!tailPlain(baseline)||baseline.command!=='tail-inventory'||!tailPlain(baseline.detail)||baseline.detail.differences!==undefined||!tailPlain(baseline.detail.prefixes))throw bad();
 const keys=Object.keys(baseline.detail.prefixes);
 if(keys.length!==TAIL_PREFIXES.length||!TAIL_PREFIXES.every(prefix=>keys.includes(prefix)))throw bad();
 const byPrefix=new Map();
 for(const prefix of TAIL_PREFIXES){
  const item=baseline.detail.prefixes[prefix];
  if(!tailPlain(item)||item.prefix!==prefix||item.complete!==true||!Array.isArray(item.entries)||item.entries.length>TAIL_MAX_ENTRIES)throw bad();
  if(!Number.isSafeInteger(item.pages)||item.pages<1||!Number.isSafeInteger(item.count)||item.count!==item.entries.length||!Number.isSafeInteger(item.bytes)||item.bytes<0)throw bad();
  let previous=null,bytes=0;
  for(const entry of item.entries){
   if(!Array.isArray(entry)||entry.length!==3||typeof entry[0]!=='string'||entry[0].length>TAIL_MAX_KEY||!entry[0].startsWith(prefix)||typeof entry[1]!=='string'||!entry[1]||entry[1].length>TAIL_MAX_ETAG||!Number.isSafeInteger(entry[2])||entry[2]<0)throw bad();
   if(previous!==null&&entry[0]<=previous)throw bad();
   previous=entry[0];bytes+=entry[2];
  }
  if(bytes!==item.bytes||typeof item.sha256!=='string'||tailDigest(item.entries)!==item.sha256)throw bad();
  byPrefix.set(prefix,item);
 }
 return byPrefix;
}
export async function tailInventory({client,baseline=null,now=()=>new Date(),budget=null}={}){
 if(!client||typeof client.list!=='function')throw new OperatorStop('tail_inventory_wiring',3);
 const baselineBy=baseline?validateBaseline(baseline):null;
 const spend=budget??createTailBudget();
 const prefixes={},compare={};
 for(const prefix of TAIL_PREFIXES){
  const current=await listPrefixInventory(client,prefix,spend);
  prefixes[prefix]=current;
  if(baselineBy){
   const old=new Map(baselineBy.get(prefix).entries.map(([key,etag,size])=>[key,[etag,size]]));
   const seen=new Set(),added=[],changed=[];
   for(const [key,etag,size] of current.entries){
    seen.add(key);
    const before=old.get(key);
    if(!before)added.push(key);else if(before[0]!==etag||before[1]!==size)changed.push(key);
   }
   const removed=[...old.keys()].filter(key=>!seen.has(key));
   compare[prefix]={added,removed,changed};
  }
 }
 // Digest and comparison spend the same budget: a complete answer that was only finished after the deadline is not accepted.
 if(spend.expired())throw new OperatorStop('tail_listing_incomplete',3);
 const summary={command:'tail-inventory',capturedAt:now().toISOString(),budget:{maxPages:spend.maxPages,pagesUsed:spend.pagesUsed(),deadlineMs:spend.deadlineMs,elapsedMs:spend.elapsedMs()},prefixes:Object.fromEntries(TAIL_PREFIXES.map(prefix=>[prefix,{complete:true,pages:prefixes[prefix].pages,count:prefixes[prefix].count,bytes:prefixes[prefix].bytes,sha256:prefixes[prefix].sha256}]))};
 if(baselineBy){
  summary.comparedToBaseline={baselineSha256:Object.fromEntries(TAIL_PREFIXES.map(prefix=>[prefix,baselineBy.get(prefix).sha256])),added:Object.fromEntries(TAIL_PREFIXES.map(prefix=>[prefix,compare[prefix].added.length])),removed:Object.fromEntries(TAIL_PREFIXES.map(prefix=>[prefix,compare[prefix].removed.length])),changed:Object.fromEntries(TAIL_PREFIXES.map(prefix=>[prefix,compare[prefix].changed.length]))};
  summary.ok=TAIL_PREFIXES.every(prefix=>compare[prefix].added.length===0&&compare[prefix].removed.length===0&&compare[prefix].changed.length===0);
 }
 return {summary,detail:{prefixes,...(baselineBy?{differences:compare}:{})}};
}
// ---- G3: the fixed-key, read-only removal-queue fetch (AIR-720) -------------------------------------------------------------------------------------
// The legacy removal-link obligation needs the removal queue `enrichment/removal-rating-lookups.json`. Its AUTHORITY is the Ratings domain (ADR 0084, ADR 0162; src/ratings-d1.js): once
// the Ratings domain authority marker is mode `d1` with cutover `open` the document is the D1-owned `ratings_document` row, an R2 copy is retired and stale, a HELD or broken marker is not authority and is
// never a reason to read R2. So this command is SELECT-only over the production D1 binding and has NO R2 path at all: it reuses the library's own marker reader (`readRatingsAuthority`) and reads the parts itself in one bounded SELECT (contiguous
// parts, one etag, the etag is the SHA-256 of the exact text, parseable JSON) after a bounded size pre-check, and refuses on any state it cannot positively establish. If the Personal removal slice (stage B)
// has a recorded flip the queue is relational and this document is not the evidence: stop. The authority is pinned before the read and re-verified after it, and the result carries both for the final E4 check.
export const REMOVAL_QUEUE_KEY='enrichment/removal-rating-lookups.json';
export const REMOVAL_QUEUE_MAX_BYTES=16*1024*1024,REMOVAL_QUEUE_MAX_FILMS=100000,REMOVAL_QUEUE_PART_BYTES=60000;
const REMOVAL_QUEUE_ID=/^[a-zA-Z0-9_-]{1,80}$/;
const plainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
async function removalQueueStageB(env){
 let table,stage=[];
 try{
  table=(await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='personal_stage'").bind().all()).results??[];
  if(table.length>0)stage=(await env.DB.prepare("SELECT stage,flip_generation FROM personal_stage WHERE stage='B'").bind().all()).results??[];
 }catch{throw new OperatorStop('removal_queue_authority_unreadable',3);}
 if(stage.some(row=>row.flip_generation!==null&&row.flip_generation!==undefined))throw new OperatorStop('removal_queue_authority_moved',3);
}
async function removalQueueAuthority(env){
 let authority;
 // RATINGS_DB_REQUIRED=on is the production setting: an uninstalled or partly installed domain, a marker left in mode r2 and every unreadable state fail closed here, never to R2.
 try{authority=await readRatingsAuthority(env.DB,{RATINGS_DB_REQUIRED:'on'});}
 catch{throw new OperatorStop('removal_queue_authority_unreadable',3);}
 if(authority.tables!==true)throw new OperatorStop('removal_queue_authority_unreadable',3);
 if(authority.ready!==true)throw new OperatorStop('removal_queue_authority_not_open',3);
 return authority;
}
const REMOVAL_QUEUE_MAX_PARTS=Math.ceil(REMOVAL_QUEUE_MAX_BYTES/REMOVAL_QUEUE_PART_BYTES)+1;
const REMOVAL_QUEUE_STATES=new Set(['pending','rated','expired','gave_up','not_rated','conflict','not_found']);
const SHA256_HEX=/^[0-9a-f]{64}$/;
const safeCount=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
// One aggregate row, exactly: a missing row, a non-integer / negative / non-finite count, an empty or non-digest etag are an unreadable authority, never a default of zero.
async function removalQueueParts(env){
 let rows;
 try{rows=(await env.DB.prepare("SELECT count(*) AS parts, COALESCE(SUM(length(CAST(body AS BLOB))),0) AS bytes, MIN(etag) AS lo, MAX(etag) AS hi FROM ratings_document WHERE key=?").bind(REMOVAL_QUEUE_KEY).all()).results;}
 catch{throw new OperatorStop('removal_queue_authority_unreadable',3);}
 const row=Array.isArray(rows)&&rows.length===1?rows[0]:null;
 if(!row||!safeCount(row.parts)||!safeCount(row.bytes))throw new OperatorStop('removal_queue_authority_unreadable',3);
 if(row.parts===0)return {parts:0,bytes:0,etag:null,uniform:true};
 if(typeof row.lo!=='string'||!SHA256_HEX.test(row.lo)||row.lo!==row.hi)throw new OperatorStop('removal_queue_authority_unreadable',3);
 return {parts:row.parts,bytes:row.bytes,etag:row.lo,uniform:true};
}
// The payload read is itself bounded: the size ceiling and the part ceiling are in the SELECT (a document that grew past them between the pre-check and this read returns NO rows, which is a change, never an unbounded transfer).
async function removalQueueRead(env,meta){
 let rows;
 try{rows=(await env.DB.prepare("SELECT part, body, etag FROM ratings_document WHERE key=? AND (SELECT COALESCE(SUM(length(CAST(body AS BLOB))),0) FROM ratings_document WHERE key=?)<=? AND (SELECT count(*) FROM ratings_document WHERE key=?)<=? ORDER BY part LIMIT ?").bind(REMOVAL_QUEUE_KEY,REMOVAL_QUEUE_KEY,REMOVAL_QUEUE_MAX_BYTES,REMOVAL_QUEUE_KEY,REMOVAL_QUEUE_MAX_PARTS,REMOVAL_QUEUE_MAX_PARTS).all()).results;}
 catch{throw new OperatorStop('removal_queue_authority_unreadable',3);}
 if(!Array.isArray(rows)||rows.length===0)throw new OperatorStop('removal_queue_changed',3);
 if(rows.some((row,index)=>Number(row?.part)!==index||typeof row.body!=='string'||typeof row.etag!=='string'||row.etag!==rows[0].etag))throw new OperatorStop('removal_queue_authority_unreadable',3);
 const text=rows.map(row=>row.body).join('');
 if(sha256(text)!==rows[0].etag)throw new OperatorStop('removal_queue_authority_unreadable',3);
 const fence={parts:rows.length,etag:rows[0].etag,bytes:Buffer.byteLength(text,'utf8')};
 // the read must be exactly the document the pre-check measured
 if(fence.parts!==meta.parts||fence.etag!==meta.etag||fence.bytes!==meta.bytes)throw new OperatorStop('removal_queue_changed',3);
 let value;
 try{value=JSON.parse(text);}catch{throw new OperatorStop('removal_queue_authority_unreadable',3);}
 return {value,fence};
}
// The candidate-critical fields are validated against the writer's shape (src/enrichment.js): a malformed entry that could be (or hide) a legacy-link candidate is a STOP, never silently filtered.
function validateRemovalQueue(doc){
 const invalid=()=>new OperatorStop('removal_queue_invalid',3);
 if(!plainObject(doc)||doc.schemaVersion!==2||!plainObject(doc.films))throw invalid();
 if(doc.legacyLink!==undefined&&!(plainObject(doc.legacyLink)&&Array.isArray(doc.legacyLink.ids)))throw invalid();
 const ids=Object.keys(doc.films);
 if(ids.length>REMOVAL_QUEUE_MAX_FILMS)throw new OperatorStop('removal_queue_too_large',3);
 let candidates=0;
 for(const id of ids){
  const entry=doc.films[id];
  if(!REMOVAL_QUEUE_ID.test(id)||!plainObject(entry)||!REMOVAL_QUEUE_STATES.has(entry.state))throw invalid();
  if(entry.legacy!==undefined&&typeof entry.legacy!=='boolean')throw invalid();
  if(entry.legacyLink!==undefined&&!(plainObject(entry.legacyLink)&&typeof entry.legacyLink.done==='boolean'))throw invalid();
  if(entry.refs!==undefined&&!Array.isArray(entry.refs))throw invalid();
  if(entry.legacy===true&&entry.state==='rated'){
   const rating=entry.rating;
   if(typeof rating!=='number'||!Number.isFinite(rating)||rating<.5||rating>5||rating*2%1!==0)throw invalid();
  }
  if(legacyLinkCandidate(entry))candidates++;
 }
 return {films:ids.length,candidates};
}
export async function fetchRemovalQueue({env,now=()=>new Date()}={}){
 if(!env?.DB)throw new OperatorStop('removal_queue_wiring',3);
 await removalQueueStageB(env);
 const before=await removalQueueAuthority(env);
 const meta=await removalQueueParts(env);
 if(meta.parts===0)throw new OperatorStop('removal_queue_absent',3);
 if(meta.bytes>REMOVAL_QUEUE_MAX_BYTES||meta.parts>REMOVAL_QUEUE_MAX_PARTS)throw new OperatorStop('removal_queue_too_large',3);
 const observed=await removalQueueRead(env,meta);
 // The same marker state (mode, cutover AND generation), the same parts, etag and bytes AFTER the read: a write during the read (a generation bump, a same-size rewrite, a hold, a flip, a stage-B flip) refuses.
 await removalQueueStageB(env);
 const after=await removalQueueAuthority(env);
 const meta2=await removalQueueParts(env);
 if(after.mode!==before.mode||after.cutover!==before.cutover||!safeCount(before.generation)||after.generation!==before.generation)throw new OperatorStop('removal_queue_changed',3);
 if(meta2.parts!==meta.parts||meta2.etag!==meta.etag||meta2.bytes!==meta.bytes||meta2.parts!==observed.fence.parts||meta2.etag!==observed.fence.etag||meta2.bytes!==observed.fence.bytes)throw new OperatorStop('removal_queue_changed',3);
 const {films,candidates}=validateRemovalQueue(observed.value);
 const summary={command:'fetch-removal-queue',key:REMOVAL_QUEUE_KEY,source:'d1_ratings_document',authority:{mode:after.mode,cutover:after.cutover,generationBefore:before.generation,generationAfter:after.generation,stageBFlipped:false},documentSha256:observed.fence.etag,parts:observed.fence.parts,bytes:observed.fence.bytes,fetchedAt:now().toISOString(),schemaVersion:observed.value.schemaVersion,films,legacyLinkCandidates:candidates,identityVerifiedAfterRead:true};
 return {summary,detail:observed.value};
}
export async function executeImportCommand({args,env,source,queue=null,carry=null,legacyLink=null,parity=null,baseline=null,budget=null}={}){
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
   const full=await verifyParity(env,source,{concurrency:args.parityConcurrency??PARITY_CONCURRENCY_DEFAULT});
   const summary={command,ok:full.ok,pass:full.pass,checked:full.checked,mismatchCount:full.mismatches.length,mismatchesByKind:byKind(full.mismatches),order:full.order};
   return {summary,detail:full};
  }
  case 'tail-inventory':return tailInventory({client:source,baseline,budget});
  case 'ledger-census':return ledgerCensus({client:source});
  case 'fetch-removal-queue':return fetchRemovalQueue({env});
  case 'legacy-link':{
   const full=await legacyLinkDisposition(env,queue);
   const summary={command,candidates:full.candidates,noMatch:full.noMatch,match:full.match,settled:full.settled};
   return {summary,detail:full};
  }
  case 'readiness':{
   const full=await switchReadiness(env,{legacyLink,parity,requireClosure:true});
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
function unwrapBaseline(file){
 // proportionate input bound BEFORE the file is read or parsed
 try{if(fs.statSync(file).size>TAIL_MAX_BASELINE_BYTES)throw new OperatorStop('tail_baseline_invalid',2);}
 catch(error){if(error instanceof OperatorStop)throw error;throw new OperatorStop('input_file_unreadable',2);}
 return unwrapWhole(file);
}
function unwrapWhole(file){
 let parsed;
 try{parsed=JSON.parse(fs.readFileSync(file,'utf8'));}
 catch{throw new OperatorStop('input_file_unreadable',2);}
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new OperatorStop('input_file_unreadable',2);
 return parsed;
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
export function openProductionBinding(env,fetchImpl,ctx,writeGate=null){
 const target=productionTarget(env);
 const tracked=trackProductionWrites(latchWriteUncertain(createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(fetchImpl),retries:0,timeoutMs:D1_TIMEOUT_MS})),ctx);
 // the optional write gate sits OUTSIDE the tracker: a write refused at the gate never reaches `trackProductionWrites`, so it books no write state
 const adapter=writeGate?writeGate.gate(tracked):tracked;
 return {adapter,target,async binding(){
  const described=await adapter.describe();
  if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
  return exactBinding(createPublishedBinding(adapter,{boundStatements:BOUND_STATEMENTS}),adapter);
 }};
}
function openProductionSource(env,fetchImpl,command=null){
 const credentials=readCredentials(env);
 if(credentials.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
 if(credentials.bucket!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('bucket_identity',3);
  const client=createReadOnlyClient({credentials,fetchImpl,strictListing:true,retries:0,timeoutMs:R2_TIMEOUT_MS});
 return command==='tail-inventory'||command==='ledger-census'?client:r2Source(client);
}
export async function runEventsHistoryImportProduction({argv=process.argv.slice(2),env=process.env,fetchImpl=globalThis.fetch,tailNow=Date.now,binding=null,source=null,out=text=>process.stdout.write(text+'\n'),parityPolicy=PARITY_POLICY,parityNow=Date.now,paritySleep=sleepMs,commandNow=Date.now}={}){
 const args=parseArgs(argv);
 const needsBinding=['status','decisions','listing','read','apply','record-conflict','record-exception','exceptions-apply','parity','legacy-link','readiness','fetch-removal-queue'].includes(args.command);
 const needsSource=['measure','listing','read','apply','parity','tail-inventory','ledger-census'].includes(args.command);
 const ctx={writeState:'none'};
 // `--parity` only: bounded read retry, a read-only proof for every request, a retry budget and a deadline, and sanitized diagnostics. Every other command keeps zero retries.
 const guard=args.command==='parity'?createParityGuard({policy:args.parityDeadlineMs?{...parityPolicy,deadlineMs:Math.min(parityPolicy.deadlineMs,args.parityDeadlineMs)}:parityPolicy,now:parityNow,sleep:ms=>paritySleep(ms)}):null;
 // `--tail-inventory` only: the budget (total pages, total deadline) and the R2 transport that clamps every request to what is left of it.
 const tailBudget=args.command==='tail-inventory'?createTailBudget({maxPages:args.maxPages,deadlineMs:args.tailDeadlineMs,now:tailNow}):null;
 const commandDeadline=['listing','read','apply'].includes(args.command)?createCommandDeadline({deadlineMs:args.deadlineMs,now:commandNow}):null;
 const wireFetch=guard?guard.wrapFetch(fetchImpl):tailBudget?createTailDeadlineFetch(fetchImpl,tailBudget):commandDeadline?commandDeadline.wrapFetch(fetchImpl):fetchImpl;
 // A stop raised INSIDE the guarded transport (budget, deadline, accounting, read-only proof) is masked by the adapters as `network`: the guard's own terminal stop wins.
 const stopOf=(error,phase)=>{
  const stop=(guard&&guard.stopFor(error))||(commandDeadline&&commandDeadline.stopFor(error,phase))||stopFor(error);
  // A read whose accounting is not proven zero is never reported as a zero-write run: conservative `unknown` write state, authoritative reconciliation required, no retry.
  if(guard&&guard.writeUnknown()){ctx.writeState='unknown';stop.details={...stop.details,writeState:'unknown',writes:null,reconciliationRequired:true};}
  if(guard)stop.details={...stop.details,diagnostics:guard.report(phase)};
  return stop;
 };
 let resolvedBinding=binding,resolvedSource=source;
 try{
  if(needsBinding&&!resolvedBinding){
   const opened=openProductionBinding(env,wireFetch,ctx,commandDeadline);
   resolvedBinding={DB:await opened.binding()};
  }
  if(needsSource&&!resolvedSource){
   resolvedSource=openProductionSource(env,wireFetch,args.command);
  }
 }catch(error){
  throw stopOf(error,'binding_open');
 }
 const carry=args.carryFile?unwrapResultFile(args.carryFile):null;
 const queue=args.command==='legacy-link'?readJsonFile(args.queueFile):null;
 const legacyLink=args.command==='readiness'?unwrapResultFile(args.legacyLinkFile):null;
 const parity=args.command==='readiness'?unwrapResultFile(args.parityFile):null;
 const baseline=args.command==='tail-inventory'&&args.baselineFile?unwrapBaseline(args.baselineFile):null;
 let outcome;
 try{
  outcome=await executeImportCommand({args,env:resolvedBinding?{DB:resolvedBinding.DB??resolvedBinding}:null,source:resolvedSource,queue,carry,legacyLink,parity,baseline,budget:tailBudget});
 }catch(error){
  const stop=stopOf(error,'command');
  if(ctx.writeState!=='none')stop.details={...stop.details,writeState:ctx.writeState,writes:ctx.writeState==='committed'?true:null};
  throw stop;
 }
 // The promised deadline is enforced before any evidence is accepted or written.
 if(guard){try{guard.assertWithinDeadline();}catch(error){throw stopOf(error,'result_acceptance');}}
 // The same for the tail inventory: no evidence is accepted or written once its deadline has passed. The synchronous serialization and file write that follow are bounded local output outside this clock.
 if(tailBudget&&tailBudget.expired())throw stopOf(new OperatorStop('tail_listing_incomplete',3),'result_acceptance');
 const {summary,detail}=outcome;
 if(args.outFile){
  // A local evidence-file failure after a committed operation is not "no write": preserve the actual writeState on the stop.
  try{fs.writeFileSync(args.outFile,JSON.stringify({command:args.command,summary,detail},null,1)+'\n',args.command==='tail-inventory'||args.command==='fetch-removal-queue'?{flag:'wx',mode:0o600}:undefined);}
  catch(error){
   const stop=stopOf(error,'local_output');
   if(ctx.writeState!=='none')stop.details={...stop.details,writeState:ctx.writeState,writes:ctx.writeState==='committed'?true:null};
   throw stop;
  }
 }
 // The parity DIAGNOSTICS accompany the printed summary only: the --out-file detail that `--readiness` consumes is unchanged.
 out(JSON.stringify(guard?{...summary,diagnostics:guard.report()}:commandDeadline?{...summary,deadline:commandDeadline.report()}:summary,null,1));
 return summary;
}
// The CLI stop report: `writes` is three-valued (true committed, null unknown, false no write) and an explicit null is never rounded to false.
export const stopReport=stop=>({reason:stop.reason,writeState:stop.details?.writeState??'none',writes:stop.details&&Object.prototype.hasOwnProperty.call(stop.details,'writes')?stop.details.writes:false,...(stop.details?.reconciliationRequired?{reconciliationRequired:true}:{}),...(stop.details?.diagnostics?{diagnostics:stop.details.diagnostics}:{})});
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 runEventsHistoryImportProduction().catch(error=>{
  const stop=stopFor(error);
  process.stdout.write(JSON.stringify(stopReport(stop),null,1)+'\n');
  process.exitCode=stop.exit||3;
 });
}
