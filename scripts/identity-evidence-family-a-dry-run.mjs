#!/usr/bin/env node
// AIR-621: the READ-ONLY dry-run operator of Identity Evidence family (a), the 714 legacy rated admissions (ADR 0215 decision 7; module src/identity-evidence-family-a.js). It acquires the sources,
// reconstructs and plans the manifest with the UNCHANGED `readFamilyASources` / `dryRunFamilyA` / `planManifest`, and writes nothing to D1 or R2: D1 goes through a transport that refuses anything
// but one SELECT, R2 through the read-only S3 store (no write or delete allowlist) with the Object Read credential. It sets no flag, Task or lease, runs no sync or import and authorizes nothing:
// a manifest digest is a candidate for the owner's decision, not a GO. Its sibling for family (b) is scripts/identity-evidence-family-b-dry-run.mjs, whose pinned targets and strict transports it reuses.
//
//   node scripts/identity-evidence-family-a-dry-run.mjs --out <fresh private path prefix> [--run-id <id>] [--accept-r2-residual] [--replay <capture>]
//
// RUNNING IT AGAINST PRODUCTION NEEDS THE OWNER'S SEPARATE READ GO. The exact authorized acquisition is: HEAD, GET (If-Match the HEAD's ETag) and a closing HEAD of the single object
// `letterboxd/admissions/verified-films.json`, and the D1 SELECTs of `readFamilyASources` (`letterboxd_admission_authority` before and after, paged `film_rated_admission` with its receipt columns, Film existence,
// redirect and TMDB-owner counts) and of `readExistingLedger` (`film_identity_evidence` rows of the manifest keys only, in batches of 50 keys, after the plan), no retry. The R2 target is pinned to the production account, the bucket `iptv` and the canonical account endpoint, and both targets are validated before the first request.
// `--accept-r2-residual` states the owner's acceptance of the residual window and is never implied; without it every R2 record stays an exclusion and the dry run reports it.
//
// Acquisition order (each step fails CLOSED):
//   1. R2: HEAD the object, keep its ETag and `listedAt` (the pin of the frozen cohort);
//   2. D1: `readFamilyASources` (the admission marker `d1` with an unmoved generation before and after, or the acquisition is not coherent);
//   3. R2: GET the object once requiring that ETag, decode its JSON (an ETag change, a missing or undecodable object is a failed read);
//   4. R2: HEAD again; the ETag must equal the first (an object replaced while the run read is a moved source);
//   5. `cohortAt` is the later of `listedAt` and the D1 `acquiredAt`.
// Output. The printed report is `manifest_candidate` or `no_import` and holds counts and closed labels only: no object key, movie id, short code, title or digest of an entry. Exit code: 0 a
// `manifest_candidate`, 1 a completed run with `no_import`, 2 a failed or refused run. Files go ONLY to fresh paths outside the repository (mode 600), kept out of GitHub and Trello:
// `<out>.capture.json` (the raw sources and the full coverage, written FIRST and always), then `<out>.manifest.json` (the import artifact, ONLY for a `manifest_candidate`) or
// `<out>.diagnostic-plan.json` (a plan for a run that is not a candidate: kind `family_a_diagnostic_plan_not_importable`, no digest, never a candidate for a GO).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createD1Adapter,D1Error} from './d1-backfill.mjs';
import {productionTarget,OperatorStop,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from './published-epg-production.mjs';
import {createReadOnlyClient} from './r2-snapshot-export.mjs';
import {ExportError} from './migration-export.mjs';
import {ControlledError,UsageError,controlled,describeError,privatePath,writePrivate,readOnlyTransport} from './letterboxd-claim-cohort-preflight-production.mjs';
import {r2Credentials,strictBinding} from './identity-evidence-family-b-dry-run.mjs';
import {readFamilyASources,readExistingLedger,dryRunFamilyA,ADMISSIONS_KEY,FAMILY} from '../src/identity-evidence-family-a.js';
import {planManifest} from '../src/identity-evidence-import.js';

const RUN_ID=/^[\x21-\x7e]{1,150}$/;
const MAX_OBJECT_BYTES=4*1024*1024;

export function parseArgs(argv){
 const out={out:null,runId:null,acceptR2Residual:false,replay:null};
 for(let i=2;i<argv.length;i++){
  const flag=argv[i],value=argv[i+1];
  if(flag==='--out'){if(!value||value.startsWith('--'))throw new UsageError('usage: --out needs a path prefix');out.out=value;i++;}
  else if(flag==='--run-id'){if(value===undefined||!RUN_ID.test(String(value)))throw new UsageError('usage: --run-id needs 1 to 150 printable characters');out.runId=value;i++;}
  else if(flag==='--replay'){if(!value||value.startsWith('--'))throw new UsageError('usage: --replay needs the path of a frozen capture');out.replay=value;i++;}
  else if(flag==='--accept-r2-residual')out.acceptR2Residual=true;
  else throw new UsageError('usage: unknown option');
 }
 if(!out.out)throw new UsageError('usage: --out <private path prefix outside the repository> is required');
 return out;
}

// ---- the R2 source: HEAD, GET with If-Match and a closing HEAD over the existing read-only S3 client (no new store) ----
// `source.head()` returns {etag} or null; `source.read(etag)` returns {record} or {readError}. Tests inject their own source.
export function r2Source(client){
 return {
  async head(){const meta=await client.head(ADMISSIONS_KEY);return meta?{etag:meta.etag,size:meta.size}:null;},
  async read(etag){
   let object;
   try{object=await client.get(ADMISSIONS_KEY,{ifMatch:etag});}
   catch(error){if(error instanceof ExportError&&error.kind==='source_changed')return {readError:'etag_changed'};throw error;}
   if(!object)return {readError:'missing'};
   if(object.etag!==etag){await object.body?.cancel();return {readError:'etag_changed'};}
   if(object.size>MAX_OBJECT_BYTES){await object.body?.cancel();return {readError:'too_large'};}
   try{return {record:JSON.parse(await new Response(object.body).text())};}catch{return {readError:'undecodable'};}
  },
 };
}

// The acquisition and the dry run over injected D1 binding and R2 source.
export async function acquireAndPlan({db,source,runId='family-a-dry-run',acceptR2Residual=false,now=()=>new Date(),planImpl=planManifest}={}){
 const first=await source.head();
 const listedAt=now().toISOString();
 const d1=await readFamilyASources(db);
 let object=null,stable=false;
 if(first){
  const read=await source.read(first.etag);
  object={key:ADMISSIONS_KEY,etag:first.etag,record:read.readError?null:read.record,...(read.readError?{readError:read.readError}:{})};
  const second=await source.head();
  stable=Boolean(second)&&second.etag===first.etag&&!read.readError;
 }
 const acquiredAt=d1.acquisition.acquiredAt;
 const cohortAt=new Date(Math.max(Date.parse(listedAt),Date.parse(acquiredAt))).toISOString();
 const sources={...d1,object,listing:{complete:stable,listedAt,objects:first?[{key:ADMISSIONS_KEY,etag:first.etag}]:[]}};
 const result=await dryRunFamilyA({runId,cohortAt,sources,acceptR2Residual,planManifest:planImpl,readLedger:keys=>readExistingLedger(db,keys)});
 return {result,sources,cohortAt,listedAt,objectStable:stable,ledger:{compared:result.ledger?.compared===true,reason:result.ledger?.reason??null,keys:result.ledger?.keys||[],rows:result.ledger?.rows||[]}};
}

// ---- the sanitized report: an allowlist of fields and CLOSED labels ----
const number=value=>Number.isFinite(Number(value))?Number(value):0;
const labelMap=map=>Object.fromEntries(Object.entries(map||{}).map(([key,count])=>[controlled(key),number(count)]));
const counted=object=>Object.fromEntries(Object.entries(object||{}).filter(([,value])=>typeof value==='number'&&Number.isFinite(value)));

export function sanitize({result,objectStable,cohortAt,listedAt},{transport=null,r2Calls=null}={}){
 const coverage=result.coverage;
 const ready=Boolean(result.manifest)&&coverage.complete===true&&objectStable===true;
 const reasons=[];
 if(!result.manifest)reasons.push(controlled(result.report?.disposition??'no_manifest'));
 if(coverage.complete!==true)reasons.push('coverage_not_complete');
 const ledgerState=coverage.ledger||{};
 if(result.manifest&&ledgerState.compared!==true)reasons.push('ledger_not_compared');
 if(ledgerState.counts?.existing_conflict>0)reasons.push('ledger_existing_conflict');
 if(!objectStable)reasons.push('r2_object_moved_or_unread');
 const a=coverage.acquisition||{},c=coverage.counts||{};
 return {
  family:FAMILY,decision:ready?'manifest_candidate':'no_import',reasons,cohortAt,listedAt,
  digest:ready?result.digest??null:null,
  manifest:result.manifest?{chunks:result.manifest.chunks.length,rows:result.manifest.chunks.reduce((n,chunk)=>n+chunk.rows.length,0),sources:result.manifest.chunks.reduce((n,chunk)=>n+chunk.sources.length,0)}:null,
  plan:result.report?{conflicts:number(result.report.conflicts?.length),excluded:number(result.report.excluded?.length),redundantExcluded:number(coverage.manifest?.redundantExcluded),blockingExcluded:number(coverage.manifest?.blockingExcluded),duplicates:number(result.report.duplicates?.length),r2Residual:number(result.report.r2Residual?.length)}:null,
  coverage:{
   complete:coverage.complete===true,unresolvedCount:number(coverage.unresolvedCount),reconciled:Object.fromEntries(Object.entries(coverage.reconciled||{}).map(([key,value])=>[controlled(key),value===true])),
   acquisition:{d1:{established:a.d1?.established===true,reason:a.d1?.reason==null?null:controlled(a.d1.reason),generationBefore:a.d1?.generationBefore??null,generationAfter:a.d1?.generationAfter??null},
    r2:{established:a.r2?.established===true,reason:a.r2?.reason==null?null:controlled(a.r2.reason),objects:number(a.r2?.objects)}},
   sizes:counted(coverage.sizes),dispositions:Object.fromEntries(Object.entries(coverage.dispositions||{}).map(([key,map])=>[controlled(key),labelMap(map)])),
   unresolved:{...counted(coverage.unresolved),unrecordable:labelMap(coverage.unresolved?.unrecordable)},
   d1Native:{arrivals:number(coverage.d1Native?.arrivals)},
   ledger:{compared:ledgerState.compared===true,reason:ledgerState.reason==null?null:controlled(ledgerState.reason),
    counts:ledgerState.counts?{...counted(ledgerState.counts),conflictReasons:labelMap(ledgerState.counts.conflictReasons),rootUnknown:counted(ledgerState.counts.rootUnknown)}:null},
   excluded:{noRow:labelMap(coverage.excluded?.noRow)},
   counts:{rowsMapped:number(c.rowsMapped),timeUnknown:number(c.timeUnknown),rootUnknown:number(c.rootUnknown),routeUnknown:number(c.routeUnknown),a1:counted(c.a1),a2:counted(c.a2),a3:counted(c.a3)}},
  transport,r2Calls,
  limitations:['A dry run proves nothing about production: the digest of a candidate is for the owner decision, not a GO.','No import until the owner decision naming this digest, an L3 GO, ECM and ERM.',
   'The residual window between the ETag re-read before each chunk and its D1 commit is accepted only by the owner GO that names the digest.'],
 };
}

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
// OFFLINE replay (no network, no credential): the frozen private capture of an earlier run is re-planned under the CURRENT reviewed code. It must be an existing regular file outside the repository.
export function readCapture(file){
 const resolved=path.resolve(file);
 let real;try{real=fs.realpathSync(resolved);}catch{throw new UsageError('usage: --replay capture is not readable');}
 const realRoot=fs.realpathSync(ROOT);
 if(real===realRoot||real.startsWith(realRoot+path.sep))throw new UsageError('usage: --replay capture must be outside the repository');
 let capture;
 try{if(!fs.statSync(real).isFile())throw new Error('not a file');capture=JSON.parse(fs.readFileSync(real,'utf8'));}catch{throw new ControlledError('capture_unreadable');}
 const sources=capture?.sources;
 if(!capture||!Number.isFinite(Date.parse(capture.cohortAt))||!sources||!Array.isArray(sources.admissions)||!sources.acquisition||!sources.listing)throw new ControlledError('capture_malformed');
 return capture;
}
export async function replayCapture({capture,runId,acceptR2Residual=false,planImpl=planManifest}){
 const frozen=capture.ledger;
 const readLedger=async keys=>{
  if(!frozen||frozen.compared!==true||!Array.isArray(frozen.keys)||!Array.isArray(frozen.rows)){
   throw new Error(frozen&&frozen.compared===false&&/^ledger_[a-z_]+$/.test(String(frozen.reason))?frozen.reason:frozen&&frozen.compared===false?'ledger_unreadable':'ledger_not_captured');
  }
  if(frozen.keys.length!==keys.length||frozen.keys.some((key,index)=>key!==keys[index]))throw new Error('ledger_capture_differs');
  return frozen.rows;
 };
 const result=await dryRunFamilyA({runId,cohortAt:capture.cohortAt,sources:capture.sources,acceptR2Residual,planManifest:planImpl,readLedger});
 return {result,sources:capture.sources,cohortAt:capture.cohortAt,listedAt:capture.listedAt??capture.sources.listing.listedAt??null,objectStable:capture.sources.listing.complete===true};
}

function artifacts({report,result,write,manifestPath,diagnosticPath}){
 if(report.decision==='manifest_candidate')write(manifestPath,JSON.stringify({kind:'family_a_import_manifest',digest:result.digest,manifest:result.manifest},null,1));
 else if(result.manifest)write(diagnosticPath,JSON.stringify({kind:'family_a_diagnostic_plan_not_importable',reasons:report.reasons,manifest:result.manifest},null,1));
}

export async function run({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,write=writePrivate,log=console.log,now=()=>new Date()}={}){
 const args=parseArgs(argv);
 const manifestPath=privatePath(args.out+'.manifest.json');
 const diagnosticPath=privatePath(args.out+'.diagnostic-plan.json');
 if(args.replay){
  const capture=readCapture(args.replay);
  const replayed=await replayCapture({capture,runId:args.runId||'family-a-replay-'+String(capture.cohortAt).replace(/[^0-9]/g,'').slice(0,14),acceptR2Residual:args.acceptR2Residual});
  const report={mode:'replay',network:false,...sanitize(replayed)};
  artifacts({report,result:replayed.result,write,manifestPath,diagnosticPath});
  log(JSON.stringify(report,null,1));
  return report;
 }
 const capturePath=privatePath(args.out+'.capture.json');
 const target=productionTarget(env);
 const credentials=r2Credentials(env);
 const transport={requests:0,rowsRead:0,rowsWritten:0};
 const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:readOnlyTransport(fetchImpl,transport),retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new ControlledError('target_identity_mismatch');
 const client=createReadOnlyClient({credentials,fetchImpl,retries:0,strictListing:true});
 const acquired=await acquireAndPlan({db:strictBinding(adapter),source:r2Source(client),runId:args.runId||'family-a-'+now().toISOString().replace(/[^0-9]/g,'').slice(0,14),acceptR2Residual:args.acceptR2Residual,now});
 const report=sanitize(acquired,{transport,r2Calls:{...client.calls}});
 write(capturePath,JSON.stringify({generatedAt:now().toISOString(),cohortAt:acquired.cohortAt,listedAt:acquired.listedAt,coverage:acquired.result.coverage,sources:acquired.sources,ledger:acquired.ledger},null,1));
 artifacts({report,result:acquired.result,write,manifestPath,diagnosticPath});
 log(JSON.stringify(report,null,1));
 return report;
}

export function describeFailure(error){
 if(error instanceof ExportError)return 'r2_'+controlled(error.kind);
 if(error instanceof D1Error)return 'd1_'+controlled(error.kind);
 if(error instanceof OperatorStop)return 'operator_'+controlled(error.reason);
 if(error instanceof UsageError||error instanceof ControlledError)return describeError(error);
 return 'unexpected_error';
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 run().then(report=>{process.exitCode=report.decision==='manifest_candidate'?0:1;}).catch(error=>{console.error('family (a) dry run failed:',describeFailure(error));process.exitCode=2;});
}
