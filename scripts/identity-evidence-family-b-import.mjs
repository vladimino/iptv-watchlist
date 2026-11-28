#!/usr/bin/env node
// AIR-622: the production IMPORT RUNNER of Identity Evidence family (b), a thin driver of the reviewed ER operators (`src/identity-evidence-import.js`: `loadAndSealManifest`, `importRun`,
// `readImportRun`, `readImportReport`) over the D1 REST adapter. It is DORMANT: running `apply` against production needs the owner's decision naming the exact manifest SHA-256 and an L3 GO,
// both Discovery writers `on` (live readback), ECM and ERM. `check` and `readback` only read.
//
//   node scripts/identity-evidence-family-b-import.mjs check|apply|readback --manifest <private file> --digest <sha256> [--owner <token>] [--max-chunks <n>]
//
// What it adds to the ER operators, and nothing else:
//   - the manifest is a private file outside the repository of kind `family_b_import_manifest` (what the dry run wrote for a `manifest_candidate`); the digest is recomputed from the manifest and
//     must equal the file's own digest AND the digest named on the command line (the owner's GO), the family must be `b`; the run id is the manifest's;
//   - the target is pinned to the production account and database (identity read back before any statement);
//   - a WRITE ALLOWLIST at the transport: only `apply` may write, and only the statements the ER operators emit (`INSERT` into `film_identity_evidence` and the seven `identity_evidence_import_*`
//     tables, `UPDATE identity_evidence_import_run`); anything else (another table, DDL, a pragma, a multi-statement text) is refused BEFORE a request. A write is never retried;
//   - strict reads (exactly one successful statement result with a rows array): a malformed answer is an error, never an empty table;
//   - `check` states the PRECONDITIONS of `apply`, fail closed: the import schema is ready, the Discovery authority is `d1`/`open`, BOTH live writers (`discovery_decision`, `discovery_owner`) are
//     `on`, and the cohort has no GAP: when a writer's live coverage begins (`coverage_from`) after the manifest's `cohortAt`, the history rows written in between would be in neither the manifest
//     nor the live evidence, so any such row refuses `apply`; `apply` runs the same check first and refuses on any failed precondition.
// STOP AND RESUME. `apply` is idempotent for one digest: the load skips staged chunks, a sealed run is not re-sealed and `importRun` resumes after the last receipted chunk under the lease (an
// expired lease is taken over by a new attempt). A `source_moved`, `collision`, `r2_moved` or `staging_mismatch` stop is TERMINAL (exit 2): the owner re-runs the dry run (a new cohort and
// digest) and gives a new GO. `--max-chunks` bounds one invocation; run `apply` again to continue.
// The printed report holds counts, states and the digest only. Exit code 0: done (`complete`) or check passed; 1: not done (check failed, or a bounded invocation that left chunks); 2: refused, failed or stopped.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createD1Adapter,D1Error,renderSql} from './d1-backfill.mjs';
import {productionTarget,OperatorStop,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,STATEMENT_BYTES,BATCH_STATEMENTS,BATCH_BYTES} from './published-epg-production.mjs';
import {ControlledError,UsageError,controlled,describeError} from './letterboxd-claim-cohort-preflight-production.mjs';
import * as ER from '../src/identity-evidence-import.js';
import {readWriter} from '../src/identity-evidence-writer.js';
import {FAMILY} from '../src/identity-evidence-family-b.js';

const HEX64=/^[0-9a-f]{64}$/;
const OWNER_TOKEN=/^[\x21-\x7e]{1,200}$/;
const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const MODES=Object.freeze(['check','apply','readback']);
export const LIVE_WRITERS=Object.freeze(['discovery_decision','discovery_owner']);

// No argument is ever echoed (an unknown option or a bad value may carry private text).
export function parseArgs(argv){
 const out={mode:null,manifest:null,digest:null,owner:null,maxChunks:null};
 const mode=argv[2];
 if(!MODES.includes(mode))throw new UsageError('usage: check|apply|readback');
 out.mode=mode;
 for(let i=3;i<argv.length;i++){
  const flag=argv[i],value=argv[i+1];
  if(flag==='--manifest'){if(!value||value.startsWith('--'))throw new UsageError('usage: --manifest needs a path');out.manifest=value;i++;}
  else if(flag==='--digest'){if(value===undefined||!HEX64.test(value))throw new UsageError('usage: --digest needs a 64-hex sha256');out.digest=value;i++;}
  else if(flag==='--owner'){if(value===undefined||!OWNER_TOKEN.test(value))throw new UsageError('usage: --owner needs a token of 1 to 200 printable characters');out.owner=value;i++;}
  else if(flag==='--max-chunks'){const n=Number(value);if(value===undefined||!Number.isSafeInteger(n)||n<1||n>1000)throw new UsageError('usage: --max-chunks needs an integer from 1 to 1000');out.maxChunks=n;i++;}
  else throw new UsageError('usage: unknown option');
 }
 if(!out.manifest)throw new UsageError('usage: --manifest <private file outside the repository> is required');
 if(!out.digest)throw new UsageError('usage: --digest <the sha256 the owner decision names> is required');
 if(mode==='apply'&&!out.owner)throw new UsageError('usage: apply needs --owner');
 if(mode!=='apply'&&(out.owner||out.maxChunks))throw new UsageError('usage: --owner and --max-chunks belong to apply only');
 return out;
}

// The manifest file: an existing regular file outside the repository whose digest is recomputed and must equal the owner's.
export async function readManifest(file,digest){
 const resolved=path.resolve(file);
 let real;try{real=fs.realpathSync(resolved);}catch{throw new UsageError('usage: --manifest is not readable');}
 const realRoot=fs.realpathSync(ROOT);
 if(real===realRoot||real.startsWith(realRoot+path.sep))throw new UsageError('usage: --manifest must be outside the repository');
 let parsed;
 try{if(!fs.statSync(real).isFile())throw new Error('not a file');parsed=JSON.parse(fs.readFileSync(real,'utf8'));}catch{throw new ControlledError('manifest_unreadable');}
 if(parsed?.kind!=='family_b_import_manifest'||!parsed.manifest||typeof parsed.digest!=='string')throw new ControlledError('manifest_not_an_import_artifact');
 if(parsed.manifest.family!==FAMILY)throw new ControlledError('manifest_wrong_family');
 let computed;
 try{computed=await ER.manifestDigest(parsed.manifest);}catch{throw new ControlledError('manifest_invalid');}
 if(computed!==parsed.digest||computed!==digest)throw new ControlledError('manifest_digest_mismatch');
 return parsed.manifest;
}

// ---- the transport: reads, and (apply only) the allowlisted writes ----
const WRITE_ALLOWED=/^(?:INSERT INTO (?:film_identity_evidence|identity_evidence_import_(?:cas|chunk|receipt|row|run|seal|source)) |UPDATE identity_evidence_import_run SET )/;
const READ_ONLY=/^(?:SELECT|WITH)\b/i;
export const isAllowedWrite=sql=>{const text=String(sql).trim().replace(/;+$/,'');return WRITE_ALLOWED.test(text)&&!/;/.test(text.replace(/'(?:[^']|'')*'/g,"''"));};
export const isRead=sql=>{const text=String(sql).trim().replace(/;+$/,'');return READ_ONLY.test(text)&&!/;/.test(text.replace(/'(?:[^']|'')*'/g,"''"))&&!/\b(?:insert|update|delete|replace|create|drop|alter|attach|detach|vacuum|reindex|pragma|begin|commit|rollback|savepoint|release)\b/i.test(text.replace(/'(?:[^']|'')*'/g,"''"));};
export function guardedTransport(fetchImpl,{allowWrites,stats}){
 return async(url,init={})=>{
  const method=String(init.method||'GET').toUpperCase();
  let writes=false;
  if(method==='POST'){
   let body=null;try{body=JSON.parse(init.body);}catch{body=null;}
   const entries=body&&Array.isArray(body.batch)?body.batch.map(item=>item?.sql):body&&typeof body.sql==='string'?[body.sql]:null;
   if(!entries||!entries.length||entries.some(sql=>typeof sql!=='string'))throw new ControlledError('statement_refused');
   const reads=entries.every(isRead);
   writes=entries.every(isAllowedWrite);
   if(!reads&&!writes)throw new ControlledError('statement_refused');
   if(writes&&!allowWrites)throw new ControlledError('write_refused_in_this_mode');
  }else if(method!=='GET')throw new ControlledError('statement_refused');
  stats.requests++;if(writes)stats.writeRequests++;
  const response=await fetchImpl(url,init);
  if(method==='POST'){
   const payload=await response.clone().json().catch(()=>null);
   for(const item of Array.isArray(payload?.result)?payload.result:[]){
    const written=Number(item?.meta?.rows_written||0);
    stats.rowsRead+=Number(item?.meta?.rows_read||0);stats.rowsWritten+=written;
    if(!writes&&(written>0||item?.meta?.changed_db===true))throw new ControlledError('unexpected_write_reported');
   }
  }
  return response;
 };
}
// The ER binding over the D1 adapter: strict single-statement reads, batches through the adapter's own limits (a write batch is one atomic request and is never retried).
export function strictBinding(adapter){
 return {
  prepare(sql){
   return {bind(...params){
    if(params.length>100)throw new OperatorStop('batch_too_large',3);
    const text=renderSql(sql,params);
    if(Buffer.byteLength(text,'utf8')>STATEMENT_BYTES)throw new OperatorStop('batch_too_large',3);
    return {
     text,
     async first(){return (await adapter.allStrict(sql,params,{exact:true}))[0]??null;},
     async all(){return {results:await adapter.allStrict(sql,params,{exact:true})};},
     async run(){await adapter.run(sql,params);return {success:true};},
    };
   }};
  },
  async batch(statements){
   const texts=statements.map(item=>String(item?.text||''));
   let bytes=0;
   for(const text of texts){const size=Buffer.byteLength(text,'utf8');if(size>STATEMENT_BYTES)throw new OperatorStop('batch_too_large',3);bytes+=size;}
   if(!texts.length)return;
   if(texts.length>BATCH_STATEMENTS||bytes>BATCH_BYTES)throw new OperatorStop('batch_too_large',3);
   await adapter.executeRendered(texts);
  },
 };
}

// ---- the preconditions of `apply` (also reported by `check`) ----
const one=async(env,sql,params=[])=>(await env.DB.prepare(sql).bind(...params).all()).results;
export async function preconditions(env,manifest){
 const checks=[];
 const add=(name,pass,detail=null)=>checks.push({name,pass:pass===true,...(detail===null?{}:{detail})});
 let status;try{status=await ER.identityEvidenceImportStatus(env);}catch{status='unavailable';}
 add('import_schema_ready',status==='ready',status);
 const marker=(await one(env,'SELECT mode,cutover,generation FROM discovery_authority WHERE id=1'));
 const row=marker.length===1?marker[0]:null;
 add('discovery_authority_d1_open',Boolean(row)&&row.mode==='d1'&&row.cutover==='open'&&Number.isSafeInteger(row.generation),row?{generation:row.generation}:'unreadable');
 const cohortMs=Date.parse(manifest.cohortAt);
 const writers={};
 for(const writer of LIVE_WRITERS){
  const state=await readWriter(env,writer);
  writers[writer]=state;
  add('writer_on:'+writer,state.present===true&&state.state==='on',{state:state.state,generation:state.generation,coverageFrom:state.coverageFrom??null});
 }
 // The GAP: history rows written after the cohort and before a writer's live coverage begins belong to neither the manifest nor the live evidence. With no coverage start (writer not on) every
 // row after the cohort is in the gap; with coverage starting at or before the cohort there is none.
 const after=await one(env,'SELECT COUNT(*) AS n FROM discovery_decision_history WHERE written_at > ?',[manifest.cohortAt]);
 const lateRows=Number(after[0]?.n);
 for(const writer of LIVE_WRITERS){
  const from=writers[writer].coverageFrom;
  const fromMs=from?Date.parse(from):NaN;
  if(Number.isFinite(fromMs)&&fromMs<=cohortMs){add('no_gap:'+writer,true,{coverageFromBeforeCohort:true});continue;}
  if(Number.isFinite(fromMs)){
   const gap=await one(env,'SELECT COUNT(*) AS n FROM discovery_decision_history WHERE written_at > ? AND written_at < ?',[manifest.cohortAt,from]);
   add('no_gap:'+writer,Number(gap[0]?.n)===0,{gapRows:Number(gap[0]?.n)});
  }else add('no_gap:'+writer,lateRows===0,{rowsAfterCohort:lateRows});
 }
 const run=await ER.readImportRun(env,manifest.runId).catch(()=>null);
 return {checks,pass:checks.every(item=>item.pass),rowsAfterCohort:Number.isFinite(lateRows)?lateRows:null,run:run?{state:run.state,attempt:run.attempt,stopReason:run.stopReason,chunks:run.chunkCount,sources:run.sourceCount,rows:run.rowCount}:null};
}

const SUMMARY_FIELDS=['stagedKeys','inserted','alreadyImported','liveCovered','reconstructedEquivalent'];
const countsOf=totals=>Object.fromEntries(SUMMARY_FIELDS.map(name=>[name,Number(totals?.[name]??0)]));
export async function run({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,log=console.log}={}){
 const args=parseArgs(argv);
 const manifest=await readManifest(args.manifest,args.digest);
 const target=productionTarget(env);
 const stats={requests:0,writeRequests:0,rowsRead:0,rowsWritten:0};
 const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:guardedTransport(fetchImpl,{allowWrites:args.mode==='apply',stats}),retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new ControlledError('target_identity_mismatch');
 const db={DB:strictBinding(adapter)};
 const report={mode:args.mode,family:manifest.family,runId:manifest.runId,digest:args.digest,cohortAt:manifest.cohortAt,manifest:{chunks:manifest.chunks.length,sources:manifest.chunks.reduce((n,c)=>n+c.sources.length,0),rows:manifest.chunks.reduce((n,c)=>n+c.rows.length,0)}};
 const gate=await preconditions(db,manifest);
 report.preconditions=gate;
 if(args.mode==='check'){report.transport={...stats};log(JSON.stringify(report,null,1));report.exitCode=gate.pass?0:1;return report;}
 if(args.mode==='readback'){
  const readback=await ER.readImportReport(db,manifest.runId);
  report.readback=readback?{state:readback.run.state,attempt:readback.run.attempt,stopReason:readback.run.stopReason,receiptedChunks:readback.receipts.length,totals:countsOf(readback.totals),equivalentsMatchReceipts:readback.equivalentsMatchReceipts,r2Objects:readback.r2Objects.length}:null;
  report.transport={...stats};log(JSON.stringify(report,null,1));report.exitCode=readback?.run?.state==='complete'?0:1;return report;
 }
 // apply: the same preconditions first, fail closed.
 if(!gate.pass){report.refused='preconditions_failed';report.transport={...stats};log(JSON.stringify(report,null,1));report.exitCode=2;return report;}
 let loaded=null,imported=null,failure=null;
 try{
  // Resume by the run's state: no run, or one still staging, is loaded and sealed (the load skips staged chunks); a sealed, running or complete run is already staged and is NOT reloaded (the ER
  // load refuses a sealed run); a stopped run is terminal and is never resumed.
  const existing=await ER.readImportRun(db,manifest.runId);
  if(existing&&existing.manifestSha256!==args.digest)throw new ControlledError('run_digest_mismatch');
  if(!existing||existing.state==='staging')loaded=await ER.loadAndSealManifest(db,{manifest,approvedDigest:args.digest});
  if(existing?.state!=='stopped')imported=await ER.importRun(db,{runId:manifest.runId,approvedDigest:args.digest,owner:args.owner,...(args.maxChunks?{maxChunks:args.maxChunks}:{})});
 }catch(error){failure=error?.code&&/^[a-z0-9_]{1,80}$/.test(error.code)?error.code:describeError(error);}
 const after=await ER.readImportRun(db,manifest.runId).catch(()=>null);
 report.apply={loaded:loaded?{state:loaded.state,chunks:loaded.chunks,sources:loaded.sources,rows:loaded.rows}:null,state:after?.state??null,stopReason:after?.stopReason??null,receiptedChunks:imported?.chunks?.length??null,totals:imported?countsOf(imported.totals):null,failure};
 report.transport={...stats};
 log(JSON.stringify(report,null,1));
 // 0 complete; 1 a bounded invocation that left chunks (run apply again); 2 refused, failed or stopped (a stop is terminal).
 report.exitCode=failure||after?.state==='stopped'?2:after?.state==='complete'?0:1;
 return report;
}

export function describeFailure(error){
 if(error instanceof D1Error)return 'd1_'+controlled(error.kind);
 if(error instanceof OperatorStop)return 'operator_'+controlled(error.reason);
 if(error instanceof UsageError||error instanceof ControlledError)return describeError(error);
 return 'unexpected_error';
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 run().then(report=>{process.exitCode=report.exitCode??0;}).catch(error=>{console.error('family (b) import runner failed:',describeFailure(error));process.exitCode=2;});
}
