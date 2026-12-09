#!/usr/bin/env node
// Owner-only operator of the reversible receipt measurement gate (ADR 0244 node D4, AIR-729): `film_metadata_provenance_control.measure_gate` off -> require and its rollback require -> off.
// DORMANT: merging it authorizes nothing. `--set-gate` is ONE guarded production write of an owner's exact, operation-specific L3 GO and nothing else: no migration, no provenance mode change, no producer
// run, no backfill, no epoch, no flag, Task, Access, R2 write or any other D1 row. It reuses the existing control row, the existing 0063 gate counter trigger and the 0049 revision rule: no new table, ledger, trigger or runtime orchestration.
//
//   --status    (default) strictly read-only: pinned target identity, schema version, the 0063 and 0072 objects, the control row (mode, revision, gate, gate revision), bounded receipt/history counts, the decision of
//               BOTH directions and the reason. It sends no batch. The live Worker/Workflow compatibility inventory is NOT read here (it is not D1 state): it is the Controller's read-only checklist in the runbook.
//   --set-gate  require|off --target iptv --confirm set-gate --expect-schema-version <V> --expect-mode <mode> --expect-revision <R> --expect-gate-revision <G> --operator <token>: ONE atomic D1 statement, a compare-and-set on the exact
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
import {objectFingerprint} from './d1-migration-window-production.mjs';

// The schema this operator is pinned to. `PINNED_SCHEMA_VERSION` is the first version whose D4 prerequisites exist (0063 measurement objects, 0072 payload objects). A later version is NOT assumed to preserve them: the relevant objects below must
// still carry the exact pinned definition fingerprints, so a later migration that changes any of them makes this operator refuse (`schema_definition_mismatch`) until it is re-pinned by its own reviewed change.
export const PINNED_SCHEMA_VERSION=72;
export const MIN_SCHEMA_VERSION=PINNED_SCHEMA_VERSION;
// Pinned definition fingerprints [type, table, SHA-256 prefix of the normalized CREATE text] (the `objectFingerprint` of the AIR-873 window operator over `sqlite_master`), taken from the pinned chain reference
// `scripts/d1-migration-window-v71-reference.json` (base v71 overlaid with step 72): tests/film-enrichment-d4-gate-flip.mjs asserts equality with that reference AND with a database built from the real chain, so this table cannot drift silently.
// Tables carry the added columns (the reference fingerprints the ALTERed table). It holds exactly the objects the flip rests on: the control, receipt, revision and outcome tables; the 0063 gate/witness/shape triggers and indexes; the 0049 control
// guards and the receipt state-machine guards they extend; the schema no-downgrade guard; the 0072 payload objects; and the append-only guards of the history and owner-command tables that the monotonic readback relies on.
export const PINNED_OBJECTS=Object.freeze({
 film_metadata_provenance_control:['table','film_metadata_provenance_control','4113cb07289e3b32'],
 canonical_write_receipt:['table','canonical_write_receipt','b4c0de627de840dc'],
 canonical_revision:['table','canonical_revision','38470272d9991e71'],
 canonical_producer_outcome:['table','canonical_producer_outcome','6e29b23dda800c72'],
 canonical_write_receipt_measure_run:['index','canonical_write_receipt','2eb683b09a692a5b'],
 canonical_write_receipt_measure_gen:['index','canonical_write_receipt','c1b8df840ad5ddb0'],
 canonical_write_receipt_measure_insert:['trigger','canonical_write_receipt','3171e88eb4a6d13f'],
 canonical_write_receipt_measure_shape:['trigger','canonical_write_receipt','d53385b95325d0cf'],
 canonical_write_receipt_measure_witness:['trigger','canonical_write_receipt','4fee6321c76146a3'],
 film_metadata_provenance_measure_gate:['trigger','film_metadata_provenance_control','0cb23c17417d4d7b'],
 canonical_write_receipt_transition:['trigger','canonical_write_receipt','4bf7483fa516c09c'],
 canonical_write_receipt_immutable:['trigger','canonical_write_receipt','584651c267345ac0'],
 canonical_write_receipt_no_delete:['trigger','canonical_write_receipt','ba7db1c6e8bc45d6'],
 canonical_write_receipt_operation_key_immutable:['trigger','canonical_write_receipt','d8e97b3c9a8fa982'],
 film_metadata_provenance_no_delete:['trigger','film_metadata_provenance_control','f5b52bf2e7f069b3'],
 film_metadata_provenance_one_way:['trigger','film_metadata_provenance_control','a6f393cf789958fd'],
 film_metadata_provenance_transition:['trigger','film_metadata_provenance_control','d63a9a4f534da192'],
 schema_contract_no_downgrade:['trigger','schema_contract','45b624508a7fd7ce'],
 canonical_producer_outcome_lineage:['index','canonical_producer_outcome','701fc26b8e6beb24'],
 canonical_producer_outcome_provenance_immutable:['trigger','canonical_producer_outcome','c88aec48851ce633'],
 film_metadata_history_no_update:['trigger','film_metadata_history','5212459dbe5e86a1'],
 film_metadata_history_no_delete:['trigger','film_metadata_history','b005c0a51bac369e'],
 film_metadata_owner_command_no_update:['trigger','film_metadata_owner_command','42a94a886e0a9929'],
 film_metadata_owner_command_no_delete:['trigger','film_metadata_owner_command','f12362034aeed394']
});
// The independent full-chain check is the AIR-873 window operator (`scripts/d1-migration-window-production.mjs --status`) against the same reference; this operator checks only the objects above and binds the statement to the schema VERSION (see FLIP_SQL).
export const SCOPED_ORIGINS=Object.freeze(['epg','catalog_enrichment','metadata_sync','dictionary']);
export const SCOPED_OPERATIONS=Object.freeze(['film_facts','film_metadata']);
export const DIRECTIONS=Object.freeze({require:{from:'off',to:'require'},off:{from:'require',to:'off'}});
export const ROWS_WRITTEN_NOTE='unavailable: the shared D1 adapter returns no per-batch metadata; the Cloudflare account telemetry is the source';
const TOKEN=/^[A-Za-z0-9:._/=+@-]{1,80}$/;
const OPTIONS={'--target':'target','--confirm':'confirm','--set-gate':'direction','--expect-schema-version':'schemaVersion','--expect-mode':'mode','--expect-revision':'revision','--expect-gate-revision':'gateRevision','--operator':'operator'};
const MODES=new Set(['off','enforce','hold']);

// The ONE statement. Every guard is in the WHERE clause, so a stale, partial or foreign state changes nothing: the exact control row (id 1, mode, revision, gate, gate revision), the exact schema version the preflight verified and the four 0063
// objects that enforce the gate. It sets the gate, raises BOTH revisions by one (0049: revision = OLD + 1 on every update; 0063: gate revision = OLD + 1 on every gate change) and the two transition-metadata columns. `mode` is not assigned.
export const FLIP_SQL="UPDATE film_metadata_provenance_control SET measure_gate=?, measure_gate_revision=measure_gate_revision+1, revision=revision+1, updated_at=?, updated_by=? "
 +"WHERE id=1 AND mode=? AND revision=? AND measure_gate=? AND measure_gate_revision=? "
 +"AND EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version=?) "
 +"AND (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('canonical_write_receipt_measure_insert','canonical_write_receipt_measure_shape','canonical_write_receipt_measure_witness','film_metadata_provenance_measure_gate'))=4";
// STATEMENT-TIME GUARD vs PREFLIGHT. SQL cannot hash a definition, so the statement binds the exact schema VERSION the preflight verified (every migration bumps it; the version never goes down) and the presence of the four gate/witness
// triggers; the definitions themselves are verified by fingerprint immediately before the statement AND again in the readback. A definition that drifted in between is therefore either refused by the version bind or reported by the readback as `write_uncertain`.

const rowsOf=async(binding,sql)=>{
 const rows=(await binding.prepare(sql).bind().all()).results;
 if(!Array.isArray(rows))throw new OperatorStop('unknown_state',3);
 return rows;
};
// A count or version is validated BEFORE any coercion: null, a string or a negative number is an unreadable state, never zero.
const num=value=>{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new OperatorStop('unknown_state',3);return value;};
const singleton=async(binding,sql)=>{const rows=await rowsOf(binding,sql);if(rows.length>1)throw new OperatorStop('not_singleton',3);return rows[0]??null;};
const IN=list=>'('+list.map(item=>"'"+item+"'").join(',')+')';
const SCOPE="origin IN "+IN(SCOPED_ORIGINS)+" AND operation IN "+IN(SCOPED_OPERATIONS);

// COUNTER LIFECYCLES (what the readback may and may not assert). APPEND-ONLY / IMMUTABLE, backed by pinned triggers: `canonical_write_receipt` (no_delete), `film_metadata_history` and `film_metadata_owner_command`
// (no_update + no_delete) and the receipts carrying a measurement (immutable once set): their counts never go down, so a lower count is a loss. MUTABLE, observational only (reported, never a pass/fail condition): `film_metadata_field`
// (approved clears and merges delete non-owner rows, and the 0049 invalidation triggers do too), `film_metadata_owner_release` (inserted and deleted inside one batch), `canonical_revision` witnesses and the scoped unsettled receipts
// (settle moves them). D6 and the ordinary writers run concurrently, so a decrease of a mutable count is normal work and never makes a committed flip uncertain.
const MONOTONIC=Object.freeze(['receipts','history','commands','measured']);

// The bounded read-only observation: the pinned definitions, the single control row and counts; never a receipt row.
export async function readState(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version)}));
  const rows=await rowsOf(binding,'SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN '+IN(Object.keys(PINNED_OBJECTS)));
  const found=new Map(rows.map(row=>[row.name,row]));
  const missing=[],mismatched=[];
  for(const [name,pin] of Object.entries(PINNED_OBJECTS)){
   const row=found.get(name);
   if(!row||typeof row.sql!=='string'){missing.push(name);continue;}
   if(rows.filter(item=>item.name===name).length!==1||objectFingerprint(row).join('|')!==pin.join('|'))mismatched.push(name);
  }
  const state={
   contract,schemaVersion:contract.length===1&&contract[0].id===1?contract[0].version:null,
   pinned:Object.keys(PINNED_OBJECTS).length-missing.length-mismatched.length,missing,mismatched,
   controlRows:null,control:null,receipts:null,scopedOpen:null,oldestScopedOpen:null,measured:null,witnessed:null,history:null,fields:null,commands:null,releases:null,
  };
  // Counts and the control row are read only over proven definitions: a table that is not the pinned one is never queried for its columns.
  if(!missing.length&&!mismatched.length){
   state.controlRows=num((await singleton(binding,'SELECT COUNT(*) AS n FROM film_metadata_provenance_control'))?.n);
   state.receipts=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_write_receipt'))?.n);
   if(state.controlRows===1){
    const row=await singleton(binding,'SELECT id, mode, revision, measure_gate, measure_gate_revision, updated_at, updated_by FROM film_metadata_provenance_control');
    state.control={id:row?.id??null,mode:row?.mode??null,revision:row?.revision??null,gate:row?.measure_gate??null,gateRevision:row?.measure_gate_revision??null,updatedAt:row?.updated_at??null,updatedBy:row?.updated_by??null};
   }
   state.measured=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE measure_state IS NOT NULL'))?.n);
   const open=await singleton(binding,"SELECT COUNT(*) AS n, MIN(updated_at) AS oldest FROM canonical_write_receipt WHERE "+SCOPE+" AND state IN ('pending','failed','unknown')");
   state.scopedOpen=num(open?.n);state.oldestScopedOpen=open?.oldest??null;
   state.witnessed=num((await singleton(binding,'SELECT COUNT(*) AS n FROM canonical_revision WHERE last_request_id IS NOT NULL'))?.n);
   const count=async table=>num((await singleton(binding,'SELECT COUNT(*) AS n FROM '+table))?.n);
   state.history=await count('film_metadata_history');state.commands=await count('film_metadata_owner_command');
   // mutable, observational tables: present in every pinned chain (0049) but never asserted
   state.fields=await count('film_metadata_field');state.releases=await count('film_metadata_owner_release');
  }
  return state;
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}

// The decision of one direction against the live state. `pins` (schemaVersion, mode, revision, gateRevision) are compared only when given (an apply); a status reports the decision without pins.
export function decide(state,direction,pins=null){
 const move=DIRECTIONS[direction];
 if(!move)return 'direction_invalid';
 if(state.schemaVersion===null)return 'schema_contract_unexpected';
 if(state.schemaVersion<MIN_SCHEMA_VERSION)return 'schema_below_72';
 if(state.missing.length)return 'partial_schema';
 if(state.mismatched.length)return 'schema_definition_mismatch';
 if(state.controlRows!==1||!state.control)return 'control_row_unexpected';
 const {control}=state;
 if(control.id!==1||!MODES.has(control.mode)||!Number.isSafeInteger(control.revision)||control.revision<1||!['off','require'].includes(control.gate)||!Number.isSafeInteger(control.gateRevision)||control.gateRevision<1)return 'control_row_unexpected';
 if(control.gate!==move.from)return control.gate===move.to?'already_'+move.to:'gate_unexpected';
 if(pins){
  if(state.schemaVersion!==pins.schemaVersion)return 'stale_schema_version';
  if(control.mode!==pins.mode)return 'stale_mode';
  if(control.revision!==pins.revision)return 'stale_control_revision';
  if(control.gateRevision!==pins.gateRevision)return 'stale_gate_revision';
 }
 return 'ready';
}
export const view=state=>state?({schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,pinnedDefinitions:state.pinned+'/'+Object.keys(PINNED_OBJECTS).length,missingDefinitions:state.missing,mismatchedDefinitions:state.mismatched,controlRows:state.controlRows,control:state.control,
 appendOnly:{receipts:state.receipts,receiptsWithMeasurement:state.measured,metadataHistoryRows:state.history,ownerCommandRows:state.commands},
 observational:{scopedOpenReceipts:state.scopedOpen,oldestScopedOpenReceipt:state.oldestScopedOpen,revisionsWithWitness:state.witnessed,metadataFieldRows:state.fields,ownerReleaseRows:state.releases}}):null;

// The write, one attempt. Nothing here is a retry: a failed statement is read back ONCE and classified.
async function write(binding,sql,params,ctx){
 ctx.track('unknown');
 try{await binding.batch([binding.prepare(sql).bind(...params)]);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  throw error instanceof D1Error&&error.kind==='statement'?new OperatorStop('statement_failed',3,{statement:true}):error;
 }
}
// A lost or wrapped transport answer: a D1 `write_uncertain` anywhere in the cause chain. The request may still land late. (It only names a reason; it is NOT what decides zero effect, see `answered`.)
const lostResponse=error=>{for(let current=error,depth=0;current&&depth<6;depth++,current=current.cause)if(current instanceof D1Error&&current.kind==='write_uncertain')return true;return false;};
// POSITIVE evidence of a known outcome, the only thing that may qualify an unchanged readback as a zero effect: an ACKNOWLEDGED statement (the batch call returned) or a DEFINITIVE refusal that `write()` itself classified (an OperatorStop:
// the binding refused before dispatch, or D1 answered with a statement error). Any other exception after dispatch, typed or not, wrapped or not, is unclassified: the request may still land, so it is never a proven zero effect.
const answered=thrown=>thrown===null||thrown instanceof OperatorStop;
const KEYS=['id','mode','revision','gate','gateRevision','updatedAt','updatedBy'];
const sameControl=(a,b)=>Boolean(a&&b)&&KEYS.every(key=>a[key]===b[key]);

export async function execute(command,{binding,ctx={track:()=>{}},params={},clock=()=>new Date().toISOString()}){
 const before=await readState(binding);
 if(command==='status')return {operation:'status',writes:false,writeState:'none',requireDecision:decide(before,'require'),rollbackDecision:decide(before,'off'),...view(before)};
 const direction=params.direction;
 const decision=decide(before,direction,{schemaVersion:params.schemaVersion,mode:params.mode,revision:params.revision,gateRevision:params.gateRevision});
 if(decision!=='ready')throw new OperatorStop(decision,3,{state:view(before)});
 const move=DIRECTIONS[direction];
 const at=clock();
 if(typeof at!=='string'||at.length<20)throw new OperatorStop('clock_invalid',3);
 // The exact transition this operation attributes to itself: the control row it expects to see, including ITS timestamp and operator token (unique per GO). Only this exact row, with cardinality one, is a committed flip.
 const expected={id:1,mode:before.control.mode,revision:before.control.revision+1,gate:move.to,gateRevision:before.control.gateRevision+1,updatedAt:at,updatedBy:params.operator};
 const request={direction,from:move.from,to:move.to,expectedSchemaVersion:params.schemaVersion,expectedMode:params.mode,expectedRevision:params.revision,expectedGateRevision:params.gateRevision,operator:params.operator,at};
 let thrown=null;
 try{await write(binding,FLIP_SQL,[move.to,at,params.operator,params.mode,params.revision,move.from,params.gateRevision,params.schemaVersion],ctx);}
 catch(error){thrown=error;}
 const uncertain=(reason,extra={})=>{ctx.track('unknown');return new OperatorStop('write_uncertain',3,{reason,retry:false,request,before:view(before),...extra});};
 let after;
 try{after=await readState(binding);}
 catch{throw uncertain('readback_unreadable');}
 const known=answered(thrown);
 const intact=after.schemaVersion===before.schemaVersion&&!after.missing.length&&!after.mismatched.length&&after.controlRows===1;
 if(intact&&sameControl(after.control,expected)){
  // Attributable to this operation (exact row, cardinality one, its own timestamp and token). The append-only counts must not be lower; mutable counts are observed, never asserted.
  const lower=MONOTONIC.filter(key=>after[key]<before[key]);
  if(lower.length)throw uncertain('readback_mismatch',{problems:lower.map(key=>key+'_decreased'),after:view(after)});
  ctx.track('committed');
  return {operation:'set-gate',direction,writes:true,writeState:'committed',request,rowsWritten:ROWS_WRITTEN_NOTE,before:view(before),after:view(after)};
 }
 // Proven zero effect: the outcome was KNOWN by positive evidence (an acknowledged statement or a definitive refusal, `answered`), the pinned definitions and the whole control row are exactly the before image. A new attempt needs a fresh preflight and a GO that still holds.
 if(intact&&known&&sameControl(after.control,before.control)){
  ctx.track('none');
  throw new OperatorStop(thrown instanceof OperatorStop?thrown.reason:'not_applied',3,{retry:false,request,before:view(before),after:view(after)});
 }
 // Everything else is unproved: a lost response, a control row that moved to something else (including a concurrent change), a missing or unreadable control row, changed definitions. Never `none`, never retried.
 throw uncertain(!known?(lostResponse(thrown)?'response_lost':'write_error_unclassified'):after.control?'unexpected_transition':'control_unreadable',{after:view(after),...(thrown instanceof OperatorStop&&thrown.reason!=='write_uncertain'?{statementError:thrown.reason}:{})});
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
 const revision=integer(parsed.revision),gateRevision=integer(parsed.gateRevision),schemaVersion=integer(parsed.schemaVersion);
 if(!MODES.has(parsed.mode)||revision===null||gateRevision===null||schemaVersion===null||schemaVersion<MIN_SCHEMA_VERSION||!TOKEN.test(parsed.operator||''))throw new OperatorStop('usage',2);
 return {command:'set-gate',params:{direction:parsed.direction,schemaVersion,mode:parsed.mode,revision,gateRevision,operator:parsed.operator}};
}

export async function runMeasureGateProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,clock}={}){
 const ctx={writeState:'none',bookmark:null,evidence:null,track(state){ctx.writeState=state;}};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  if(parsed.command==='set-gate')ctx.evidence={request:{direction:parsed.params.direction,expectedSchemaVersion:parsed.params.schemaVersion,expectedMode:parsed.params.mode,expectedRevision:parsed.params.revision,expectedGateRevision:parsed.params.gateRevision,operator:parsed.params.operator},statement:'one compare-and-set UPDATE of film_metadata_provenance_control id 1',rowsWritten:ROWS_WRITTEN_NOTE};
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
