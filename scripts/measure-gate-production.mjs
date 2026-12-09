#!/usr/bin/env node
// Owner-only operator of the reversible receipt measurement gate (ADR 0244 node D4, AIR-729): `film_metadata_provenance_control.measure_gate` off -> require and its rollback require -> off.
// DORMANT: merging it authorizes nothing. `--set-gate` is ONE guarded production write of an owner's exact, operation-specific L3 GO and nothing else: no migration, no provenance mode change, no producer
// run, no backfill, no epoch, no flag, Task, Access, R2 write or any other D1 row. It reuses the existing control row, the existing 0063 gate counter trigger and the 0049 revision rule: no new table, ledger, trigger or runtime orchestration.
//
//   --status    (default) strictly read-only: pinned target identity, schema version, the 0063 and 0072 objects, the control row (mode, revision, gate, gate revision), bounded receipt/history counts, the decision of
//               BOTH directions and the reason. It sends no batch. The live Worker/Workflow compatibility inventory is NOT read here (it is not D1 state): it is the Controller's read-only checklist in the runbook.
//   --set-gate  require|off --target iptv --confirm set-gate --expect-mode <mode> --expect-revision <R> --expect-gate-revision <G> --operator <token>: ONE atomic D1 statement, a compare-and-set on the exact
//               (mode, revision, gate, gate revision) the GO named, raising `revision` and `measure_gate_revision` by one each (the 0049 and 0063 triggers demand exactly that) and writing only the transition metadata
//               `updated_at` / `updated_by`. Never retried: an unclear answer is `write_uncertain` (retry false) and the operator stops for a readback by the Controller.
//
// WHAT IS PROVEN WHERE (no overclaim). Offline: tests/film-enrichment-d4-gate-flip.mjs runs this real operator over the real migration chain (stale/missing/partial/duplicate refusals, one CAS, replay refusal, history unchanged,
// an in-flight old-code batch rejected whole under `require`, compatible measured / settled / unmeasured and unscoped writers still commit, rollback to `off`). Live: bounded observations only; the rows_written of the flip is unavailable
// from the shared adapter. The flip rewrites no receipt and no history row; a gate rollback (`off`) is a separate owner GO and goes BEFORE any code rollback, which may only go to 0072-compatible versions.
import {pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {CONTROL_COLUMNS,NEW_INDEXES,NEW_TRIGGERS,RECEIPT_COLUMNS,REVISION_COLUMNS} from './receipt-effect-measurement-0063-production.mjs';

export const MIN_SCHEMA_VERSION=72;
export const SCOPED_ORIGINS=Object.freeze(['epg','catalog_enrichment','metadata_sync','dictionary']);
export const SCOPED_OPERATIONS=Object.freeze(['film_facts','film_metadata']);
export const DIRECTIONS=Object.freeze({require:{from:'off',to:'require'},off:{from:'require',to:'off'}});
export const ROWS_WRITTEN_NOTE='unavailable: the shared D1 adapter returns no per-batch metadata; the Cloudflare account telemetry is the source';
// 0072 objects that prove the D3 payload schema is applied (ADR 0244 D3). A version above 72 keeps them (the schema never goes down).
export const OUTCOME_OBJECTS=Object.freeze({column:'provenance_json',index:'canonical_producer_outcome_lineage',trigger:'canonical_producer_outcome_provenance_immutable'});
const TOKEN=/^[A-Za-z0-9:._/=+@-]{1,80}$/;
const OPTIONS={'--target':'target','--confirm':'confirm','--set-gate':'direction','--expect-mode':'mode','--expect-revision':'revision','--expect-gate-revision':'gateRevision','--operator':'operator'};
const MODES=new Set(['off','enforce','hold']);

// The ONE statement. Every guard is in the WHERE clause, so a stale, partial or foreign state changes nothing: the exact control row (id 1, mode, revision, gate, gate revision), a schema at or above 72 and the four 0063
// objects that enforce the gate. It sets the gate, raises BOTH revisions by one (0049: revision = OLD + 1 on every update; 0063: gate revision = OLD + 1 on every gate change) and the two transition-metadata columns. `mode` is not assigned.
export const FLIP_SQL="UPDATE film_metadata_provenance_control SET measure_gate=?, measure_gate_revision=measure_gate_revision+1, revision=revision+1, updated_at=?, updated_by=? "
 +"WHERE id=1 AND mode=? AND revision=? AND measure_gate=? AND measure_gate_revision=? "
 +"AND EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version>=72) "
 +"AND (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('canonical_write_receipt_measure_insert','canonical_write_receipt_measure_shape','canonical_write_receipt_measure_witness','film_metadata_provenance_measure_gate'))=4";

const rowsOf=async(binding,sql)=>{
 const rows=(await binding.prepare(sql).bind().all()).results;
 if(!Array.isArray(rows))throw new OperatorStop('unknown_state',3);
 return rows;
};
// A count or version is validated BEFORE any coercion: null, a string or a negative number is an unreadable state, never zero.
const num=value=>{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new OperatorStop('unknown_state',3);return value;};
const singleton=async(binding,sql)=>{const rows=await rowsOf(binding,sql);if(rows.length>1)throw new OperatorStop('not_singleton',3);return rows[0]??null;};
const columnsOf=async(binding,table)=>new Set((await rowsOf(binding,'SELECT name FROM pragma_table_info(\''+table+'\')')).map(row=>row.name));
const IN=list=>'('+list.map(item=>"'"+item+"'").join(',')+')';
const SCOPE="origin IN "+IN(SCOPED_ORIGINS)+" AND operation IN "+IN(SCOPED_OPERATIONS);

// The bounded read-only observation: counts and the single control row, never a receipt row. Pending/failed/unknown SCOPED receipts are listed as counts and the oldest update time only.
export async function readState(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version)}));
  const master=await rowsOf(binding,"SELECT type, name FROM sqlite_master WHERE type IN ('table','index','trigger')");
  const names=type=>new Set(master.filter(row=>row.type===type).map(row=>row.name));
  const tables=names('table'),indexes=names('index'),triggers=names('trigger');
  const have=['canonical_revision','canonical_write_receipt','film_metadata_provenance_control','canonical_producer_outcome'].every(name=>tables.has(name));
  const receiptCols=tables.has('canonical_write_receipt')?await columnsOf(binding,'canonical_write_receipt'):new Set();
  const revisionCols=tables.has('canonical_revision')?await columnsOf(binding,'canonical_revision'):new Set();
  const controlCols=tables.has('film_metadata_provenance_control')?await columnsOf(binding,'film_metadata_provenance_control'):new Set();
  const outcomeCols=tables.has('canonical_producer_outcome')?await columnsOf(binding,'canonical_producer_outcome'):new Set();
  const state={
   contract,schemaVersion:contract.length===1&&contract[0].id===1?contract[0].version:null,tablesPresent:have,
   receiptColumns:RECEIPT_COLUMNS.filter(name=>receiptCols.has(name)).length,
   revisionColumns:REVISION_COLUMNS.filter(name=>revisionCols.has(name)).length,
   controlColumns:CONTROL_COLUMNS.filter(name=>controlCols.has(name)).length,
   indexes:NEW_INDEXES.filter(name=>indexes.has(name)).length,
   triggers:NEW_TRIGGERS.filter(name=>triggers.has(name)).length,
   outcomeObjects:[outcomeCols.has(OUTCOME_OBJECTS.column),indexes.has(OUTCOME_OBJECTS.index),triggers.has(OUTCOME_OBJECTS.trigger)].filter(Boolean).length,
   controlRows:null,control:null,receipts:null,scopedOpen:null,oldestScopedOpen:null,measured:null,witnessed:null,history:null,fields:null,commands:null,releases:null,
  };
  if(have){
   state.controlRows=num((await singleton(binding,'SELECT COUNT(*) AS n FROM film_metadata_provenance_control'))?.n);
   state.receipts=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_write_receipt'))?.n);
   if(state.controlRows===1&&state.controlColumns===CONTROL_COLUMNS.length){
    const row=await singleton(binding,'SELECT id, mode, revision, measure_gate, measure_gate_revision, updated_at, updated_by FROM film_metadata_provenance_control');
    state.control={id:row?.id??null,mode:row?.mode??null,revision:row?.revision??null,gate:row?.measure_gate??null,gateRevision:row?.measure_gate_revision??null,updatedAt:row?.updated_at??null,updatedBy:row?.updated_by??null};
   }
   if(state.receiptColumns===RECEIPT_COLUMNS.length){
    state.measured=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE measure_state IS NOT NULL'))?.n);
    const open=await singleton(binding,"SELECT COUNT(*) AS n, MIN(updated_at) AS oldest FROM canonical_write_receipt WHERE "+SCOPE+" AND state IN ('pending','failed','unknown')");
    state.scopedOpen=num(open?.n);state.oldestScopedOpen=open?.oldest??null;
   }
   if(state.revisionColumns===REVISION_COLUMNS.length)state.witnessed=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_revision WHERE last_request_id IS NOT NULL'))?.n);
   const count=async table=>tables.has(table)?num((await singleton(binding,'SELECT COUNT(*) AS n FROM '+table))?.n):null;
   state.history=await count('film_metadata_history');state.fields=await count('film_metadata_field');state.commands=await count('film_metadata_owner_command');state.releases=await count('film_metadata_owner_release');
  }
  return state;
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}

const objectsComplete=state=>state.receiptColumns===RECEIPT_COLUMNS.length&&state.revisionColumns===REVISION_COLUMNS.length&&state.controlColumns===CONTROL_COLUMNS.length&&state.indexes===NEW_INDEXES.length&&state.triggers===NEW_TRIGGERS.length;
// The decision of one direction against the live state. `pins` (mode, revision, gateRevision) are compared only when given (an apply); a status reports the decision without pins.
export function decide(state,direction,pins=null){
 const move=DIRECTIONS[direction];
 if(!move)return 'direction_invalid';
 if(state.schemaVersion===null)return 'schema_contract_unexpected';
 if(state.schemaVersion<MIN_SCHEMA_VERSION)return 'schema_below_72';
 if(!state.tablesPresent||!objectsComplete(state)||state.outcomeObjects!==3)return 'partial_schema';
 if(state.controlRows!==1||!state.control)return 'control_row_unexpected';
 const {control}=state;
 if(control.id!==1||!MODES.has(control.mode)||!Number.isSafeInteger(control.revision)||control.revision<1||!['off','require'].includes(control.gate)||!Number.isSafeInteger(control.gateRevision)||control.gateRevision<1)return 'control_row_unexpected';
 if(control.gate!==move.from)return control.gate===move.to?'already_'+move.to:'gate_unexpected';
 if(pins){
  if(control.mode!==pins.mode)return 'stale_mode';
  if(control.revision!==pins.revision)return 'stale_control_revision';
  if(control.gateRevision!==pins.gateRevision)return 'stale_gate_revision';
 }
 return 'ready';
}
export const view=state=>state?({schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,receiptColumns:state.receiptColumns+'/'+RECEIPT_COLUMNS.length,revisionColumns:state.revisionColumns+'/'+REVISION_COLUMNS.length,controlColumns:state.controlColumns+'/'+CONTROL_COLUMNS.length,indexes:state.indexes+'/'+NEW_INDEXES.length,triggers:state.triggers+'/'+NEW_TRIGGERS.length,outcomeObjects:state.outcomeObjects+'/3',controlRows:state.controlRows,control:state.control,receipts:state.receipts,receiptsWithMeasurement:state.measured,scopedOpenReceipts:state.scopedOpen,oldestScopedOpenReceipt:state.oldestScopedOpen,revisionsWithWitness:state.witnessed,metadataHistoryRows:state.history,metadataFieldRows:state.fields,ownerCommandRows:state.commands,ownerReleaseRows:state.releases}):null;

// The write, one attempt. Nothing here is a retry: a failed statement is read back ONCE and classified.
async function write(binding,sql,params,ctx){
 ctx.track('unknown');
 try{await binding.batch([binding.prepare(sql).bind(...params)]);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  throw error instanceof D1Error&&error.kind==='statement'?new OperatorStop('statement_failed',3,{statement:true}):error;
 }
}
const unchanged=(before,after)=>after.control&&before.control&&after.control.mode===before.control.mode&&after.control.revision===before.control.revision&&after.control.gate===before.control.gate&&after.control.gateRevision===before.control.gateRevision&&after.control.updatedAt===before.control.updatedAt&&after.control.updatedBy===before.control.updatedBy;

export async function execute(command,{binding,ctx={track:()=>{}},params={},clock=()=>new Date().toISOString()}){
 const before=await readState(binding);
 if(command==='status')return {operation:'status',writes:false,writeState:'none',requireDecision:decide(before,'require'),rollbackDecision:decide(before,'off'),...view(before)};
 const direction=params.direction;
 const decision=decide(before,direction,{mode:params.mode,revision:params.revision,gateRevision:params.gateRevision});
 if(decision!=='ready')throw new OperatorStop(decision,3,{state:view(before)});
 const move=DIRECTIONS[direction];
 const at=clock();
 if(typeof at!=='string'||at.length<20)throw new OperatorStop('clock_invalid',3);
 let thrown=null;
 try{await write(binding,FLIP_SQL,[move.to,at,params.operator,params.mode,params.revision,move.from,params.gateRevision],ctx);}
 catch(error){thrown=error;}
 let after;
 try{after=await readState(binding);}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{reason:'readback_unreadable'});}
 // Unchanged after the one statement: nothing was committed (a compare-and-set that matched no row, or a rejected statement). Never retried; a new attempt needs a fresh preflight and a GO that still holds.
 // The gate not being ours (a concurrent control change moved a revision, so the compare-and-set matched no row) is the same outcome: our statement committed nothing.
 // EXCEPT a lost response (a D1 write_uncertain error): the request may still land late, so an unchanged readback is not proof and the operator stops as write_uncertain.
 if(thrown instanceof D1Error&&thrown.kind==='write_uncertain'&&(unchanged(before,after)||after.control?.gate===move.from)){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{reason:'response_lost',state:view(after),retry:false});}
 if(unchanged(before,after)||after.control?.gate===move.from){
  ctx.track('none');
  throw new OperatorStop(thrown instanceof OperatorStop?thrown.reason:'not_applied',3,{state:view(after),retry:false});
 }
 const problems=[];
 const expected={mode:before.control.mode,revision:before.control.revision+1,gate:move.to,gateRevision:before.control.gateRevision+1,updatedBy:params.operator};
 if(after.control.mode!==expected.mode)problems.push('mode_changed');
 if(after.control.revision!==expected.revision)problems.push('revision');
 if(after.control.gate!==expected.gate)problems.push('gate');
 if(after.control.gateRevision!==expected.gateRevision)problems.push('gate_revision');
 if(after.control.updatedBy!==expected.updatedBy)problems.push('updated_by');
 if(after.controlRows!==1)problems.push('control_singleton');
 if(after.schemaVersion!==before.schemaVersion||!objectsComplete(after)||after.outcomeObjects!==3)problems.push('schema_changed');
 // The flip rewrites no row elsewhere. Ordinary writers may add rows while it runs, so a count may only grow; a lower count is a loss.
 for(const key of ['receipts','history','fields','commands','measured','witnessed'])if(after[key]<before[key])problems.push(key+'_decreased');
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{reason:'readback_mismatch',problems,state:view(after),retry:false});}
 ctx.track('committed');
 return {operation:'set-gate',direction,writes:true,writeState:'committed',request:{from:move.from,to:move.to,expectedMode:params.mode,expectedRevision:params.revision,expectedGateRevision:params.gateRevision,operator:params.operator},rowsWritten:ROWS_WRITTEN_NOTE,before:view(before),after:view(after)};
}

export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>arg==='--status');
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(arg==='--status')continue;
  if(!OPTIONS[arg])throw new OperatorStop('usage',2);
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new OperatorStop('usage',2);
  parsed[OPTIONS[arg]]=next;index++;
 }
 if(commands.length>1)throw new OperatorStop('usage',2);
 const writes=parsed.direction!==undefined;
 if(writes&&commands.length)throw new OperatorStop('usage',2);
 if(parsed.target===undefined){
  if(writes)throw new OperatorStop('target_required',2);
  if(Object.keys(parsed).length)throw new OperatorStop('usage',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(!writes){
  if(Object.keys(parsed).length!==1)throw new OperatorStop('usage',2);
  return {command:'status',params:{}};
 }
 if(!DIRECTIONS[parsed.direction])throw new OperatorStop('usage',2);
 if(parsed.confirm!=='set-gate')throw new OperatorStop('confirm',2);
 const integer=value=>/^[1-9][0-9]{0,14}$/.test(value||'')?Number(value):null;
 const revision=integer(parsed.revision),gateRevision=integer(parsed.gateRevision);
 if(!MODES.has(parsed.mode)||revision===null||gateRevision===null||!TOKEN.test(parsed.operator||''))throw new OperatorStop('usage',2);
 return {command:'set-gate',params:{direction:parsed.direction,mode:parsed.mode,revision,gateRevision,operator:parsed.operator}};
}

export async function runMeasureGateProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,clock}={}){
 const ctx={writeState:'none',bookmark:null,evidence:null,track(state){ctx.writeState=state;}};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  if(parsed.command==='set-gate')ctx.evidence={request:{direction:parsed.params.direction,expectedMode:parsed.params.mode,expectedRevision:parsed.params.revision,expectedGateRevision:parsed.params.gateRevision,operator:parsed.params.operator},statement:'one compare-and-set UPDATE of film_metadata_provenance_control id 1',rowsWritten:ROWS_WRITTEN_NOTE};
  let binding,target=null;
  if(deps)({binding}=deps);
  else{
   target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(fetchImpl),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   if(ctx.evidence)ctx.evidence.target={databaseId:described.uuid,databaseName:described.name};
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
   // The before bookmark is a precondition of a write: without it nothing is sent.
   if(parsed.command==='set-gate'){ctx.bookmark=await readBookmark(target,fetchImpl);ctx.evidence.bookmarkBefore=ctx.bookmark;}
  }
  const result=await execute(parsed.command,{binding,ctx,params:parsed.params,...(clock?{clock}:{})});
  let after=null;
  if(parsed.command==='set-gate'&&target)try{after=await readBookmark(target,fetchImpl);}catch{after=null;}
  const identity=ctx.evidence?.target??(target?{databaseId:PRODUCTION_DATABASE_ID,databaseName:PRODUCTION_DATABASE_NAME}:null);
  return {exit:0,result:{...result,...(ctx.evidence?{evidence:ctx.evidence}:identity?{target:identity}:{}),...(after?{bookmarkAfter:after}:{})}};
 }catch(error){
  const stop=normalize(error);
  const writeState=ctx.writeState==='committed'||ctx.writeState==='unknown'?ctx.writeState:'none';
  const retry=stop.details?.retry===false||writeState!=='none'?{retry:false}:{};
  const {retry:_retry,...details}=stop.details||{};
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:writeState==='committed'?true:writeState==='unknown'?null:false,...retry,...(ctx.evidence?{evidence:ctx.evidence}:{}),...(Object.keys(details).length?{details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runMeasureGateProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
