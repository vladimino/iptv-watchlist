#!/usr/bin/env node
// AIR-902 (ADR 0246 G2, Stage A): the thin OPERATOR SEAM of the Personal baseline freeze and import. DORMANT, PREPARED OFFLINE: the Worker, a deploy, a Task and a flag never run it,
// and merging it authorizes nothing. It adds NO collector, runner or transport of its own: it composes the existing pieces and nothing else.
//   * transport: the shared D1 HTTP adapter (scripts/d1-adapter.mjs) and the shared production binding/target pins (scripts/published-epg-production.mjs), the same ones the other
//     operators (and AIR-901's raw Watchlist inventory) use; credentials come from the environment (see the `iptv-credentials` skill) and are never printed;
//   * freeze: collectFreezeRaw (src/personal-baseline-freeze.js), over a READ-ONLY binding that refuses every non-SELECT statement and every batch;
//   * import: createImportRun / classifyChunk / verifyImported (src/personal-baseline-import.js) over the one write path, the adapter's atomic {batch}; a write is never retried.
// Commands (default `--print-pins`, which is offline):
//   --print-pins                                         offline: the operator's executable pins (its own bytes and the transitive closure of its imports)
//   --status --target iptv                               read-only: schema version, Personal stage rows, Personal table counts, the Personal-relevant authority markers
//   --freeze --target iptv --out raw.json --confirm freeze --manifest-sha256 <pin>
//                                                        read-only: runs collectFreezeRaw and writes raw.json (create-only; an existing file refuses)
//   --import-check --target iptv --bundle bundle.json --package package.json --package-digest <h> --manifest-sha256 <pin>
//                                                        read-only: classifies every chunk and, once all are applied, runs the whole-package acceptance
//   --import-apply --target iptv --bundle bundle.json --package package.json --package-digest <h> --manifest-sha256 <pin> --confirm apply [--stop-after N]
//                                                        writes: preflights the whole package, then writes chunk by chunk in order; every chunk is read back; stops on the first refusal
// `--freeze`, `--import-check` and `--import-apply` each need their OWN exact owner approval (runbook sections 3 and 5); a pin that differs from the executing bytes refuses `pin_mismatch`.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,renderSql} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,STATEMENT_BYTES,trackProductionWrites} from './published-epg-production.mjs';
import {planPersonalBaseline} from '../src/personal-baseline.js';
import {collectFreezeRaw,isReadOnlyStatement,manifestDigest} from '../src/personal-baseline-freeze.js';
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
const OPTIONS={'--target':'target','--out':'out','--bundle':'bundle','--package':'package','--package-digest':'packageDigest','--manifest-sha256':'manifestSha256','--confirm':'confirm','--stop-after':'stopAfter'};
const COMMANDS=['--print-pins','--status','--freeze','--import-check','--import-apply'];
const hex=value=>/^[0-9a-f]{64}$/.test(value||'');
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
 const allowed={'print-pins':[],status:['target'],freeze:['target','out','confirm','manifestSha256'],
  'import-check':['target','bundle','package','packageDigest','manifestSha256'],'import-apply':['target','bundle','package','packageDigest','manifestSha256','confirm','stopAfter']}[command];
 if(Object.keys(parsed).some(key=>!allowed.includes(key)))throw new OperatorStop('usage',2);
 if(command==='print-pins')return {command,params:{}};
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(command==='status')return {command,params:{}};
 if(!hex(parsed.manifestSha256))throw new OperatorStop('usage',2);
 if(command==='freeze'){
  if(parsed.confirm!=='freeze')throw new OperatorStop('confirm',2);
  if(!parsed.out)throw new OperatorStop('usage',2);
  return {command,params:{out:parsed.out,manifestSha256:parsed.manifestSha256}};
 }
 if(!parsed.bundle||!parsed.package||!hex(parsed.packageDigest))throw new OperatorStop('usage',2);
 const params={bundle:parsed.bundle,package:parsed.package,packageDigest:parsed.packageDigest,manifestSha256:parsed.manifestSha256};
 if(command==='import-apply'){
  if(parsed.confirm!=='apply')throw new OperatorStop('confirm',2);
  if(parsed.stopAfter!==undefined){if(!/^[1-9]\d*$/.test(parsed.stopAfter))throw new OperatorStop('usage',2);params.stopAfter=Number(parsed.stopAfter);}
 }
 return {command,params};
}

// ---- bindings ----
// The binding every read goes through. Reads are strict (an answer without a result array is an error, never an empty table). When `writable` is false the binding
// refuses every non-SELECT statement and every batch that is not made of SELECTs, so a read-only command cannot write by construction.
export function guardedBinding(inner,{writable,onBatch=null}){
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
   if(onBatch&&!reads)onBatch(statements);
   return inner.batch(statements);
  },
 };
}
// Production: the shared adapter and binding. The read path uses the adapter's strict read; writes go through the adapter's atomic {batch} and are tracked, never retried.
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

// ---- read-only facts ----
const tablesOf=async db=>new Set((await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").bind().all()).results.map(row=>row.name));
const one=async(db,sql,key)=>{const row=await db.prepare(sql).bind().first();const value=Number(row?.[key]);if(!row||!Number.isInteger(value)||value<0)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});return value;};
export async function statusFacts(db){
 const contract=(await db.prepare('SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version').bind().all()).results;
 const schemaVersion=contract.length===1&&num(contract[0].id)===1&&contract[0].kind==='integer'?Number(contract[0].version):null;
 const tables=await tablesOf(db);
 const counts={};
 for(const name of PERSONAL_TABLES)counts[name]=tables.has(name)?await one(db,'SELECT COUNT(*) AS n FROM '+name,'n'):null;
 const stage=tables.has('personal_stage')?(await db.prepare('SELECT stage, state, generation, flip_generation FROM personal_stage ORDER BY stage').bind().all()).results:null;
 const markers={};
 for(const name of [...tables].filter(item=>item.endsWith('_authority')).sort())markers[name]=(await db.prepare('SELECT * FROM '+name).bind().all()).results;
 return {schemaVersion,counts,stage,stageDigest:sha256(stable(stage)),markers,markersDigest:sha256(stable(markers))};
}
// The Stage A precondition of the import (runbook section 5): the 0073 objects are present, Stage A has no row or a closed, never-flipped one.
export function importPrecondition(facts){
 if(facts.schemaVersion===null||facts.schemaVersion<MIN_SCHEMA_VERSION||PERSONAL_TABLES.some(name=>facts.counts[name]===null))throw new OperatorStop('schema_not_ready',3,{schemaVersion:facts.schemaVersion});
 const rows=(facts.stage||[]).filter(row=>row.stage==='A');
 if(rows.some(row=>row.state!=='closed'||row.flip_generation!==null))throw new OperatorStop('stage_not_closed',3);
}

// ---- inputs ----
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

async function execute(command,{db,ctx,params,root,adapter}){
 if(command==='status')return {command,facts:await statusFacts(db)};
 checkPin(params,root);
 if(command==='freeze'){
  if(fs.existsSync(params.out))throw new OperatorStop('out_exists',2);
  const raw=await collectFreezeRaw(db);
  const text=JSON.stringify(raw,null,1)+'\n';
  fs.writeFileSync(params.out,text,{flag:'wx'});
  return {command,out:params.out,rawSha256:sha256(text),bytes:Buffer.byteLength(text,'utf8'),pins:{before:raw.pins.before,after:raw.pins.after},readOnly:true};
 }
 const {pkg,plan}=await loadInputs(params);
 const before=await statusFacts(db);
 importPrecondition(before);
 if(command==='import-check'){
  const states=[];
  for(const chunk of pkg.chunks){const state=await classifyChunk(db,chunk);states.push({chunk:chunk.no,state:state.state});}
  const applied=states.filter(item=>item.state==='applied').length;
  const accepted=applied===pkg.chunks.length?await verifyImported(db,pkg):null;
  return {command,chunks:pkg.chunks.length,applied,states:states.filter(item=>item.state!=='applied'&&item.state!=='absent'),absent:states.filter(item=>item.state==='absent').length,acceptance:accepted,readOnly:true};
 }
 // import-apply: the preflight, the writes and the readback are the run object's; the operator adds the operation log, the stage-row invariant and the final acceptance.
 const run=await createImportRun(pkg,plan,{packageDigest:params.packageDigest});
 const results=await run.resume(db,params.stopAfter===undefined?{}:{stopAfter:params.stopAfter});
 ctx.results=results;
 const after=await statusFacts(db);
 if(after.stageDigest!==before.stageDigest)throw new OperatorStop('stage_row_changed',3);
 const complete=results.length===pkg.chunks.length;
 const acceptance=complete?await verifyImported(db,pkg):null;
 return {command,chunks:pkg.chunks.length,results,complete,acceptance,beforeCounts:before.counts,afterCounts:after.counts,stageDigestUnchanged:true,batches:adapter?.stats?.batches??null};
}

export async function runPersonalBaselineProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,root=ROOT}={}){
 const ctx={writeState:'none',log:[],results:null,bookmark:null};
 let parsed=null;
 try{
  parsed=parseArgs(argv);
  if(parsed.command==='print-pins')return {exit:0,result:{command:'print-pins',offline:true,manifestSha256:manifestSha256(root),dependencies:executionClosure(root)}};
  const writable=parsed.command==='import-apply';
  let inner,adapter=null,target=null;
  const mark=()=>{ctx.writeState='unknown';};
  if(deps){inner=deps.binding;adapter=deps.adapter??null;}
  else{
   target=productionTarget(env);
   adapter=trackProductionWrites(createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl,retries:0}),ctx);
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   inner=productionInner(adapter);
  }
  const db=guardedBinding(inner,{writable,onBatch:deps?mark:null});
  if(writable&&target){ctx.bookmark=await readBookmark(target,fetchImpl);}
  const result=await execute(parsed.command,{db,ctx,params:parsed.params,root,adapter});
  if(deps&&writable&&ctx.writeState==='unknown')ctx.writeState='committed';
  let bookmarkAfter=null;
  if(writable&&target)try{bookmarkAfter=await readBookmark(target,fetchImpl);}catch{bookmarkAfter=null;}
  return {exit:0,result:{...result,writeState:writable?(ctx.writeState==='none'?'none':'committed'):'none',writes:writable&&ctx.writeState!=='none',...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(bookmarkAfter?{bookmarkAfter}:{})}};
 }catch(error){
  const stop=error?.code&&typeof error.code==='string'&&!(error instanceof OperatorStop)?new OperatorStop(error.code,3,{message:String(error.message).slice(0,300)}):normalize(error);
  const any=ctx.writeState!=='none';
  return {exit:stop.exit,result:{reason:stop.reason,writeState:any?(ctx.writeState==='unknown'?'unknown':'committed'):'none',writes:any?null:false,...(any?{retry:false,note:'reconcile with --import-check before any further run'}:{}),
   ...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(Object.keys(stop.details||{}).length?{details:stop.details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runPersonalBaselineProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
