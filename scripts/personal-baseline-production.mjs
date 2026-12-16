#!/usr/bin/env node
// AIR-902 (ADR 0246 G2, Stage A): the thin OPERATOR SEAM of the Personal baseline freeze and import. DORMANT, PREPARED OFFLINE: the Worker, a deploy, a Task and a flag never run it,
// and merging it authorizes nothing. It adds NO collector, runner or transport of its own: it composes the existing pieces and nothing else.
//   * transport: the shared D1 HTTP adapter (scripts/d1-adapter.mjs) and the shared production binding/target pins (scripts/published-epg-production.mjs), the same ones the other
//     operators (and AIR-901's raw Watchlist inventory) use; credentials come from the environment (see the `iptv-credentials` skill) and are never printed;
//   * freeze: collectFreezeRaw (src/personal-baseline-freeze.js), over a READ-ONLY binding that refuses every non-SELECT statement and every batch;
//   * import: createImportRun / classifyChunk / verifyImported (src/personal-baseline-import.js) over the one write path, the adapter's atomic {batch}; a write is never retried.
//     The write state is reported from per-chunk receipts (proven applied, applied after error, proven not applied, unknown), not from a transport flag.
// Commands (default `--print-pins`, which is offline). Every local check (pin, inputs, output paths) precedes the first remote request:
//   --print-pins                                         offline: the operator's executable pins (its own bytes and the transitive closure of its imports)
//   --status --target iptv                               read-only: schema version, Personal counts and stage rows, the ratings authority and the freeze's authority pins
//   --freeze --target iptv --out raw.json --id <manifest id> --at <ISO instant> --confirm freeze --manifest-sha256 <pin>
//                                                        read-only: collectFreezeRaw, validated by the accepted assembler; writes raw.json (0600, create-only), or a refusal and raw.json.rejected
//   --recovery-capture --target iptv --out capture.json --confirm recovery-capture --manifest-sha256 <pin>
//                                                        read-only (AIR-903): two-pass SELECT-only capture of the five Personal baseline tables with the guard, stage and ratings pins, checked against the reviewed
//                                                        accepted AIR-902 commitment (src/personal-baseline-recovery-capture.js); writes capture.json (0600, create-only) or, on a mismatch, capture.json.rejected. No retry.
//   --import-check --target iptv --bundle bundle.json --package package.json --package-digest <h> --manifest-sha256 <pin>
//                                                        read-only: typed verdict ready | resumable | applied (exit 0) or a typed refusal (exit 3)
//   --import-apply ... --confirm apply --receipts <file> [--stop-after N]
//                                                        writes: whole-package preflight, then chunk by chunk with per-write authority checks, readback and receipts; stops on the first refusal
// `--freeze`, `--import-check` and `--import-apply` each need their OWN exact owner approval (runbook sections 3 and 5); a pin that differs from the executing bytes refuses `pin_mismatch`.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error,renderSql} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,STATEMENT_BYTES} from './published-epg-production.mjs';
import {planPersonalBaseline} from '../src/personal-baseline.js';
import {collectRecoveryCapture,recoverFromCapture} from '../src/personal-baseline-recovery-capture.js';
import {assembleFreezeBundle,collectFreezeRaw,FREEZE_READS,isReadOnlyStatement,manifestDigest} from '../src/personal-baseline-freeze.js';
import {classifyChunk,createImportRun,verifyImported,verifyPackage} from '../src/personal-baseline-import.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>JSON.stringify(value,(key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item);
const num=value=>value===null||value===undefined?null:Number(value);
export const OPERATOR_PATH=fileURLToPath(import.meta.url);
export const MIN_SCHEMA_VERSION=73;
export const PERSONAL_TABLES=['personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage','personal_guard','personal_stage'];

// ---- executable pins: the operator's own bytes and the transitive closure of its static relative imports, each by SHA-256 ----
const importsOf=text=>[...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map(match=>match[1]||match[2]);
export function executionClosure(root=ROOT){
 const rootDir=path.resolve(root),seen=new Map();
 const visit=file=>{
  const relative=path.relative(rootDir,file).split(path.sep).join('/');
  if(seen.has(relative))return;
  let bytes;try{bytes=fs.readFileSync(file);}catch{throw new OperatorStop('dependency_missing',3,{file:relative});}
  seen.set(relative,sha256(bytes));
  if(!/\.m?js$/.test(file))return;
  for(const target of importsOf(bytes.toString('utf8')))visit(path.resolve(path.dirname(file),target));
 };
 visit(path.join(rootDir,'scripts/personal-baseline-production.mjs'));
 return [...seen].sort(([a],[b])=>a<b?-1:1).map(([file,digest])=>file+' '+digest);
}
export const manifestText=(root=ROOT)=>'personal-baseline-production\n'+executionClosure(root).map(line=>'dep '+line+'\n').join('');
export const manifestSha256=(root=ROOT)=>sha256(manifestText(root));

// ---- arguments ----
const OPTIONS={'--target':'target','--out':'out','--id':'id','--at':'at','--bundle':'bundle','--package':'package','--package-digest':'packageDigest','--manifest-sha256':'manifestSha256','--confirm':'confirm','--stop-after':'stopAfter','--receipts':'receipts'};
const COMMANDS=['--print-pins','--status','--freeze','--recovery-capture','--import-check','--import-apply'];
const hex=value=>/^[0-9a-f]{64}$/.test(value||'');
const ISO_INSTANT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>COMMANDS.includes(arg));
 if(commands.length>1)throw new OperatorStop('usage',2);
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(COMMANDS.includes(arg))continue;
  if(!OPTIONS[arg])throw new OperatorStop('usage',2);
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new OperatorStop('usage',2);
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands.length?commands[0].slice(2):'print-pins';
 const allowed={'print-pins':[],status:['target'],freeze:['target','out','id','at','confirm','manifestSha256'],'recovery-capture':['target','out','confirm','manifestSha256'],
  'import-check':['target','bundle','package','packageDigest','manifestSha256'],'import-apply':['target','bundle','package','packageDigest','manifestSha256','confirm','stopAfter','receipts']}[command];
 if(Object.keys(parsed).some(key=>!allowed.includes(key)))throw new OperatorStop('usage',2);
 if(command==='print-pins')return {command,params:{}};
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(command==='status')return {command,params:{}};
 if(!hex(parsed.manifestSha256))throw new OperatorStop('usage',2);
 if(command==='recovery-capture'){
  if(parsed.confirm!=='recovery-capture')throw new OperatorStop('confirm',2);
  if(!parsed.out)throw new OperatorStop('usage',2);
  return {command,params:{out:parsed.out,manifestSha256:parsed.manifestSha256}};
 }
 if(command==='freeze'){
  if(parsed.confirm!=='freeze')throw new OperatorStop('confirm',2);
  // the manifest id and instant the freeze is VALIDATED with (the same two values the offline assembly must then use)
  if(!parsed.out||!parsed.id||!ISO_INSTANT.test(parsed.at||'')||Number.isNaN(Date.parse(parsed.at)))throw new OperatorStop('usage',2);
  return {command,params:{out:parsed.out,id:parsed.id,at:parsed.at,manifestSha256:parsed.manifestSha256}};
 }
 if(!parsed.bundle||!parsed.package||!hex(parsed.packageDigest))throw new OperatorStop('usage',2);
 const params={bundle:parsed.bundle,package:parsed.package,packageDigest:parsed.packageDigest,manifestSha256:parsed.manifestSha256};
 if(command==='import-apply'){
  if(parsed.confirm!=='apply')throw new OperatorStop('confirm',2);
  if(!parsed.receipts)throw new OperatorStop('usage',2);
  params.receipts=parsed.receipts;
  // The reviewed bound of the operation: absent = every chunk of the approved package; otherwise exactly this many chunks (a positive safe integer).
  if(parsed.stopAfter!==undefined){
   if(!/^[1-9]\d*$/.test(parsed.stopAfter)||!Number.isSafeInteger(Number(parsed.stopAfter)))throw new OperatorStop('usage',2);
   params.stopAfter=Number(parsed.stopAfter);
  }
 }
 return {command,params};
}

// ---- bindings ----
export function uncertainTransport(error){
 for(let current=error,depth=0;current&&depth<6;depth++,current=current.cause)if(current instanceof D1Error&&current.kind==='write_uncertain')return true;
 return false;
}
// The binding every read goes through. Reads are strict (an answer without a result array is an error, never an empty table). When `writable` is false the binding
// refuses every non-SELECT statement and every batch that is not made of SELECTs, so a read-only command cannot write by construction. `beforeWrite` (apply only) runs
// before EVERY write batch is sent and may refuse it.
export function guardedBinding(inner,{writable,beforeWrite=null}){
 const strictAll=async bound=>{
  const answer=await bound.all();
  if(!answer||!Array.isArray(answer.results))throw new OperatorStop('unknown_state',3,{reason:'malformed_read'});
  return answer;
 };
 return {
  prepare(sql){
   if(!writable&&!isReadOnlyStatement(sql))throw new OperatorStop('not_read_only',3);
   const bind=(...params)=>{
    const bound=inner.prepare(sql).bind(...params);
    return {...bound,text:bound.text??renderSql(sql,params),all:()=>strictAll(bound),async first(){return (await strictAll(bound)).results[0]??null;}};
   };
   // the shape D1 also offers: `first()` / `all()` straight on the prepared statement
   return {bind,first:()=>bind().first(),all:()=>bind().all()};
  },
  async batch(statements){
   const reads=statements.length>0&&statements.every(item=>isReadOnlyStatement(String(item?.text??'')));
   if(!writable&&!reads)throw new OperatorStop('not_read_only',3);
   // a batch of SELECTs is a read (the chunk classification), never a write
   if(!reads&&beforeWrite)await beforeWrite(statements);
   try{return await inner.batch(statements);}
   catch(error){
    // a failure whose request may still be in flight (the adapter's `write_uncertain`: a lost reply, a timeout, a transient status, a response that does not prove every statement) is marked
    // so the runner never reads an absent readback after it as a proven rollback
    if(!reads&&uncertainTransport(error))error.outcomeUncertain=true;
    throw error;
   }
  },
 };
}
// Production: the shared adapter and binding. The read path uses the adapter's strict read; writes go through the adapter's atomic {batch}, never retried.
export function productionInner(adapter){
 const shared=createPublishedBinding(adapter);
 return {
  prepare(sql){return {bind(...params){
   const text=renderSql(sql,params);
   if(Buffer.byteLength(text,'utf8')>STATEMENT_BYTES)throw new OperatorStop('batch_too_large',3);
   return {text,async all(){return {results:await adapter.allStrict(sql,params)};},async first(){return (await adapter.allStrict(sql,params))[0]??null;}};
  }};},
  batch:statements=>shared.batch(statements),
 };
}

// ---- read-only facts (scoped: the markers this operation depends on, with explicit columns) ----
const tablesOf=async db=>new Set((await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").bind().all()).results.map(row=>row.name));
const one=async(db,sql,key)=>{const row=await db.prepare(sql).bind().first();const value=Number(row?.[key]);if(!row||!Number.isInteger(value)||value<0)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});return value;};
const rowsOf=async(db,[sql,params=[]])=>(await db.prepare(sql).bind(...params).all()).results;
// The legacy ratings authority must be a valid singleton. `open` is judged on mode and cutover only: the generation is recorded, never pinned (legacy writers keep moving it).
export async function ratingsAuthority(db){
 const rows=await rowsOf(db,['SELECT id, mode, cutover, generation FROM ratings_domain_authority']);
 if(rows.length!==1||Number(rows[0].id)!==1||!Number.isInteger(Number(rows[0].generation)))return {valid:false,open:false};
 const row=rows[0];
 return {valid:true,mode:String(row.mode),cutover:String(row.cutover),generation:Number(row.generation),open:row.mode==='d1'&&row.cutover==='open'};
}
export async function stageRows(db){return rowsOf(db,['SELECT stage, state, generation, flip_generation FROM personal_stage ORDER BY stage']);}
export async function statusFacts(db){
 const contract=(await db.prepare('SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version').bind().all()).results;
 const schemaVersion=contract.length===1&&num(contract[0].id)===1&&contract[0].kind==='integer'?Number(contract[0].version):null;
 const tables=await tablesOf(db);
 const counts={};
 for(const name of PERSONAL_TABLES)counts[name]=tables.has(name)?await one(db,'SELECT COUNT(*) AS n FROM '+name,'n'):null;
 const stage=tables.has('personal_stage')?await stageRows(db):null;
 const ratings=tables.has('ratings_domain_authority')?await ratingsAuthority(db):null;
 const claimAuthority=tables.has('film_person_authority')?await rowsOf(db,FREEZE_READS.claimAuthority()):null;
 const watchlistPointer=tables.has('watchlist_current')?await rowsOf(db,FREEZE_READS.watchlistCurrent()):null;
 return {schemaVersion,counts,stage,stageDigest:sha256(stable(stage)),ratings,claimAuthority,watchlistPointer};
}
// The Stage A precondition of the import (runbook section 5): the 0073 objects are present, the legacy ratings authority is a valid d1/open singleton, and Stage A has no row or a closed, never-flipped one.
export function stageProblem(stage){
 const rows=(stage||[]).filter(row=>row.stage==='A');
 return rows.some(row=>row.state!=='closed'||row.flip_generation!==null)?'stage_not_closed':null;
}
export function importPrecondition(facts){
 if(facts.schemaVersion===null||facts.schemaVersion<MIN_SCHEMA_VERSION||PERSONAL_TABLES.some(name=>facts.counts[name]===null))throw new OperatorStop('schema_not_ready',3,{schemaVersion:facts.schemaVersion});
 if(!facts.ratings||!facts.ratings.open)throw new OperatorStop('ratings_authority_not_open',3,{valid:facts.ratings?.valid??false,mode:facts.ratings?.mode??null,cutover:facts.ratings?.cutover??null});
 const problem=stageProblem(facts.stage);if(problem)throw new OperatorStop(problem,3);
}

// ---- inputs (local; verified before any remote request) ----
const readJson=file=>{let text;try{text=fs.readFileSync(file,'utf8');}catch{throw new OperatorStop('input_unreadable',2);}try{return JSON.parse(text);}catch{throw new OperatorStop('input_invalid',2);}};
// The package is only ever executed against the plan REGENERATED from the frozen bundle, and the bundle's whole-manifest digest must be the one the package pinned.
async function loadInputs(params){
 const bundle=readJson(params.bundle),pkg=readJson(params.package);
 const plan=await planPersonalBaseline(bundle);
 if(pkg.packageDigest!==params.packageDigest)throw new OperatorStop('package_digest_mismatch',3);
 if(pkg.manifestDigest!==await manifestDigest(bundle))throw new OperatorStop('manifest_digest_mismatch',3);
 await verifyPackage(pkg,plan);
 return {pkg,plan};
}
const checkPin=(params,root)=>{if(params.manifestSha256!==manifestSha256(root))throw new OperatorStop('pin_mismatch',3);};
// Private, create-only files: the raw freeze and the receipts are personal data or evidence (0600, `wx`).
const createPrivate=(file,text)=>fs.writeFileSync(file,text,{flag:'wx',mode:0o600});
const REJECTED=out=>out+'.rejected';

// ---- the verdict of a whole-package classification (the same shape rule as the run's preflight) ----
export function packageVerdict(states){
 let firstAbsent=states.length;
 for(let no=0;no<states.length;no++){
  const state=states[no];
  if(state==='applied'){if(firstAbsent<states.length)return {verdict:'refused',reason:'out_of_order',chunk:no};}
  else if(state==='absent'){if(firstAbsent===states.length)firstAbsent=no;}
  else return {verdict:'refused',reason:'chunk_'+state,chunk:no};
 }
 if(firstAbsent===states.length)return {verdict:'applied',reason:null,firstAbsent};
 return {verdict:firstAbsent===0?'ready':'resumable',reason:null,firstAbsent};
}
const acceptanceView=acceptance=>acceptance&&{complete:acceptance.complete,chunks:acceptance.chunks,applied:acceptance.applied,settled:acceptance.settled,extraRows:acceptance.extraRows,parity:acceptance.parity,bad:acceptance.bad};

// ---- the write report: derived from per-chunk receipts, never from a transport flag ----
export function writeReport(receipts,failure){
 const applied=receipts.filter(item=>item.outcome==='applied'||item.outcome==='applied_after_error');
 const unknown=receipts.some(item=>item.outcome==='chunk_outcome_unknown');
 const inconsistent=receipts.some(item=>item.outcome==='chunk_partial'||item.outcome==='chunk_conflict'||item.outcome==='chunk_absent');
 let writeState='none';
 if(unknown)writeState='unknown';
 else if(inconsistent)writeState='inconsistent';
 else if(applied.length)writeState=failure?'partial':'committed';
 // `writes` is true only when committed writes are PROVEN; an unproven outcome is null (never false, never true); the committed count is reported separately
 return {writeState,writes:writeState==='none'?false:(writeState==='committed'||writeState==='partial')?true:null,
  committedChunks:applied.length,appliedAfterError:applied.filter(item=>item.outcome==='applied_after_error').length,
  lastChunk:receipts.length?receipts.at(-1):null,
  ...(writeState==='none'||writeState==='committed'?{}:{retry:false,note:'reconcile with --import-check before any further run'})};
}

async function execute(command,{db,reader,ctx,params,inputs,accepted}){
 if(command==='status')return {command,facts:await statusFacts(db)};
 if(command==='recovery-capture'){
  const capture=await collectRecoveryCapture(db);
  let evidence;
  try{evidence=await recoverFromCapture(capture,accepted);}
  catch(error){
   const rejected=REJECTED(params.out);createPrivate(rejected,JSON.stringify(capture)+'\n');
   throw new OperatorStop(typeof error?.code==='string'?error.code:'recovery_refused',3,{rejectedCapture:rejected});
  }
  const {baselineRows,...summary}=evidence;
  const text=JSON.stringify({kind:'recovery_capture',tables:capture.tables,evidence:summary})+'\n';
  createPrivate(params.out,text);
  return {command,recovered:true,out:params.out,mode:'0600',captureSha256:sha256(text),bytes:Buffer.byteLength(text,'utf8'),packageDigest:evidence.packageDigest,chunks:evidence.chunks,rows:evidence.rows,counts:evidence.counts,rowSets:capture.rowSets,pins:capture.pins,readOnly:true};
 }
 if(command==='freeze'){
  const raw=await collectFreezeRaw(db);
  const text=JSON.stringify(raw,null,1)+'\n';
  // raw capture is NOT a validated freeze: the accepted assembler judges stability, completeness and consistency; a refusal keeps the raw privately for diagnosis
  let bundle;
  try{bundle=await assembleFreezeBundle(raw,{manifestId:params.id,frozenAt:params.at});}
  catch(error){
   const rejected=REJECTED(params.out);createPrivate(rejected,text);
   throw new OperatorStop(typeof error?.code==='string'?error.code:'freeze_refused',3,{rejectedRaw:rejected,rawSha256:sha256(text)});
  }
  createPrivate(params.out,text);
  return {command,validated:true,out:params.out,mode:'0600',rawSha256:sha256(text),bytes:Buffer.byteLength(text,'utf8'),manifestId:params.id,frozenAt:params.at,manifestDigest:await manifestDigest(bundle),pins:{before:raw.pins.before,after:raw.pins.after},readOnly:true};
 }
 const {pkg,plan}=inputs;
 const before=await statusFacts(db);
 importPrecondition(before);
 if(command==='import-check'){
  const states=[];
  for(const chunk of pkg.chunks)states.push((await classifyChunk(db,chunk)).state);
  const shape=packageVerdict(states);
  let acceptance=null,verdict=shape.verdict,reason=shape.reason;
  if(verdict==='applied'){
   acceptance=await verifyImported(db,pkg);
   if(!acceptance.complete){verdict='refused';reason='acceptance_failed';}
   else{
    // the applied verdict is judged against the authority and stage read AFTER the acceptance reads
    const ratings=await ratingsAuthority(db),stage=stageProblem(await stageRows(db));
    if(!ratings.open)throw new OperatorStop('ratings_authority_changed',3,{mode:ratings.mode??null,cutover:ratings.cutover??null});
    if(stage)throw new OperatorStop(stage,3);
   }
  }
  if(verdict==='refused')throw new OperatorStop(reason,3,{verdict,chunk:shape.chunk??null,acceptance:acceptanceView(acceptance),chunks:pkg.chunks.length});
  return {command,verdict,chunks:pkg.chunks.length,applied:states.filter(state=>state==='applied').length,absent:states.filter(state=>state==='absent').length,acceptance:acceptanceView(acceptance),readOnly:true};
 }
 // import-apply: the preflight, the writes and the per-chunk readback are the run object's; the operator adds the per-write authority check, the receipts, the stage invariant and the final acceptance.
 const run=await createImportRun(pkg,plan,{packageDigest:params.packageDigest});
 const onReceipt=receipt=>{
  const entry={n:ctx.receipts.length+1,at:new Date().toISOString(),...receipt};
  ctx.receipts.push(entry);
  fs.appendFileSync(params.receipts,JSON.stringify(entry)+'\n');
  // a lost or errored reply that the readback proved applied is recorded and then STOPS the run: the transport misbehaved and a person decides
  if(receipt.outcome==='applied_after_error')throw new OperatorStop('lost_reply_applied_after_error',3,{chunk:receipt.chunk});
 };
 const results=await run.resume(db,{...(params.stopAfter===undefined?{}:{stopAfter:params.stopAfter}),onReceipt});
 ctx.runDone=true;
 // The final authority and stage check runs AFTER the last read of the operation (the acceptance included): a hold or stage change at any earlier moment, acceptance reads
 // included, is never reported as success. The ratings generation is not compared.
 const finalCheck=async()=>{
  const afterRatings=await ratingsAuthority(reader),afterStage=await stageRows(reader);
  if(!afterRatings.open)throw new OperatorStop('ratings_authority_changed',3,{mode:afterRatings.mode??null,cutover:afterRatings.cutover??null});
  if(sha256(stable(afterStage))!==before.stageDigest)throw new OperatorStop('stage_row_changed',3);
  return afterRatings;
 };
 const complete=results.length===pkg.chunks.length;
 const bound={chunks:pkg.chunks.length,stopAfter:params.stopAfter??null};
 if(!complete)return {command,verdict:'bounded_partial',complete:false,bound,results,ratingsAuthority:{before:before.ratings,after:await finalCheck()},stageUnchanged:true};
 const acceptance=await verifyImported(db,pkg);
 const afterRatings=await finalCheck();
 if(!acceptance.complete)throw new OperatorStop('acceptance_failed',3,{acceptance:acceptanceView(acceptance)});
 return {command,verdict:'applied',complete:true,bound,results,acceptance:acceptanceView(acceptance),beforeCounts:before.counts,ratingsAuthority:{before:before.ratings,after:afterRatings},stageUnchanged:true};
}

export async function runPersonalBaselineProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,root=ROOT}={}){
 const ctx={receipts:[],bookmark:null,hookStop:null,runDone:false};
 let parsed=null,target=null;
 try{
  parsed=parseArgs(argv);
  if(parsed.command==='print-pins')return {exit:0,result:{command:'print-pins',offline:true,manifestSha256:manifestSha256(root),dependencies:executionClosure(root)}};
  const {command,params}=parsed;
  // every local check precedes the first remote request: the pin, the inputs and the output paths
  if(command!=='status')checkPin(params,root);
  const inputs=command==='import-check'||command==='import-apply'?await loadInputs(params):null;
  if((command==='freeze'||command==='recovery-capture')&&(fs.existsSync(params.out)||fs.existsSync(REJECTED(params.out))))throw new OperatorStop('out_exists',2);
  if(command==='import-apply'){
   if(fs.existsSync(params.receipts))throw new OperatorStop('out_exists',2);
   createPrivate(params.receipts,'');
  }
  const writable=command==='import-apply';
  let inner,adapter=null;
  if(deps){inner=deps.binding;}
  else{
   target=productionTarget(env);
   adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl,retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   inner=productionInner(adapter);
  }
  const reader=guardedBinding(inner,{writable:false});
  // before EVERY write batch: the legacy ratings authority is still d1/open and Stage A is still closed (the in-batch guard enforces the same inside the atomic batch)
  const beforeWrite=async()=>{
   try{
    const ratings=await ratingsAuthority(reader);
    if(!ratings.open)throw new OperatorStop('ratings_authority_not_open',3,{valid:ratings.valid,mode:ratings.mode??null,cutover:ratings.cutover??null});
    const problem=stageProblem(await stageRows(reader));if(problem)throw new OperatorStop(problem,3);
   }catch(error){ctx.hookStop=error instanceof OperatorStop?error:normalize(error);throw ctx.hookStop;}
  };
  const db=guardedBinding(inner,{writable,beforeWrite});
  if(writable&&target)ctx.bookmark=await readBookmark(target,fetchImpl);
  const result=await execute(command,{db,reader,ctx,params,inputs,accepted:deps?.accepted});
  const out={...result};
  if(writable){
   const report=writeReport(ctx.receipts,false);
   Object.assign(out,report);
   if(ctx.bookmark)out.bookmarkBefore=ctx.bookmark;
   if(target&&report.writes){
    try{out.bookmarkAfter=await readBookmark(target,fetchImpl);}
    catch{return {exit:3,result:{reason:'recovery_evidence_incomplete',...out,recovery_evidence_incomplete:true,retry:false}};}
   }
  }else out.writeState='none';
  return {exit:0,result:out};
 }catch(error){
  // a refusal raised before the write by the per-write authority check surfaces as the runner's proven-not-applied chunk failure: report the typed cause
  const stop=ctx.hookStop&&error?.code==='chunk_failed'?ctx.hookStop:(error?.code&&typeof error.code==='string'&&!(error instanceof OperatorStop)?new OperatorStop(error.code,3,{message:String(error.message).slice(0,300)}):normalize(error));
  const report=parsed?.command==='import-apply'?writeReport(ctx.receipts,!ctx.runDone):{writeState:'none',writes:false};
  const result={reason:stop.reason,...report,...(parsed?.command==='import-apply'&&ctx.receipts.length?{retry:false}:{}),...(ctx.receipts.length?{receipts:ctx.receipts}:{}),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{})};
  // a write MAY have happened whenever it is not proven absent (`writes` true or null): recovery evidence is read then, never retried
  if(parsed?.command==='import-apply'&&target&&report.writes!==false){
   try{result.bookmarkAfter=await readBookmark(target,fetchImpl);}catch{result.recovery_evidence_incomplete=true;}
  }
  if(Object.keys(stop.details||{}).length)result.details=stop.details;
  return {exit:stop.exit,result};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runPersonalBaselineProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
