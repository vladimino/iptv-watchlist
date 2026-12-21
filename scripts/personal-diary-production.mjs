#!/usr/bin/env node
// AIR-906 (ADR 0246 G2, Stage B): the thin OPERATOR SEAM of the Personal Diary freeze and create-only import.
// DORMANT, PREPARED OFFLINE: the Worker, a deploy, a Task and a flag never run it, and merging it authorizes nothing.
// It adds NO collector, runner or transport of its own: it composes the existing pieces and nothing else.
//   * transport: the shared D1 HTTP adapter (scripts/d1-adapter.mjs) and the shared production binding/target pins
//     (scripts/published-epg-production.mjs), the same ones the Stage A G2 operator uses;
//   * freeze: collectFreezeRaw (src/personal-diary-freeze.js), over a READ-ONLY binding that refuses every non-SELECT;
//   * import: createImportRun / classifyChunk / verifyImported (src/personal-diary-import.js) over the adapter's atomic
//     {batch}; a write is never retried. Chunks stay create-only, the cursor is last, and every chunk is read back.
// Default (no command) is offline `--print-pins` with liveExecution false. `--import-apply` is the only write command
// and refuses unless an exact L3 GO names the freeze pins, file hashes, plan/package digests, `at`, chunk size and
// chunk count. This delivery does not execute a production import and does not flip Stage B.
//
// Commands:
//   --print-pins
//   --status --target iptv
//   --freeze --target iptv --out raw.json --id <manifest id> --at <ISO instant> --confirm freeze --manifest-sha256 <pin>
//   --import-check --target iptv ... GO pins ... --manifest-sha256 <pin>
//   --import-apply ... --confirm apply --receipts <file> [--stop-after N]
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error,renderSql} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,STATEMENT_BYTES} from './published-epg-production.mjs';
import {canonicalJson} from '../src/personal-baseline.js';
import {assembleFreezeBundle,collectFreezeRaw,isReadOnlyStatement,manifestDigest} from '../src/personal-diary-freeze.js';
import {classifyChunk,createImportRun,planDiaryBaseline,verifyImported,verifyPackage,verifyPlan} from '../src/personal-diary-import.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>JSON.stringify(value,(key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item);
const num=value=>value===null||value===undefined?null:Number(value);
export const OPERATOR_PATH=fileURLToPath(import.meta.url);
export const MIN_SCHEMA_VERSION=73;
export const DIARY_TABLES=['personal_viewing','personal_removal_lookup','personal_removal_ref','personal_removal_control','personal_diary_cursor','personal_fact','personal_guard','personal_stage'];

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
 visit(path.join(rootDir,'scripts/personal-diary-production.mjs'));
 return [...seen].sort(([a],[b])=>a<b?-1:1).map(([file,digest])=>file+' '+digest);
}
export const manifestText=(root=ROOT)=>'personal-diary-production\n'+executionClosure(root).map(line=>'dep '+line+'\n').join('');
export const manifestSha256=(root=ROOT)=>sha256(manifestText(root));
export const freezePinsSha256=pins=>sha256(canonicalJson(pins));

const OPTIONS={
 '--target':'target','--out':'out','--id':'id','--at':'at','--frozen-at':'frozenAt',
 '--raw':'raw','--raw-sha256':'rawSha256','--bundle':'bundle','--bundle-sha256':'bundleSha256',
 '--plan':'plan','--plan-sha256':'planSha256','--plan-digest':'planDigest',
 '--package':'package','--package-sha256':'packageSha256','--package-digest':'packageDigest',
 '--manifest-digest':'manifestDigest','--freeze-pins-sha256':'freezePinsSha256',
 '--chunk-statements':'chunkStatements','--chunk-count':'chunkCount',
 '--manifest-sha256':'manifestSha256','--confirm':'confirm','--stop-after':'stopAfter','--receipts':'receipts',
};
const COMMANDS=['--print-pins','--status','--freeze','--import-check','--import-apply'];
const hex=value=>/^[0-9a-f]{64}$/.test(value||'');
const ISO_INSTANT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const IMPORT_PINS=['raw','rawSha256','bundle','bundleSha256','plan','planSha256','planDigest','package','packageSha256','packageDigest','manifestDigest','freezePinsSha256','at','frozenAt','id','chunkStatements','chunkCount','manifestSha256'];
const GO_REQUIRED=['raw','rawSha256','bundle','bundleSha256','plan','planSha256','planDigest','package','packageSha256','packageDigest','manifestDigest','freezePinsSha256','at','frozenAt','id','chunkStatements','chunkCount'];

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
 const allowed={'print-pins':[],status:['target'],freeze:['target','out','id','at','confirm','manifestSha256'],
  'import-check':['target',...IMPORT_PINS],
  'import-apply':['target',...IMPORT_PINS,'confirm','stopAfter','receipts']}[command];
 if(Object.keys(parsed).some(key=>!allowed.includes(key)))throw new OperatorStop('usage',2);
 if(command==='print-pins')return {command,params:{}};
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(command==='status')return {command,params:{}};
 if(!hex(parsed.manifestSha256))throw new OperatorStop('usage',2);
 if(command==='freeze'){
  if(parsed.confirm!=='freeze')throw new OperatorStop('confirm',2);
  if(!parsed.out||!parsed.id||!ISO_INSTANT.test(parsed.at||'')||Number.isNaN(Date.parse(parsed.at)))throw new OperatorStop('usage',2);
  return {command,params:{out:parsed.out,id:parsed.id,at:parsed.at,manifestSha256:parsed.manifestSha256}};
 }
 if(GO_REQUIRED.some(key=>parsed[key]===undefined||parsed[key]===''))throw new OperatorStop('go_pins_required',2,{liveExecution:false});
 if(![parsed.rawSha256,parsed.bundleSha256,parsed.planSha256,parsed.packageSha256,parsed.packageDigest,parsed.manifestDigest,parsed.planDigest,parsed.freezePinsSha256].every(hex))throw new OperatorStop('usage',2);
 if(!parsed.id||!ISO_INSTANT.test(parsed.at||'')||!ISO_INSTANT.test(parsed.frozenAt||'')||Number.isNaN(Date.parse(parsed.at))||Number.isNaN(Date.parse(parsed.frozenAt)))throw new OperatorStop('usage',2);
 if(!/^[1-9]\d*$/.test(parsed.chunkStatements)||!Number.isSafeInteger(Number(parsed.chunkStatements)))throw new OperatorStop('usage',2);
 if(!/^[1-9]\d*$/.test(parsed.chunkCount)||!Number.isSafeInteger(Number(parsed.chunkCount)))throw new OperatorStop('usage',2);
 const params={
  raw:parsed.raw,rawSha256:parsed.rawSha256,bundle:parsed.bundle,bundleSha256:parsed.bundleSha256,
  plan:parsed.plan,planSha256:parsed.planSha256,planDigest:parsed.planDigest,
  package:parsed.package,packageSha256:parsed.packageSha256,packageDigest:parsed.packageDigest,
  manifestDigest:parsed.manifestDigest,freezePinsSha256:parsed.freezePinsSha256,
  at:parsed.at,frozenAt:parsed.frozenAt,id:parsed.id,
  chunkStatements:Number(parsed.chunkStatements),chunkCount:Number(parsed.chunkCount),
  manifestSha256:parsed.manifestSha256,
 };
 if(command==='import-apply'){
  if(parsed.confirm!=='apply')throw new OperatorStop('confirm',2);
  if(!parsed.receipts)throw new OperatorStop('usage',2);
  params.receipts=parsed.receipts;
  if(parsed.stopAfter!==undefined){
   if(!/^[1-9]\d*$/.test(parsed.stopAfter)||!Number.isSafeInteger(Number(parsed.stopAfter)))throw new OperatorStop('usage',2);
   params.stopAfter=Number(parsed.stopAfter);
  }
 }
 return {command,params};
}

export function uncertainTransport(error){
 for(let current=error,depth=0;current&&depth<6;depth++,current=current.cause)if(current instanceof D1Error&&current.kind==='write_uncertain')return true;
 return false;
}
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
   return {bind,first:()=>bind().first(),all:()=>bind().all()};
  },
  async batch(statements){
   const reads=statements.length>0&&statements.every(item=>isReadOnlyStatement(String(item?.text??'')));
   if(!writable&&!reads)throw new OperatorStop('not_read_only',3);
   if(!reads&&beforeWrite)await beforeWrite(statements);
   try{return await inner.batch(statements);}
   catch(error){
    if(!reads&&uncertainTransport(error))error.outcomeUncertain=true;
    throw error;
   }
  },
 };
}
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

const tablesOf=async db=>new Set((await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").bind().all()).results.map(row=>row.name));
const one=async(db,sql,key)=>{const row=await db.prepare(sql).bind().first();const value=Number(row?.[key]);if(!row||!Number.isInteger(value)||value<0)throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});return value;};
const rowsOf=async(db,[sql,params=[]])=>(await db.prepare(sql).bind(...params).all()).results;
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
 for(const name of DIARY_TABLES)counts[name]=tables.has(name)?await one(db,'SELECT COUNT(*) AS n FROM '+name,'n'):null;
 const stage=tables.has('personal_stage')?await stageRows(db):null;
 const ratings=tables.has('ratings_domain_authority')?await ratingsAuthority(db):null;
 return {schemaVersion,counts,stage,stageDigest:sha256(stable(stage)),ratings};
}
const stageAOpen=row=>row&&row.stage==='A'&&row.state==='open'&&row.flip_generation!=null&&Number(row.generation)===Number(row.flip_generation);
const stageBNeverFlipped=row=>{
 if(row==null||row===undefined)return true;
 return row.stage==='B'&&row.state==='closed'&&row.flip_generation==null;
};
export function stageProblem(stage){
 const rows=stage||[];
 const a=rows.filter(row=>row.stage==='A');
 if(a.length!==1||!stageAOpen(a[0]))return 'stage_a_not_open';
 const b=rows.filter(row=>row.stage==='B');
 if(b.length>1||(b.length===1&&!stageBNeverFlipped(b[0])))return 'stage_b_flipped';
 return null;
}
export function importPrecondition(facts){
 if(facts.schemaVersion===null||facts.schemaVersion<MIN_SCHEMA_VERSION||DIARY_TABLES.some(name=>facts.counts[name]===null))throw new OperatorStop('schema_not_ready',3,{schemaVersion:facts.schemaVersion});
 if(!facts.ratings||!facts.ratings.open)throw new OperatorStop('ratings_authority_not_open',3,{valid:facts.ratings?.valid??false,mode:facts.ratings?.mode??null,cutover:facts.ratings?.cutover??null});
 const problem=stageProblem(facts.stage);if(problem)throw new OperatorStop(problem,3);
}

const readBytes=file=>{let bytes;try{bytes=fs.readFileSync(file);}catch{throw new OperatorStop('input_unreadable',2);}return bytes;};
const readJsonBytes=bytes=>{try{return JSON.parse(bytes.toString('utf8'));}catch{throw new OperatorStop('input_invalid',2);}};
const hashFile=(file,expected)=>{
 const bytes=readBytes(file);
 if(sha256(bytes)!==expected)throw new OperatorStop('file_hash_mismatch',3,{file:path.basename(file)});
 return {bytes,json:readJsonBytes(bytes)};
};
async function loadInputs(params){
 const raw=hashFile(params.raw,params.rawSha256);
 const bundleFile=hashFile(params.bundle,params.bundleSha256);
 const planFile=hashFile(params.plan,params.planSha256);
 const pkgFile=hashFile(params.package,params.packageSha256);
 const assembled=await assembleFreezeBundle(raw.json,{manifestId:params.id,frozenAt:params.frozenAt});
 if(canonicalJson(assembled)!==canonicalJson(bundleFile.json))throw new OperatorStop('bundle_not_from_freeze',3);
 if(await manifestDigest(assembled)!==params.manifestDigest)throw new OperatorStop('manifest_digest_mismatch',3);
 if(!raw.json?.pins?.before||canonicalJson(raw.json.pins.before)!==canonicalJson(raw.json.pins.after))throw new OperatorStop('freeze_pins_mismatch',3);
 if(freezePinsSha256(raw.json.pins.before)!==params.freezePinsSha256)throw new OperatorStop('freeze_pins_mismatch',3);
 await verifyPlan(planFile.json);
 const regenerated=await planDiaryBaseline(assembled);
 if(regenerated.digest!==params.planDigest||planFile.json.digest!==params.planDigest)throw new OperatorStop('plan_digest_mismatch',3);
 if(canonicalJson(regenerated)!==canonicalJson(planFile.json))throw new OperatorStop('plan_not_from_freeze',3);
 if(Number(regenerated.accounting?.excluded)>0)throw new OperatorStop('excluded_not_empty',3,{excluded:regenerated.accounting.excluded});
 const pkg=pkgFile.json;
 if(pkg.liveExecution!==false||pkg.createOnly!==true)throw new OperatorStop('package_invalid',3);
 if(pkg.packageDigest!==params.packageDigest)throw new OperatorStop('package_digest_mismatch',3);
 if(pkg.manifestDigest!==params.manifestDigest)throw new OperatorStop('manifest_digest_mismatch',3);
 if(pkg.planDigest!==params.planDigest)throw new OperatorStop('plan_digest_mismatch',3);
 if(pkg.at!==params.at)throw new OperatorStop('package_at_mismatch',3);
 if(pkg.chunkStatements!==params.chunkStatements)throw new OperatorStop('chunk_statements_mismatch',3);
 if(!Array.isArray(pkg.chunks)||pkg.chunks.length!==params.chunkCount)throw new OperatorStop('chunk_count_mismatch',3);
 await verifyPackage(pkg,regenerated);
 if(regenerated.cursor&&pkg.chunks.at(-1)?.kind!=='cursor')throw new OperatorStop('cursor_not_last',3);
 if(pkg.chunks.some((chunk,index)=>chunk.kind==='cursor'&&index!==pkg.chunks.length-1))throw new OperatorStop('cursor_not_last',3);
 return {pkg,plan:regenerated,raw:raw.json,bundle:assembled};
}
const checkPin=(params,root)=>{if(params.manifestSha256!==manifestSha256(root))throw new OperatorStop('pin_mismatch',3);};
const createPrivate=(file,text)=>fs.writeFileSync(file,text,{flag:'wx',mode:0o600});
const REJECTED=out=>out+'.rejected';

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
const acceptanceView=acceptance=>acceptance&&{complete:acceptance.complete,chunks:acceptance.chunks,applied:acceptance.applied,settled:acceptance.settled,extraRows:acceptance.extraRows,bad:acceptance.bad,factsUnchangedByThisRead:acceptance.factsUnchangedByThisRead};

export function writeReport(receipts,failure){
 const applied=receipts.filter(item=>item.outcome==='applied'||item.outcome==='applied_after_error');
 const unknown=receipts.some(item=>item.outcome==='chunk_outcome_unknown');
 const inconsistent=receipts.some(item=>item.outcome==='chunk_partial'||item.outcome==='chunk_conflict'||item.outcome==='chunk_absent');
 let writeState='none';
 if(unknown)writeState='unknown';
 else if(inconsistent)writeState='inconsistent';
 else if(applied.length)writeState=failure?'partial':'committed';
 return {writeState,writes:writeState==='none'?false:(writeState==='committed'||writeState==='partial')?true:null,
  committedChunks:applied.length,appliedAfterError:applied.filter(item=>item.outcome==='applied_after_error').length,
  lastChunk:receipts.length?receipts.at(-1):null,
  ...(writeState==='none'||writeState==='committed'?{}:{retry:false,note:'reconcile with --import-check before any further run'})};
}

async function execute(command,{db,reader,ctx,params,inputs}){
 if(command==='status')return {command,facts:await statusFacts(db),liveExecution:false};
 if(command==='freeze'){
  const raw=await collectFreezeRaw(db);
  const text=JSON.stringify(raw,null,1)+'\n';
  let bundle;
  try{bundle=await assembleFreezeBundle(raw,{manifestId:params.id,frozenAt:params.at});}
  catch(error){
   const rejected=REJECTED(params.out);createPrivate(rejected,text);
   throw new OperatorStop(typeof error?.code==='string'?error.code:'freeze_refused',3,{rejectedRaw:rejected,rawSha256:sha256(text)});
  }
  createPrivate(params.out,text);
  return {command,validated:true,out:params.out,mode:'0600',rawSha256:sha256(text),bytes:Buffer.byteLength(text,'utf8'),manifestId:params.id,frozenAt:params.at,manifestDigest:await manifestDigest(bundle),freezePinsSha256:freezePinsSha256(raw.pins.before),pins:{before:raw.pins.before,after:raw.pins.after},readOnly:true,liveExecution:false};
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
    const ratings=await ratingsAuthority(db),stage=stageProblem(await stageRows(db));
    if(!ratings.open)throw new OperatorStop('ratings_authority_changed',3,{mode:ratings.mode??null,cutover:ratings.cutover??null});
    if(stage)throw new OperatorStop(stage,3);
   }
  }
  if(verdict==='refused')throw new OperatorStop(reason,3,{verdict,chunk:shape.chunk??null,acceptance:acceptanceView(acceptance),chunks:pkg.chunks.length});
  return {command,verdict,chunks:pkg.chunks.length,applied:states.filter(state=>state==='applied').length,absent:states.filter(state=>state==='absent').length,acceptance:acceptanceView(acceptance),readOnly:true,liveExecution:false};
 }
 const run=await createImportRun(pkg,plan,{packageDigest:params.packageDigest});
 const onReceipt=receipt=>{
  const entry={n:ctx.receipts.length+1,at:new Date().toISOString(),...receipt};
  ctx.receipts.push(entry);
  fs.appendFileSync(params.receipts,JSON.stringify(entry)+'\n');
  if(receipt.outcome==='applied_after_error')throw new OperatorStop('lost_reply_applied_after_error',3,{chunk:receipt.chunk});
 };
 const results=await run.resume(db,{...(params.stopAfter===undefined?{}:{stopAfter:params.stopAfter}),onReceipt});
 ctx.runDone=true;
 const finalCheck=async()=>{
  const afterRatings=await ratingsAuthority(reader),afterStage=await stageRows(reader);
  if(!afterRatings.open)throw new OperatorStop('ratings_authority_changed',3,{mode:afterRatings.mode??null,cutover:afterRatings.cutover??null});
  if(sha256(stable(afterStage))!==before.stageDigest)throw new OperatorStop('stage_row_changed',3);
  const facts=await one(reader,'SELECT COUNT(*) AS n FROM personal_fact','n');
  if(facts!==before.counts.personal_fact)throw new OperatorStop('facts_changed',3,{before:before.counts.personal_fact,after:facts});
  return afterRatings;
 };
 const complete=results.length===pkg.chunks.length;
 const bound={chunks:pkg.chunks.length,stopAfter:params.stopAfter??null};
 if(!complete)return {command,verdict:'bounded_partial',complete:false,bound,results,ratingsAuthority:{before:before.ratings,after:await finalCheck()},stageUnchanged:true,liveExecution:true};
 const acceptance=await verifyImported(db,pkg);
 const afterRatings=await finalCheck();
 if(!acceptance.complete)throw new OperatorStop('acceptance_failed',3,{acceptance:acceptanceView(acceptance)});
 return {command,verdict:'applied',complete:true,bound,results,acceptance:acceptanceView(acceptance),beforeCounts:before.counts,ratingsAuthority:{before:before.ratings,after:afterRatings},stageUnchanged:true,cursorLast:pkg.chunks.at(-1)?.kind==='cursor',liveExecution:true};
}

export async function runPersonalDiaryProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,root=ROOT}={}){
 const ctx={receipts:[],bookmark:null,hookStop:null,runDone:false};
 let parsed=null,target=null;
 try{
  parsed=parseArgs(argv);
  if(parsed.command==='print-pins')return {exit:0,result:{command:'print-pins',offline:true,liveExecution:false,manifestSha256:manifestSha256(root),dependencies:executionClosure(root)}};
  const {command,params}=parsed;
  if(command!=='status')checkPin(params,root);
  const inputs=command==='import-check'||command==='import-apply'?await loadInputs(params):null;
  if(command==='freeze'&&(fs.existsSync(params.out)||fs.existsSync(REJECTED(params.out))))throw new OperatorStop('out_exists',2);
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
  const beforeWrite=async()=>{
   try{
    const ratings=await ratingsAuthority(reader);
    if(!ratings.open)throw new OperatorStop('ratings_authority_not_open',3,{valid:ratings.valid,mode:ratings.mode??null,cutover:ratings.cutover??null});
    const problem=stageProblem(await stageRows(reader));if(problem)throw new OperatorStop(problem,3);
   }catch(error){ctx.hookStop=error instanceof OperatorStop?error:normalize(error);throw ctx.hookStop;}
  };
  const db=guardedBinding(inner,{writable,beforeWrite});
  if(writable&&target)ctx.bookmark=await readBookmark(target,fetchImpl);
  const result=await execute(command,{db,reader,ctx,params,inputs});
  const out={...result};
  if(writable){
   const report=writeReport(ctx.receipts,false);
   Object.assign(out,report);
   if(ctx.bookmark)out.bookmarkBefore=ctx.bookmark;
   if(target&&report.writes){
    try{out.bookmarkAfter=await readBookmark(target,fetchImpl);}
    catch{return {exit:3,result:{reason:'recovery_evidence_incomplete',...out,recovery_evidence_incomplete:true,retry:false,liveExecution:true}};}
   }
  }else out.writeState='none';
  return {exit:0,result:out};
 }catch(error){
  const stop=ctx.hookStop&&error?.code==='chunk_failed'?ctx.hookStop:(error?.code&&typeof error.code==='string'&&!(error instanceof OperatorStop)?new OperatorStop(error.code,3,{message:String(error.message).slice(0,300)}):normalize(error));
  const report=parsed?.command==='import-apply'?writeReport(ctx.receipts,!ctx.runDone):{writeState:'none',writes:false};
  const result={reason:stop.reason,liveExecution:parsed?.command==='import-apply'&&report.writes!==false,...report,...(parsed?.command==='import-apply'&&ctx.receipts.length?{retry:false}:{}),...(ctx.receipts.length?{receipts:ctx.receipts}:{}),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{})};
  if(parsed?.command!=='import-apply')result.liveExecution=false;
  if(parsed?.command==='import-apply'&&target&&report.writes!==false){
   try{result.bookmarkAfter=await readBookmark(target,fetchImpl);}catch{result.recovery_evidence_incomplete=true;}
  }
  if(Object.keys(stop.details||{}).length)result.details=stop.details;
  return {exit:stop.exit,result};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runPersonalDiaryProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
