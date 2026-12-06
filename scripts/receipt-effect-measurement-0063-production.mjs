#!/usr/bin/env node
// Owner-only operator of migration 0063 (the inert receipt effect measurement schema, ADR 0244 node D2, AIR-726). DORMANT: merging it authorizes nothing. `--apply` is the single guarded schema-only production
// write of the owner's exact L3 GO (D1 schema v62 -> v63) and nothing else: no gate change, no producer run, no backfill, no flag, Task, Access or any other migration. Modeled on the 0058 operator.
//
//   --status   (default) strictly read-only: pinned target identity, the SHA-256 and Git blob of the exact bytes of migrations/0063, schema_contract, the 23 + 2 + 2 new columns, the two indexes and the
//              four new triggers by exact name, the predecessor prerequisites, the counts that the readback compares, the decision and its reason.
//   --apply    --target iptv --confirm apply --migration-sha256 <full SHA-256 from status>: ONE atomic D1 batch of the 36 statements migrationStatements() extracts from the unchanged file, then an
//              independent readback. Never split, never retried: an unclear answer is `write_uncertain` and the operator stops. A PARTIAL schema is a typed refusal (`partial_schema`), never a retry.
//
// WHAT IS PROVEN WHERE (no overclaim). (1) Static: the pinned DDL contains no receipt DML (migrationSql refuses anything but the guard INSERT, 27 ADD COLUMN, 2 indexes, triggers and the version UPDATE).
// (2) Offline: tests/receipt-effect-measurement-0063-production.mjs applies the real operator to a POPULATED v62 database and compares every pre-existing field of every receipt, revision and the control row.
// (3) Live, bounded observations only: the readback below checks the promised column shape, the three objects, version, gate off, control mode/revision, all measurement columns NULL and non-decreasing row counts.
// Live, "no legacy field was rewritten" is NOT proven row by row (no export, no per-request_id comparison), and `rows_written` is unavailable: the shared adapter's batch returns no per-batch metadata.
// Rollback is forward-only (a new numbered migration with its own GO). It is NOT part of this operator.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error} from './d1-backfill.mjs';
import {createPublishedBinding,migrationStatements,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const MIGRATION_PATH=path.join(ROOT,'migrations/0063_receipt_effect_measurement.sql');
// The migration pinned INDEPENDENTLY of the status/apply pin the caller passes (AIR-725, merge 1947569).
export const APPROVED_SHA256='ba767d3fedb1468a063fd929fa381194f5ebbe214c2650d442c79d7a26d9f544';
export const APPROVED_GIT_BLOB='42245dd717eb39a8746bbaa583c437a6ffefc130';
export const EXPECTED_STATEMENTS=36;
export const PREDECESSOR_VERSION=62;
export const TARGET_VERSION=63;
export const RECEIPT_COLUMNS=Object.freeze(['measure_state','measure_reason','measure_mode','measure_control_revision','measure_run_key','measure_gen','measure_fills','measure_adoptions','measure_replacements','measure_agreed','measure_ref_owner_kept','measure_ref_stored_differs','measure_ref_disagreement','measure_ref_anchor_changed','measure_ref_attributed_kept','measure_ref_hold','measure_ref_language_kept','measure_source_absent','measure_same_rank_conflict','measure_agreement_stale','measure_provenance_mismatch','measure_history','measure_owner_actions']);
export const REVISION_COLUMNS=Object.freeze(['last_request_id','last_request_revision']);
export const CONTROL_COLUMNS=Object.freeze(['measure_gate','measure_gate_revision']);
export const NEW_INDEXES=Object.freeze(['canonical_write_receipt_measure_run','canonical_write_receipt_measure_gen']);
export const NEW_TRIGGERS=Object.freeze(['canonical_write_receipt_measure_insert','canonical_write_receipt_measure_shape','canonical_write_receipt_measure_witness','film_metadata_provenance_measure_gate']);
export const PREDECESSOR_TABLES=Object.freeze(['canonical_revision','canonical_write_receipt','film_metadata_provenance_control']);
export const PREDECESSOR_TRIGGERS=Object.freeze(['canonical_write_receipt_transition','canonical_write_receipt_immutable','canonical_write_receipt_no_delete','canonical_write_receipt_operation_key_immutable','film_metadata_provenance_no_delete','film_metadata_provenance_one_way','film_metadata_provenance_transition','schema_contract_no_downgrade']);
export const OBJECT_TOTAL=RECEIPT_COLUMNS.length+REVISION_COLUMNS.length+CONTROL_COLUMNS.length+NEW_INDEXES.length+NEW_TRIGGERS.length;
export const ROWS_WRITTEN_NOTE='unavailable: the shared D1 adapter returns no per-batch metadata; the Cloudflare account telemetry is the source';
const OPTIONS={'--target':'target','--confirm':'confirm','--migration-sha256':'migrationSha256'};
const sha256=value=>createHash('sha256').update(value).digest('hex');

export const migrationBytes=()=>fs.readFileSync(MIGRATION_PATH);
const gitBlob=bytes=>createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex');
export const migrationSha256=(bytes=migrationBytes())=>sha256(bytes);
// Fails closed unless the bytes are exactly the approved file (both pins).
export const approved=(bytes=migrationBytes())=>sha256(bytes)===APPROVED_SHA256&&gitBlob(bytes)===APPROVED_GIT_BLOB;
// The statements of the REST batch: exactly those migrationStatements() extracts, each checked for its kind and position.
export function migrationSql(bytes=migrationBytes()){
 if(!approved(bytes))throw new OperatorStop('migration_not_approved',3);
 const statements=migrationStatements(bytes.toString('utf8'));
 const kind=pattern=>statements.filter(sql=>pattern.test(sql)).length;
 const shaped=statements.length===EXPECTED_STATEMENTS
  &&/^INSERT INTO schema_contract\b/i.test(statements[0]||'')
  &&/^UPDATE schema_contract\b[\s\S]*\bWHERE id = 1 AND version = 62$/i.test(statements[statements.length-1]||'')
  &&kind(/^ALTER TABLE \w+ ADD COLUMN\b/i)===RECEIPT_COLUMNS.length+REVISION_COLUMNS.length+CONTROL_COLUMNS.length
  &&kind(/^CREATE INDEX\b/i)===NEW_INDEXES.length&&kind(/^CREATE TRIGGER\b/i)===NEW_TRIGGERS.length+1
  &&kind(/^(INSERT INTO schema_contract|UPDATE schema_contract)\b/i)===2
  &&!statements.some(sql=>!/^CREATE TRIGGER\b/i.test(sql)&&/\b(COMMIT|DROP|ATTACH|DELETE|PRAGMA|CREATE TABLE|RENAME)\b/i.test(sql));
 if(!shaped)throw new OperatorStop('migration_refused',3);
 return statements;
}

const rowsOf=async(binding,sql)=>{
 const rows=(await binding.prepare(sql).bind().all()).results;
 if(!Array.isArray(rows))throw new OperatorStop('unknown_state',3);
 return rows;
};
// A count or version is validated BEFORE any coercion: null, undefined, a string or a negative number is an unreadable state, never zero.
const num=value=>{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new OperatorStop('unknown_state',3);return value;};
const singleton=async(binding,sql)=>{const rows=await rowsOf(binding,sql);if(rows.length>1)throw new OperatorStop('not_singleton',3);return rows[0]??null;};
const columnsOf=async(binding,table)=>new Set((await rowsOf(binding,'SELECT name FROM pragma_table_info(\''+table+'\')')).map(row=>row.name));

// The bounded before-image: the numbers the readback compares. Receipt rows are never listed or copied (the table may be large and ordinary writers add receipts while the apply runs). These counts and the
// all-NULL measurement columns are bounded live observations, NOT a proof that no legacy field was rewritten: that claim rests on the pinned DDL containing no receipt DML (static) and on the populated offline equality test.
export async function readState(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version)}));
  const master=await rowsOf(binding,"SELECT type, name FROM sqlite_master WHERE type IN ('table','index','trigger')");
  const names=type=>new Set(master.filter(row=>row.type===type).map(row=>row.name));
  const tables=names('table'),indexes=names('index'),triggers=names('trigger');
  const have=PREDECESSOR_TABLES.every(name=>tables.has(name));
  const receiptCols=tables.has('canonical_write_receipt')?await columnsOf(binding,'canonical_write_receipt'):new Set();
  const revisionCols=tables.has('canonical_revision')?await columnsOf(binding,'canonical_revision'):new Set();
  const controlCols=tables.has('film_metadata_provenance_control')?await columnsOf(binding,'film_metadata_provenance_control'):new Set();
  const state={
   contract,schemaVersion:contract.length===1&&contract[0].id===1?contract[0].version:null,
   predecessorTables:PREDECESSOR_TABLES.filter(name=>tables.has(name)).length,
   predecessorTriggers:PREDECESSOR_TRIGGERS.filter(name=>triggers.has(name)).length,
   operationKey:receiptCols.has('operation_key'),
   receiptColumns:RECEIPT_COLUMNS.filter(name=>receiptCols.has(name)).length,
   revisionColumns:REVISION_COLUMNS.filter(name=>revisionCols.has(name)).length,
   controlColumns:CONTROL_COLUMNS.filter(name=>controlCols.has(name)).length,
   indexes:NEW_INDEXES.filter(name=>indexes.has(name)).length,
   triggers:NEW_TRIGGERS.filter(name=>triggers.has(name)).length,
   controlRows:null,control:null,receipts:null,revisions:null,measured:null,witnessed:null,
  };
  if(have){
   state.controlRows=num((await singleton(binding,'SELECT COUNT(*) AS n FROM film_metadata_provenance_control'))?.n);
   state.receipts=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_write_receipt'))?.n);
   state.revisions=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_revision'))?.n);
   if(state.controlRows===1){
    const sel=['mode','revision',...(state.controlColumns===CONTROL_COLUMNS.length?CONTROL_COLUMNS:[])].filter(name=>name==='mode'||name==='revision'||controlCols.has(name));
    const row=await singleton(binding,'SELECT '+sel.join(', ')+' FROM film_metadata_provenance_control');
    state.control=Object.fromEntries(sel.map(name=>[name,row?.[name]??null]));
   }
   if(state.receiptColumns===RECEIPT_COLUMNS.length)state.measured=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE '+RECEIPT_COLUMNS.map(name=>name+' IS NOT NULL').join(' OR ')))?.n);
   if(state.revisionColumns===REVISION_COLUMNS.length)state.witnessed=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_revision WHERE last_request_id IS NOT NULL OR last_request_revision IS NOT NULL'))?.n);
  }
  return state;
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
const objectsFound=state=>state.receiptColumns+state.revisionColumns+state.controlColumns+state.indexes+state.triggers;
export function applyDecision(state){
 if(state.schemaVersion===null)return 'schema_contract_unexpected';
 if(state.schemaVersion===TARGET_VERSION)return objectsFound(state)===OBJECT_TOTAL?'already_applied':'partial_schema';
 // A new object while the version is below 63 is a partial or foreign schema: never a retry, never an adoption.
 if(objectsFound(state)>0)return 'partial_schema';
 if(state.schemaVersion<PREDECESSOR_VERSION)return 'predecessor_incomplete';
 if(state.schemaVersion!==PREDECESSOR_VERSION)return 'schema_unexpected';
 if(state.predecessorTables!==PREDECESSOR_TABLES.length||state.predecessorTriggers!==PREDECESSOR_TRIGGERS.length||!state.operationKey)return 'predecessor_incomplete';
 if(state.controlRows!==1||!state.control)return 'control_row_unexpected';
 return 'apply';
}
export const view=state=>state?({schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,predecessorTables:state.predecessorTables+'/'+PREDECESSOR_TABLES.length,predecessorTriggers:state.predecessorTriggers+'/'+PREDECESSOR_TRIGGERS.length,operationKey:state.operationKey,receiptColumns:state.receiptColumns+'/'+RECEIPT_COLUMNS.length,revisionColumns:state.revisionColumns+'/'+REVISION_COLUMNS.length,controlColumns:state.controlColumns+'/'+CONTROL_COLUMNS.length,indexes:state.indexes+'/'+NEW_INDEXES.length,triggers:state.triggers+'/'+NEW_TRIGGERS.length,controlRows:state.controlRows,control:state.control,receipts:state.receipts,revisions:state.revisions,receiptsWithMeasurement:state.measured,revisionsWithWitness:state.witnessed}):null;

// The readback of a committed apply: foreign keys. Problems are named, never the data.
const TEXT_RECEIPT=new Set(['measure_state','measure_reason','measure_mode','measure_run_key']);
// The promised shape of every new column (type, nullability, default), read from pragma_table_info: a column that exists under another shape is a mismatch, not success.
const SHAPES=[
 ['canonical_write_receipt',RECEIPT_COLUMNS.map(name=>[name,TEXT_RECEIPT.has(name)?'TEXT':'INTEGER',0,null])],
 ['canonical_revision',[['last_request_id','TEXT',0,null],['last_request_revision','INTEGER',0,null]]],
 ['film_metadata_provenance_control',[['measure_gate','TEXT',1,"'off'"],['measure_gate_revision','INTEGER',1,'1']]],
];
export async function readShape(binding){
 const problems=[];
 if((await rowsOf(binding,'PRAGMA foreign_key_check')).length)problems.push('foreign_key_check');
 for(const [table,columns] of SHAPES){
  const info=await rowsOf(binding,'SELECT name, type, "notnull" AS not_null, dflt_value FROM pragma_table_info(\''+table+'\')');
  for(const [name,type,notnull,dflt] of columns){
   const row=info.find(item=>item.name===name);
   if(!row||String(row.type).toUpperCase()!==type||Number(row.not_null)!==notnull||(row.dflt_value??null)!==dflt){problems.push('column_shape:'+name);break;}
  }
 }
 return {problems};
}

async function write(binding,statements,ctx){
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  // The binding itself refused (limits): nothing was sent.
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readState(binding);}catch{after=null;}
  // Only a PROVEN statement rejection with the state read back unchanged (still v62, no new object) may end as "not applied". Everything else stays write_uncertain and is never retried.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===PREDECESSOR_VERSION&&objectsFound(after)===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{state:view(after)});
 }
}

export async function execute(command,{binding,ctx={track:()=>{}},params={},bytes=migrationBytes()}){
 const before=await readState(binding);
 const digest=migrationSha256(bytes);
 const decision=approved(bytes)?applyDecision(before):'migration_not_approved';
 if(command==='status')return {operation:'status',writes:false,writeState:'none',migrationSha256:digest,statements:approved(bytes)?migrationSql(bytes).length:null,approvedGitBlob:APPROVED_GIT_BLOB,approvedSha256Match:approved(bytes),decision,...view(before)};
 if(params.migrationSha256!==digest)throw new OperatorStop('migration_sha256_mismatch',3);
 if(decision!=='apply')throw new OperatorStop(decision,3);
 // Pre-rendered texts of the unchanged file, never through `bind()`: the file holds GLOB wildcards `?`/`*` that a renderer could read as parameters.
 await write(binding,migrationSql(bytes).map(text=>({text})),ctx);
 let after,shape;
 try{after=await readState(binding);shape=await readShape(binding);}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{reason:'readback_unreadable'});}
 const problems=[...shape.problems];
 if(after.schemaVersion!==TARGET_VERSION)problems.push('schema_version');
 if(after.receiptColumns!==RECEIPT_COLUMNS.length||after.revisionColumns!==REVISION_COLUMNS.length||after.controlColumns!==CONTROL_COLUMNS.length||after.indexes!==NEW_INDEXES.length||after.triggers!==NEW_TRIGGERS.length)problems.push('objects');
 if(after.predecessorTriggers!==PREDECESSOR_TRIGGERS.length)problems.push('predecessor_triggers');
 if(after.controlRows!==1)problems.push('control_singleton');
 if(after.measured!==0)problems.push('receipts_with_measurement');
 if(after.witnessed!==0)problems.push('revisions_with_witness');
 if(!after.control||after.control.measure_gate!=='off'||after.control.measure_gate_revision!==1)problems.push('gate_not_off');
 if(!before.control||after.control?.mode!==before.control.mode||after.control?.revision!==before.control.revision)problems.push('control_changed');
 // Ordinary writers may add receipts and revisions while the batch runs; a count may only grow.
 if(after.receipts<before.receipts||after.revisions<before.revisions)problems.push('rows_lost');
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{reason:'readback_mismatch',problems,state:view(after)});}
 ctx.track('committed');
 return {operation:'apply',writes:true,writeState:'committed',migrationSha256:digest,statements:EXPECTED_STATEMENTS,rowsWritten:ROWS_WRITTEN_NOTE,before:view(before),after:view(after)};
}

export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>arg==='--status'||arg==='--apply');
 if(commands.length>1)throw new OperatorStop('usage',2);
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(commands.includes(arg))continue;
  if(!OPTIONS[arg])throw new OperatorStop('usage',2);
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new OperatorStop('usage',2);
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 if(parsed.target===undefined){
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(command==='status'){if(parsed.confirm!==undefined||parsed.migrationSha256!==undefined)throw new OperatorStop('usage',2);return {command,params:{}};}
 if(parsed.confirm!=='apply')throw new OperatorStop('confirm',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.migrationSha256||''))throw new OperatorStop('usage',2);
 return {command,params:{migrationSha256:parsed.migrationSha256}};
}

export async function runReceiptEffectMeasurement0063Production({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 const ctx={writeState:'none',bookmark:null,evidence:null,track(state){ctx.writeState=state;}};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  // Recovery evidence kept for EVERY outcome of an apply, success or not (no secrets: pins, public target identity and the before bookmark).
  if(parsed.command==='apply')ctx.evidence={migrationSha256:parsed.params.migrationSha256,approvedGitBlob:APPROVED_GIT_BLOB,statements:EXPECTED_STATEMENTS,rowsWritten:ROWS_WRITTEN_NOTE};
  let binding,target=null;
  if(deps)({binding}=deps);
  else{
   target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   // retries:0 — no request of this operator is ever repeated automatically (a write never is anyway).
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(fetchImpl),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   if(ctx.evidence)ctx.evidence.target={databaseId:described.uuid,databaseName:described.name};
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
   if(parsed.command==='apply'){ctx.bookmark=await readBookmark(target,fetchImpl);ctx.evidence.bookmarkBefore=ctx.bookmark;}
  }
  const result=await execute(parsed.command,{binding,ctx,params:parsed.params});
  let after=null;
  if(parsed.command==='apply'&&target)try{after=await readBookmark(target,fetchImpl);}catch{after=null;}
  // Recovery evidence on success too (same object as on failure). A status run records only the verified resource identity: it observes no bookmark and none is claimed.
  const identity=ctx.evidence?.target??(target?{databaseId:PRODUCTION_DATABASE_ID,databaseName:PRODUCTION_DATABASE_NAME}:null);
  return {exit:0,result:{...result,...(ctx.evidence?{evidence:ctx.evidence}:identity?{target:identity}:{}),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})}};
 }catch(error){
  const stop=normalize(error);
  const writeState=ctx.writeState==='committed'||ctx.writeState==='unknown'?ctx.writeState:'none';
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:writeState==='committed'?true:writeState==='unknown'?null:false,...(writeState!=='none'?{retry:false}:{}),...(ctx.evidence?{evidence:ctx.evidence}:{}),...(stop.details&&Object.keys(stop.details).length?{details:stop.details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runReceiptEffectMeasurement0063Production();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
