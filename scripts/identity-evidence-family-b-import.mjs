#!/usr/bin/env node
// AIR-622: the production IMPORT RUNNER of Identity Evidence family (b), a thin driver of the reviewed ER operators (`src/identity-evidence-import.js`: `loadAndSealManifest`, `importRun`,
// `readImportRun`, `readImportReport`) over the D1 REST adapter. It is DORMANT: running `apply` against production needs the owner's decision naming the exact manifest SHA-256 and an L3 GO,
// both Discovery writers `on` (live readback), ECM and ERM. `check` and `readback` only read.
//
//   node scripts/identity-evidence-family-b-import.mjs check|apply|readback --manifest <private file> --digest <sha256> [--owner <token>] [--max-chunks <n>] [--lease-ms <ms>]
//
// What it adds to the ER operators, and nothing else:
//   - the manifest is a private file outside the repository of kind `family_b_import_manifest` (what the dry run wrote for a `manifest_candidate`); the digest is recomputed from the manifest and
//     must equal the file's own digest AND the digest named on the command line (the owner's GO), the family must be `b`; the run id is the manifest's;
//   - the target is pinned to the production account and database (identity read back before any statement);
//   - a WRITE ALLOWLIST at the transport: only `apply` may write, and only the statements the ER operators emit (`INSERT` into `film_identity_evidence` and the seven `identity_evidence_import_*`
//     tables, `UPDATE identity_evidence_import_run`); anything else (another table, DDL, a pragma, a multi-statement text) is refused BEFORE a request. The transport never retries, and the runner
//     passes `retries: 0` to `importRun`, so no chunk is ever re-sent within an invocation (a planned same-digest resume is a new invocation, not a retry);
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
import {FAMILY} from '../src/identity-evidence-family-b.js';

const HEX64=/^[0-9a-f]{64}$/;
const OWNER_TOKEN=/^[\x21-\x7e]{1,200}$/;
const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const MODES=Object.freeze(['check','apply','readback']);
export const LIVE_WRITERS=Object.freeze(['discovery_decision','discovery_owner']);
// The lease of an import attempt, named by the L3 plan. `importRun` claims it, then reads the WHOLE staged manifest back (about two reads per chunk plus the run and chunk inventory: roughly 700
// sequential requests for 348 chunks) BEFORE the first renewal. The default is 20 minutes: that readback fits at up to about 1.7 s per request, and a renewal then keeps the lease alive while
// less than half is left. An attempt that dies holds the lease until it expires (no automatic reset); the next `apply` then takes it over as a new attempt. Bounded like ER (1 s to 1 h).
export const DEFAULT_LEASE_MS=1200000;
export const MIN_LEASE_MS=1000,MAX_LEASE_MS=3600000;

// No argument is ever echoed (an unknown option or a bad value may carry private text).
export function parseArgs(argv){
 const out={mode:null,manifest:null,digest:null,owner:null,maxChunks:null,leaseMs:null};
 const mode=argv[2];
 if(!MODES.includes(mode))throw new UsageError('usage: check|apply|readback');
 out.mode=mode;
 for(let i=3;i<argv.length;i++){
  const flag=argv[i],value=argv[i+1];
  if(flag==='--manifest'){if(!value||value.startsWith('--'))throw new UsageError('usage: --manifest needs a path');out.manifest=value;i++;}
  else if(flag==='--digest'){if(value===undefined||!HEX64.test(value))throw new UsageError('usage: --digest needs a 64-hex sha256');out.digest=value;i++;}
  else if(flag==='--owner'){if(value===undefined||!OWNER_TOKEN.test(value))throw new UsageError('usage: --owner needs a token of 1 to 200 printable characters');out.owner=value;i++;}
  else if(flag==='--max-chunks'){const n=Number(value);if(value===undefined||!Number.isSafeInteger(n)||n<1||n>1000)throw new UsageError('usage: --max-chunks needs an integer from 1 to 1000');out.maxChunks=n;i++;}
  else if(flag==='--lease-ms'){const n=Number(value);if(value===undefined||!Number.isSafeInteger(n)||n<MIN_LEASE_MS||n>MAX_LEASE_MS)throw new UsageError('usage: --lease-ms needs an integer from '+MIN_LEASE_MS+' to '+MAX_LEASE_MS);out.leaseMs=n;i++;}
  else throw new UsageError('usage: unknown option');
 }
 if(!out.manifest)throw new UsageError('usage: --manifest <private file outside the repository> is required');
 if(!out.digest)throw new UsageError('usage: --digest <the sha256 the owner decision names> is required');
 if(mode==='apply'&&!out.owner)throw new UsageError('usage: apply needs --owner');
 if(mode!=='apply'&&(out.owner||out.maxChunks||out.leaseMs))throw new UsageError('usage: --owner, --max-chunks and --lease-ms belong to apply only');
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
 // This runner is D1-only: the ETag re-read and the residual window of an R2 source are not wired here, so a manifest with an R2 object is refused before anything else (the accepted cohort has none).
 if(parsed.manifest.chunks.some(chunk=>chunk.sources.some(source=>source.kind!=='d1_row')))throw new ControlledError('manifest_has_r2_objects');
 return parsed.manifest;
}

// ---- the transport: reads, and (apply only) the allowlisted writes ----
const isCount=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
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
   // Real accounting is required: a result without numeric `rows_read` and `rows_written` is an error, never zero.
   const results=Array.isArray(payload?.result)?payload.result:[];
   if(!results.length)throw new ControlledError('response_unaccounted');
   for(const item of results){
    const read=item?.meta?.rows_read,written=item?.meta?.rows_written;
    if(!isCount(read)||!isCount(written))throw new ControlledError('response_unaccounted');
    stats.rowsRead+=read;stats.rowsWritten+=written;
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

// ---- raw reads at the runner's own boundary: exact cardinality, real integers, canonical timestamps ----
const all=async(env,sql,params=[])=>{const answer=await env.DB.prepare(sql).bind(...params).all();if(!Array.isArray(answer?.results))throw new ControlledError('read_malformed');return answer.results;};
const singleton=rows=>Array.isArray(rows)&&rows.length===1?rows[0]:null;
const countOf=async(env,sql,params=[])=>{const row=singleton(await all(env,sql,params));return row&&isCount(row.n)?row.n:null;};
const CANONICAL_TS=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const validTs=value=>typeof value==='string'&&CANONICAL_TS.test(value)&&Number.isFinite(Date.parse(value));
// The two live writers as stored (no coercion): one row each, a string state, an integer generation, a canonical `coverage_from`. `unbroken`: the writer is `on` and its LAST recorded transition is
// the flip that began the coverage (nothing after it: no hold, no break, no concurrent control change).
export async function writerStates(env){
 const rows=await all(env,'SELECT writer,state,generation,coverage_from FROM identity_evidence_writer WHERE writer IN (?,?)',[...LIVE_WRITERS]);
 const out={};
 for(const writer of LIVE_WRITERS){
  const mine=rows.filter(row=>row?.writer===writer);
  const row=mine.length===1?mine[0]:null;
  const valid=Boolean(row)&&typeof row.state==='string'&&isCount(row.generation)&&(row.coverage_from===null||validTs(row.coverage_from));
  let last=null;
  if(valid)last=singleton(await all(env,'SELECT seq,to_state,generation,recorded_at FROM identity_evidence_writer_change WHERE writer=? ORDER BY seq DESC LIMIT 1',[writer]));
  const on=valid&&row.state==='on'&&validTs(row.coverage_from);
  out[writer]={present:Boolean(row),valid,state:valid?row.state:null,generation:valid?row.generation:null,coverageFrom:valid?row.coverage_from:null,on,
   unbroken:Boolean(on&&last&&last.to_state==='on'&&last.generation===row.generation&&last.recorded_at===row.coverage_from)};
 }
 return out;
}
const sumOf=(manifest,field)=>manifest.chunks.reduce((n,chunk)=>n+chunk[field].length,0);
// The stored run against the approved manifest: digest, family, run id, cohort and every declared count.
export function runBinding(run,manifest,digest){
 const mismatches=[];
 if(!run)return {bound:false,mismatches:['absent']};
 if(run.manifestSha256!==digest)mismatches.push('digest');
 if(run.family!==manifest.family)mismatches.push('family');
 if(run.runId!==manifest.runId)mismatches.push('run_id');
 if(run.cohortAt!==manifest.cohortAt)mismatches.push('cohort');
 if(run.chunkCount!==manifest.chunks.length)mismatches.push('chunks');
 if(run.sourceCount!==sumOf(manifest,'sources'))mismatches.push('sources');
 if(run.rowCount!==sumOf(manifest,'rows'))mismatches.push('rows');
 return {bound:mismatches.length===0,mismatches};
}

// ---- the preconditions of `apply` (also reported by `check`) ----
export async function preconditions(env,manifest,digest){
 const checks=[];
 const add=(name,pass,detail=null)=>checks.push({name,pass:pass===true,...(detail===null?{}:{detail})});
 let status;try{status=await ER.identityEvidenceImportStatus(env);}catch{status='unavailable';}
 add('import_schema_ready',status==='ready',status);
 const marker=singleton(await all(env,'SELECT mode,cutover,generation FROM discovery_authority WHERE id=1'));
 add('discovery_authority_d1_open',Boolean(marker)&&marker.mode==='d1'&&marker.cutover==='open'&&isCount(marker.generation),marker&&isCount(marker.generation)?{generation:marker.generation}:'unreadable');
 const cohortMs=Date.parse(manifest.cohortAt);
 const writers=await writerStates(env);
 for(const writer of LIVE_WRITERS){
  const state=writers[writer];
  add('writer_on:'+writer,state.on,{state:state.state,generation:state.generation,coverageFrom:state.coverageFrom});
  add('writer_unbroken:'+writer,state.unbroken,state.unbroken?null:'the last recorded transition is not the flip that began the coverage');
 }
 // The GAP: history rows written after the cohort and before a writer's live coverage begins belong to neither the manifest nor the live evidence. A COUNT of `written_at` is an observation, not
 // a proof of complete late coverage (a backdated arrival is a different matter and stays a source-guard question at the import); with no valid coverage start the gap is not decidable and fails.
 const lateRows=await countOf(env,'SELECT COUNT(*) AS n FROM discovery_decision_history WHERE written_at > ?',[manifest.cohortAt]);
 add('history_count_readable',lateRows!==null,lateRows);
 for(const writer of LIVE_WRITERS){
  const state=writers[writer];
  if(!state.on){add('no_gap:'+writer,false,'no valid live coverage start');continue;}
  if(Date.parse(state.coverageFrom)<=cohortMs){add('no_gap:'+writer,true,{coverageFromBeforeCohort:true});continue;}
  const gap=await countOf(env,'SELECT COUNT(*) AS n FROM discovery_decision_history WHERE written_at > ? AND written_at < ?',[manifest.cohortAt,state.coverageFrom]);
  add('no_gap:'+writer,gap===0,{gapRows:gap});
 }
 // A run of this id must be THIS manifest: a stored run with another digest, family, cohort or count blocks the start.
 let run=null;
 if(status==='ready')run=await ER.readImportRun(env,manifest.runId);
 const binding=runBinding(run,manifest,digest);
 if(run)add('run_matches_manifest',binding.bound,binding.bound?null:binding.mismatches);
 const readiness=!run?'absent':!binding.bound?'mismatch':run.state==='staging'?'staging':['sealed','running'].includes(run.state)?'resumable':run.state==='complete'?'settled':'stopped';
 return {checks,pass:checks.every(item=>item.pass),rowsAfterCohort:lateRows,readiness,
  run:run?{state:run.state,attempt:run.attempt,stopReason:run.stopReason,chunks:run.chunkCount,sources:run.sourceCount,rows:run.rowCount}:null,
  writers:Object.fromEntries(LIVE_WRITERS.map(writer=>[writer,{generation:writers[writer].generation,coverageFrom:writers[writer].coverageFrom}]))};
}

// ---- the acceptance of a SETTLED run (readback): bound to the approved manifest, never to a run id alone ----
// The stored run is the approved manifest (digest, family, cohort, counts); it is `complete`; the receipts cover exactly chunks 1..N with each receipt's staged keys equal to the chunk's rows and its
// four counts summing to them; the totals reconcile and the report's equivalents match the receipts; the staging read back equals the approved manifest; and the ledger holds every staged key
// (scoped parity) with exactly the keys this run inserted. Reads only (the ER read helpers, no writer).
const FOUR=['inserted','alreadyImported','liveCovered','reconstructedEquivalent'];
export async function acceptance(env,manifest,digest){
 const failures=[];
 const run=await ER.readImportRun(env,manifest.runId);
 const binding=runBinding(run,manifest,digest);
 if(!binding.bound)return {accepted:false,settled:false,failures:['run_matches_manifest:'+binding.mismatches.join(',')]};
 if(run.state!=='complete')return {accepted:false,settled:false,failures:['run_state:'+run.state]};
 const report=await ER.readImportReport(env,manifest.runId);
 const receipts=report?.receipts||[];
 if(receipts.length!==manifest.chunks.length||receipts.some((receipt,index)=>receipt.chunkNo!==index+1))failures.push('receipt_chunk_coverage');
 else{
  manifest.chunks.forEach((chunk,index)=>{
   const receipt=receipts[index];
   if(receipt.stagedKeys!==chunk.rows.length)failures.push('receipt_staged_keys:'+receipt.chunkNo);
   if(FOUR.reduce((n,field)=>n+receipt[field],0)!==receipt.stagedKeys)failures.push('receipt_four_counts:'+receipt.chunkNo);
  });
 }
 const totals=report?.totals;
 if(!totals||totals.stagedKeys!==sumOf(manifest,'rows')||FOUR.reduce((n,field)=>n+totals[field],0)!==totals.stagedKeys)failures.push('totals');
 if(report?.equivalentsMatchReceipts!==true)failures.push('equivalents_match_receipts');
 let stagedDigest=null;
 try{stagedDigest=await ER.manifestDigest(await ER.readStagedManifest(env,manifest.runId));}catch{stagedDigest=null;}
 if(stagedDigest!==digest)failures.push('staging_digest');
 const present=await countOf(env,'SELECT COUNT(*) AS n FROM identity_evidence_import_row AS s JOIN film_identity_evidence AS l ON l.evidence_key=s.evidence_key WHERE s.run_id=?',[manifest.runId]);
 if(present!==sumOf(manifest,'rows'))failures.push('ledger_has_every_staged_key');
 const inserted=await countOf(env,"SELECT COUNT(*) AS n FROM film_identity_evidence WHERE origin='reconstruction' AND reconstruction_run=?",[manifest.runId]);
 if(totals&&inserted!==totals.inserted)failures.push('ledger_inserted_by_this_run');
 return {accepted:failures.length===0,settled:true,failures,totals:totals?Object.fromEntries(['stagedKeys',...FOUR].map(field=>[field,totals[field]])):null,receiptedChunks:receipts.length,equivalentsMatchReceipts:report?.equivalentsMatchReceipts===true};
}

// The read-only classification of a failed chunk (see `apply`): `lease_expired` when the attempt's lease ended (the next `apply` takes the run over as a new attempt), `source_moved` when a pinned guard or required row of the next un-receipted chunk no longer holds, `sources_hold` when every one still
// does (a transient cause, a collision or a ledger refusal: the run stays `running`, nothing committed for that chunk).
export async function diagnoseFailure(env,manifest){
 // The lease first: a chunk batch asserts the attempt's lease at commit on the database's own clock, so an expired lease refuses it (a bare statement failure here).
 const run=await ER.readImportRun(env,manifest.runId);
 const clock=singleton(await all(env,"SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS now"));
 if(run?.state==='running'&&validTs(run.leaseExpiresAt)&&validTs(clock?.now)&&Date.parse(run.leaseExpiresAt)<=Date.parse(clock.now))return 'lease_expired';
 const received=await countOf(env,'SELECT COUNT(*) AS n FROM identity_evidence_import_receipt WHERE run_id=?',[manifest.runId]);
 const chunk=received===null?null:manifest.chunks[received];
 if(!chunk)return 'unreadable';
 for(const source of chunk.sources){
  for(const condition of [ER.guardCondition(source),...ER.requiredConditions(source)]){
   const held=await all(env,'SELECT 1 AS ok WHERE '+condition.sql,condition.params);
   if(held.length!==1)return 'source_moved';
  }
 }
 return 'sources_hold';
}
const countsOf=totals=>Object.fromEntries(['stagedKeys',...FOUR].map(name=>[name,Number(totals?.[name]??0)]));
export async function run({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,log=console.log}={}){
 const args=parseArgs(argv);
 const manifest=await readManifest(args.manifest,args.digest);
 const target=productionTarget(env);
 const stats={requests:0,writeRequests:0,rowsRead:0,rowsWritten:0};
 const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:guardedTransport(fetchImpl,{allowWrites:args.mode==='apply',stats}),retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new ControlledError('target_identity_mismatch');
 const db={DB:strictBinding(adapter)};
 const report={mode:args.mode,family:manifest.family,runId:manifest.runId,digest:args.digest,cohortAt:manifest.cohortAt,manifest:{chunks:manifest.chunks.length,sources:sumOf(manifest,'sources'),rows:sumOf(manifest,'rows')}};
 const started=Date.now();
 const finish=code=>{report.transport={...stats,elapsedMs:Date.now()-started};log(JSON.stringify(report,null,1));report.exitCode=code;return report;};
 // The lease budget the L3 plan names: a claim is followed by the readback of the WHOLE staged manifest (about two reads per chunk plus the run and chunk inventory) before the first renewal, so the
 // lease must exceed that many sequential requests at the endpoint's real latency. `maxMsPerRequest` is what the lease tolerates; the real latency is a timing holdpoint measured by `check`.
 report.leasePlan={leaseMs:args.leaseMs??DEFAULT_LEASE_MS,stagedReadbackRequests:2*manifest.chunks.length+3,maxMsPerRequest:Math.floor((args.leaseMs??DEFAULT_LEASE_MS)/(2*manifest.chunks.length+3))};
 if(args.mode==='readback'){
  // The acceptance of a SETTLED run, bound to the approved manifest; it says nothing about readiness to start a new run (that is `check`).
  const verdict=await acceptance(db,manifest,args.digest);
  report.readback=verdict;
  return finish(verdict.accepted?0:1);
 }
 const gate=await preconditions(db,manifest,args.digest);
 report.preconditions=gate;
 if(args.mode==='check')return finish(gate.pass?0:1);
 // apply: the same preconditions first, fail closed (a refused apply sends no write request).
 if(!gate.pass){report.refused='preconditions_failed';return finish(2);}
 const leaseMs=args.leaseMs??DEFAULT_LEASE_MS;
 let loaded=null,imported=null,failure=null;
 try{
  // Resume by the run's state: no run, or one still staging, is loaded and sealed (the load skips staged chunks); a sealed, running or complete run is already staged and is NOT reloaded (the ER
  // load refuses a sealed run); a stopped run is terminal and is never resumed. `--max-chunks` caps the IMPORT chunks of one invocation only: every invocation that claims the run still reads
  // the whole staged manifest back once (about two reads per chunk), under the lease, before its first chunk. `retries: 0`: no chunk is re-sent within an invocation.
  if(gate.readiness==='absent'||gate.readiness==='staging')loaded=await ER.loadAndSealManifest(db,{manifest,approvedDigest:args.digest});
  if(gate.readiness!=='stopped')imported=await ER.importRun(db,{runId:manifest.runId,approvedDigest:args.digest,owner:args.owner,leaseMs,retries:0,...(args.maxChunks?{maxChunks:args.maxChunks}:{})});
 }catch(error){failure=error?.code&&/^[a-z0-9_]{1,80}$/.test(error.code)?error.code:describeError(error);}
 const after=await ER.readImportRun(db,manifest.runId).catch(()=>null);
 // `retries: 0` also means ER's own re-send diagnosis does not run, so a failed chunk surfaces as a bare statement failure with the run left `running`. The runner therefore classifies it READ-ONLY: it
 // re-evaluates the guards (and required rows) of the next un-receipted chunk from the approved manifest; a guard that no longer holds is `source_moved`. It stops nothing (a stop is ER's, or the owner's).
 let diagnosis=null;
 if(failure&&after?.state==='running'&&failure!=='identity_evidence_import_lease_lost')diagnosis=await diagnoseFailure(db,manifest).catch(()=>'unreadable');
 report.apply={loaded:loaded?{state:loaded.state,chunks:loaded.chunks,sources:loaded.sources,rows:loaded.rows}:null,leaseMs,state:after?.state??null,stopReason:after?.stopReason??null,receiptedChunks:imported?.chunks?.length??null,totals:imported?countsOf(imported.totals):null,failure,diagnosis};
 // Both writers must have stayed `on` and unchanged from the check to the end of the invocation (no concurrent writer control change).
 const writersAfter=await writerStates(db).catch(()=>null);
 const writersUnchanged=Boolean(writersAfter)&&LIVE_WRITERS.every(writer=>writersAfter[writer].unbroken&&writersAfter[writer].generation===gate.writers[writer].generation&&writersAfter[writer].coverageFrom===gate.writers[writer].coverageFrom);
 report.apply.writersUnchanged=writersUnchanged;
 // A complete run is accepted only through the same bound acceptance as `readback`.
 if(after?.state==='complete'){report.apply.acceptance=await acceptance(db,manifest,args.digest);}
 // 0 complete and accepted; 1 a bounded invocation that left chunks (run `apply` again); 2 refused, failed, stopped, a writer changed during the invocation, or an unaccepted completion.
 return finish(failure||after?.state==='stopped'||!writersUnchanged||(after?.state==='complete'&&!report.apply.acceptance.accepted)?2:after?.state==='complete'?0:1);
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
