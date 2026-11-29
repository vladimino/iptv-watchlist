#!/usr/bin/env node
// AIR-621: the production IMPORT RUNNER of Identity Evidence family (a), a thin driver of the reviewed ER operators over the D1 REST adapter, plus one R2 HEAD for the pinned ETag.
// DORMANT. `apply` against production needs the owner's decision naming the exact manifest SHA-256 and an L3 GO, after ECM and ERM. `check` and `readback` only read. Family (a) has no live writer.
//
//   node scripts/identity-evidence-family-a-import.mjs check|apply|readback --manifest <private file> --digest <sha256> [--owner <token>] [--max-chunks <n>] [--lease-ms <ms>]
//
// Before any write, `check` and `apply` revalidate the historical receipt-to-Film and TMDB binding of the approved manifest (not Film existence alone): every logical record is one historical
// `film_rated_admission` (`receipt_key` the frozen object, `receipt_film_key` the record), its `film_id` is the staged row's, the Film exists, is not redirected and owns the movie id as the unique
// trusted non-conflicting TMDB id, and no historical receipt is outside the manifest. D1-native `d1` rows are outside the cohort. The object's ETag is re-read and must equal the one pinned on every
// source; `importRun` re-reads it again before every chunk (`r2_moved` stops the run). The admission marker must be `d1` with an unmoved generation across the check.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createD1Adapter,D1Error,renderSql} from './d1-backfill.mjs';
import {productionTarget,OperatorStop,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,STATEMENT_BYTES,BATCH_STATEMENTS,BATCH_BYTES} from './published-epg-production.mjs';
import {ControlledError,UsageError,controlled,describeError} from './letterboxd-claim-cohort-preflight-production.mjs';
import {createReadOnlyClient} from './r2-snapshot-export.mjs';
import {r2Credentials} from './identity-evidence-family-b-dry-run.mjs';
import * as ER from '../src/identity-evidence-import.js';
import {ADMISSIONS_KEY,D1_NATIVE_RECEIPT,FAMILY} from '../src/identity-evidence-family-a.js';

const HEX64=/^[0-9a-f]{64}$/;
const OWNER_TOKEN=/^[\x21-\x7e]{1,200}$/;
const RECORD=/^tmdb_([1-9]\d{0,11})$/;
const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const MODES=Object.freeze(['check','apply','readback']);
export const DEFAULT_LEASE_MS=1200000;
export const MIN_LEASE_MS=1000,MAX_LEASE_MS=3600000;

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

export async function readManifest(file,digest){
 const resolved=path.resolve(file);
 let real;try{real=fs.realpathSync(resolved);}catch{throw new UsageError('usage: --manifest is not readable');}
 const realRoot=fs.realpathSync(ROOT);
 if(real===realRoot||real.startsWith(realRoot+path.sep))throw new UsageError('usage: --manifest must be outside the repository');
 let parsed;
 try{if(!fs.statSync(real).isFile())throw new Error('not a file');parsed=JSON.parse(fs.readFileSync(real,'utf8'));}catch{throw new ControlledError('manifest_unreadable');}
 if(parsed?.kind!=='family_a_import_manifest'||!parsed.manifest||typeof parsed.digest!=='string')throw new ControlledError('manifest_not_an_import_artifact');
 if(parsed.manifest.family!==FAMILY)throw new ControlledError('manifest_wrong_family');
 let computed;
 try{computed=await ER.manifestDigest(parsed.manifest);}catch{throw new ControlledError('manifest_invalid');}
 if(computed!==parsed.digest||computed!==digest)throw new ControlledError('manifest_digest_mismatch');
 const sources=parsed.manifest.chunks.flatMap(chunk=>chunk.sources);
 if(!sources.length||sources.some(source=>source.kind!=='r2_object'||source.key!==ADMISSIONS_KEY))throw new ControlledError('manifest_source_not_the_frozen_object');
 if(new Set(sources.map(source=>source.etag)).size!==1)throw new ControlledError('manifest_etag_not_uniform');
 return parsed.manifest;
}

const isCount=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
// A stored count is an integer, never a coerced null, blank or boolean (the dry-run refusal contract).
const intCount=value=>typeof value==='number'&&Number.isInteger(value)&&value>=0&&Number.isSafeInteger(value)?value:null;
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

const all=async(env,sql,params=[])=>{const answer=await env.DB.prepare(sql).bind(...params).all();if(!Array.isArray(answer?.results))throw new ControlledError('read_malformed');return answer.results;};
const singleton=rows=>Array.isArray(rows)&&rows.length===1?rows[0]:null;
const countOf=async(env,sql,params=[])=>{const row=singleton(await all(env,sql,params));return row&&isCount(row.n)?row.n:null;};
const sumOf=(manifest,field)=>manifest.chunks.reduce((n,chunk)=>n+chunk[field].length,0);
const BINDING_SQL="SELECT a.tmdb,a.film_id,a.receipt_key,a.receipt_film_key,"
 +"(SELECT COUNT(*) FROM film f WHERE f.id=a.film_id) AS film_exists,"
 +"(SELECT COUNT(*) FROM film_redirect r WHERE r.from_id=a.film_id) AS redirected,"
 +"(SELECT COUNT(*) FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb) AS tmdb_rows,"
 +"(SELECT COUNT(*) FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=a.tmdb AND e.film_id=a.film_id AND e.trusted=1 AND e.conflicting=0) AS own_trusted "
 +"FROM film_rated_admission a WHERE a.receipt_key=?";

export async function markerState(env){
 const row=singleton(await all(env,'SELECT mode,generation FROM letterboxd_admission_authority WHERE id=1'));
 return row&&row.mode==='d1'&&isCount(row.generation)?{mode:row.mode,generation:row.generation}:null;
}

// The historical cohort against the approved manifest. Rows bind by `sourceOrdinal` (the ER link), and family (a) is one row per source. A D1-native row stays outside. Any other receipt origin is a refusal, as in the dry run. Returns closed failure labels.
export async function bindingFailures(env,manifest){
 const expected=new Map();
 for(const chunk of manifest.chunks){
  if(chunk.sources.length!==chunk.rows.length)return ['manifest_not_one_row_per_source'];
  const used=new Set();
  for(const row of chunk.rows){
   const ordinal=intCount(row.sourceOrdinal);
   const source=ordinal&&chunk.sources[ordinal-1];
   if(!source||used.has(ordinal))return ['manifest_record_unreadable'];
   used.add(ordinal);
   const match=RECORD.exec(String(source.record??''));
   if(!match||expected.has(match[1])||typeof row.filmId!=='string')return ['manifest_record_unreadable'];
   expected.set(match[1],{record:source.record,filmId:row.filmId});
  }
 }
 const origins=await all(env,'SELECT receipt_key,COUNT(*) AS n FROM film_rated_admission GROUP BY receipt_key');
 const failures=new Set();
 for(const origin of origins){
  if(typeof origin?.receipt_key!=='string'||intCount(origin.n)===null)return ['receipt_count_malformed'];
  if(origin.receipt_key!==ADMISSIONS_KEY&&origin.receipt_key!==D1_NATIVE_RECEIPT)failures.add('unknown_receipt_origin');
 }
 const rows=await all(env,BINDING_SQL,[ADMISSIONS_KEY]);
 const seen=new Set();
 for(const row of rows){
  if(typeof row?.tmdb!=='string'||typeof row.film_id!=='string'||typeof row.receipt_film_key!=='string'){failures.add('binding_malformed');continue;}
  const exists=intCount(row.film_exists),redirected=intCount(row.redirected),tmdbRows=intCount(row.tmdb_rows),own=intCount(row.own_trusted);
  if(exists===null||redirected===null||tmdbRows===null||own===null){failures.add('binding_malformed');continue;}
  const want=expected.get(row.tmdb);
  if(!want){failures.add('historical_outside_manifest');continue;}
  if(seen.has(row.tmdb))failures.add('historical_duplicate');
  seen.add(row.tmdb);
  const healthy=row.receipt_key===ADMISSIONS_KEY&&row.receipt_film_key===want.record&&row.film_id===want.filmId&&exists===1&&redirected===0&&tmdbRows===1&&own===1;
  if(!healthy)failures.add('binding_mismatch');
 }
 if(seen.size!==expected.size)failures.add('historical_missing');
 return [...failures].sort();
}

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

export async function preconditions(env,manifest,digest,{etag}={}){
 const checks=[];
 const add=(name,pass,detail=null)=>checks.push({name,pass:pass===true,...(detail===null?{}:{detail})});
 let status;try{status=await ER.identityEvidenceImportStatus(env);}catch{status='unavailable';}
 add('import_schema_ready',status==='ready',status);
 const before=await markerState(env);
 const pinned=manifest.chunks[0].sources[0].etag;
 add('etag_matches_manifest',typeof etag==='string'&&etag===pinned,etag?null:'unreadable');
 const failures=await bindingFailures(env,manifest);
 add('historical_binding',failures.length===0,failures.length?failures:null);
 const after=await markerState(env);
 add('admission_authority_d1',Boolean(before)&&Boolean(after)&&before.generation===after.generation,{generation:after?.generation??null});
 let run=null;
 if(status==='ready')run=await ER.readImportRun(env,manifest.runId);
 const binding=runBinding(run,manifest,digest);
 if(run)add('run_matches_manifest',binding.bound,binding.bound?null:binding.mismatches);
 const readiness=!run?'absent':!binding.bound?'mismatch':run.state==='staging'?'staging':['sealed','running'].includes(run.state)?'resumable':run.state==='complete'?'settled':'stopped';
 return {checks,pass:checks.every(item=>item.pass),readiness,generation:after?.generation??null,
  run:run?{state:run.state,attempt:run.attempt,stopReason:run.stopReason,chunks:run.chunkCount,sources:run.sourceCount,rows:run.rowCount}:null};
}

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
 else manifest.chunks.forEach((chunk,index)=>{
  const receipt=receipts[index];
  if(receipt.stagedKeys!==chunk.rows.length)failures.push('receipt_staged_keys:'+receipt.chunkNo);
  if(FOUR.reduce((n,field)=>n+receipt[field],0)!==receipt.stagedKeys)failures.push('receipt_four_counts:'+receipt.chunkNo);
 });
 const totals=report?.totals;
 if(!totals||totals.stagedKeys!==sumOf(manifest,'rows')||FOUR.reduce((n,field)=>n+totals[field],0)!==totals.stagedKeys)failures.push('totals');
 if(report?.equivalentsMatchReceipts!==true)failures.push('equivalents_match_receipts');
 const expectedObjects=new Map();
 for(const chunk of manifest.chunks)for(const source of chunk.sources){
  const entry=expectedObjects.get(source.key)||{etag:source.etag,records:0,chunks:[]};
  if(entry.etag!==source.etag)failures.push('r2_etag_not_uniform');
  entry.records++;
  if(!entry.chunks.includes(chunk.chunkNo))entry.chunks.push(chunk.chunkNo);
  expectedObjects.set(source.key,entry);
 }
 const reported=Array.isArray(report?.r2Objects)?report.r2Objects:[];
 if(reported.length!==expectedObjects.size)failures.push('r2_object_coverage');
 for(const object of reported){
  const want=expectedObjects.get(object.key);
  const chunks=[...(object.chunks||[])].sort((a,b)=>a-b).join(),receipted=[...(object.receiptedChunks||[])].sort((a,b)=>a-b).join();
  if(!want||object.etag!==want.etag||object.records!==want.records||chunks!==want.chunks.sort((a,b)=>a-b).join()||receipted!==chunks||typeof object.window!=='string'||!object.window)failures.push('r2_object_mismatch');
 }
 let stagedDigest=null;
 try{stagedDigest=await ER.manifestDigest(await ER.readStagedManifest(env,manifest.runId));}catch{stagedDigest=null;}
 if(stagedDigest!==digest)failures.push('staging_digest');
 const present=await countOf(env,'SELECT COUNT(*) AS n FROM identity_evidence_import_row AS s JOIN film_identity_evidence AS l ON l.evidence_key=s.evidence_key WHERE s.run_id=?',[manifest.runId]);
 if(present!==sumOf(manifest,'rows'))failures.push('ledger_has_every_staged_key');
 const inserted=await countOf(env,"SELECT COUNT(*) AS n FROM film_identity_evidence WHERE origin='reconstruction' AND reconstruction_run=?",[manifest.runId]);
 if(totals&&inserted!==totals.inserted)failures.push('ledger_inserted_by_this_run');
 return {accepted:failures.length===0,settled:true,failures,equivalentsMatchReceipts:report?.equivalentsMatchReceipts===true,r2Objects:reported.map(object=>({key:object.key,etag:object.etag,records:object.records,chunks:object.chunks,receiptedChunks:object.receiptedChunks})),totals:totals?Object.fromEntries(['stagedKeys',...FOUR].map(field=>[field,totals[field]])):null,receiptedChunks:receipts.length};
}

const countsOf=totals=>Object.fromEntries(['stagedKeys',...FOUR].map(name=>[name,Number(totals?.[name]??0)]));

export async function run({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,readEtag=null,log=console.log}={}){
 const args=parseArgs(argv);
 const manifest=await readManifest(args.manifest,args.digest);
 const target=productionTarget(env);
 const stats={requests:0,writeRequests:0,rowsRead:0,rowsWritten:0};
 const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:guardedTransport(fetchImpl,{allowWrites:args.mode==='apply',stats}),retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new ControlledError('target_identity_mismatch');
 const db={DB:strictBinding(adapter)};
 const etagOf=readEtag||(async key=>{const client=createReadOnlyClient({credentials:r2Credentials(env),fetchImpl,retries:0,strictListing:true});const meta=await client.head(key);return meta?meta.etag:null;});
 const report={mode:args.mode,family:manifest.family,runId:manifest.runId,digest:args.digest,cohortAt:manifest.cohortAt,manifest:{chunks:manifest.chunks.length,sources:sumOf(manifest,'sources'),rows:sumOf(manifest,'rows')}};
 const started=Date.now();
 const finish=code=>{report.transport={...stats,elapsedMs:Date.now()-started};log(JSON.stringify(report,null,1));report.exitCode=code;return report;};
 report.leasePlan={leaseMs:args.leaseMs??DEFAULT_LEASE_MS,stagedReadbackRequests:2*manifest.chunks.length+3,maxMsPerRequest:Math.floor((args.leaseMs??DEFAULT_LEASE_MS)/(2*manifest.chunks.length+3))};
 if(args.mode==='readback'){
  const verdict=await acceptance(db,manifest,args.digest);
  report.readback=verdict;
  return finish(verdict.accepted?0:1);
 }
 let r2Heads=0;
 const countedEtag=async key=>{r2Heads++;return etagOf(key);};
 const etag=await countedEtag(ADMISSIONS_KEY);
 report.r2Heads=r2Heads;
 const gate=await preconditions(db,manifest,args.digest,{etag});
 report.preconditions=gate;
 if(args.mode==='check')return finish(gate.pass?0:1);
 if(!gate.pass){report.refused='preconditions_failed';return finish(2);}
 const leaseMs=args.leaseMs??DEFAULT_LEASE_MS;
 let loaded=null,imported=null,failure=null;
 try{
  if(gate.readiness==='absent'||gate.readiness==='staging')loaded=await ER.loadAndSealManifest(db,{manifest,approvedDigest:args.digest});
  if(gate.readiness!=='stopped')imported=await ER.importRun(db,{runId:manifest.runId,approvedDigest:args.digest,owner:args.owner,leaseMs,retries:0,readEtag:countedEtag,...(args.maxChunks?{maxChunks:args.maxChunks}:{})});
 }catch(error){failure=error?.code&&/^[a-z0-9_]{1,80}$/.test(error.code)?error.code:describeError(error);}
 const after=await ER.readImportRun(db,manifest.runId).catch(()=>null);
 const markerAfter=await markerState(db).catch(()=>null);
 const markerUnmoved=Boolean(markerAfter)&&markerAfter.generation===gate.generation;
 const unknown=!after&&stats.writeRequests>0;
 report.r2Heads=r2Heads;
 report.apply={loaded:loaded?{state:loaded.state,chunks:loaded.chunks,sources:loaded.sources,rows:loaded.rows}:null,leaseMs,state:after?.state??null,attempt:after?.attempt??null,leaseExpiresAt:after?.leaseExpiresAt??null,stopReason:after?.stopReason??null,receiptedChunks:imported?.chunks?.length??null,totals:imported?countsOf(imported.totals):null,failure,markerUnmoved,outcome:unknown?'unknown':null};
 if(unknown){report.refused='settlement_unknown';return finish(2);}
 if(after?.state==='complete')report.apply.acceptance=await acceptance(db,manifest,args.digest);
 // Exit 1 is only a planned bound: the run is readable and still running. A stop, a failure, an unreadable settlement or a moved marker is exit 2.
 return finish(failure||after?.state==='stopped'||!markerUnmoved||(after?.state==='complete'&&!report.apply.acceptance.accepted)?2:after?.state==='complete'?0:1);
}

export function describeFailure(error){
 if(error instanceof D1Error)return 'd1_'+controlled(error.kind);
 if(error instanceof OperatorStop)return 'operator_'+controlled(error.reason);
 if(error instanceof UsageError||error instanceof ControlledError)return describeError(error);
 return 'unexpected_error';
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 run().then(report=>{process.exitCode=report.exitCode??0;}).catch(error=>{console.error('family (a) import runner failed:',describeFailure(error));process.exitCode=2;});
}
