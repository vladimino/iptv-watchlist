// ADR 0244 Part T (AIR-725 node D1, AIR-727 node D3): the measured-receipt vocabulary over migration 0063 (`migrations/0063_receipt_effect_measurement.sql`, applied by node D2) AND the writer wiring and receipt-derived reports of node D3. The gate (`measure_gate`) stays `off` until node D4, so every classification this module builds is inert on deploy: the database accepts it, nothing enforces presence yet. It is the one place that names the scope, the 23 columns, the statements and the report aggregates.
//
// SCOPE (D0 finding F3): a receipt is measured only when its ORIGIN and OPERATION are both in the lists below. The scope is selected by origin and operation, never by "a receipt tail is present":
// `film_sync_state`, the owner route (no receipt), merge, credits, Person, localization and admission writers are outside it and never carry a measurement.
import {fenced} from './canonical-mutations.js';
import {failed,many,one} from './film-person-authority.js';

export const MEASURED_ORIGINS=Object.freeze(['epg','catalog_enrichment','metadata_sync','dictionary']);
export const MEASURED_OPERATIONS=Object.freeze(['film_facts','film_metadata']);
export const isMeasuredScope=(origin,operation)=>MEASURED_ORIGINS.includes(origin)&&MEASURED_OPERATIONS.includes(operation);

export const MEASURE_STATES=Object.freeze(['measured','settled','unmeasured']);
export const GATE_VALUES=Object.freeze(['off','require']);
// The seventeen `emptyCounts()` fields of src/film-metadata-provenance.js, in column order: [column, path in the counts object].
export const COUNTER_FIELDS=Object.freeze([
 ['measure_fills',['fills']],['measure_adoptions',['adoptions']],['measure_replacements',['replacements']],['measure_agreed',['agreed']],
 ['measure_ref_owner_kept',['refusals','owner_kept']],['measure_ref_stored_differs',['refusals','stored_differs']],['measure_ref_disagreement',['refusals','disagreement']],
 ['measure_ref_anchor_changed',['refusals','anchor_changed']],['measure_ref_attributed_kept',['refusals','attributed_kept']],['measure_ref_hold',['refusals','hold']],['measure_ref_language_kept',['refusals','language_kept']],
 ['measure_source_absent',['source_absent']],['measure_same_rank_conflict',['same_rank_conflict']],['measure_agreement_stale',['agreement_stale']],['measure_provenance_mismatch',['provenance_mismatch']],
 ['measure_history',['history']],['measure_owner_actions',['owner_actions']],
].map(Object.freeze));
export const COUNTER_COLUMNS=Object.freeze(COUNTER_FIELDS.map(item=>item[0]));
export const MEASURE_COLUMNS=Object.freeze(['measure_state','measure_reason','measure_mode','measure_control_revision','measure_run_key','measure_gen',...COUNTER_COLUMNS]);
export const WITNESS_COLUMNS=Object.freeze(['last_request_id','last_request_revision']);
export const GATE_COLUMNS=Object.freeze(['measure_gate','measure_gate_revision']);

const KEY=/^[A-Za-z0-9:._/=+@-]{1,200}$/;
const count=value=>Number.isInteger(value)&&value>=0;
// The counters of a `emptyCounts()`-shaped object as the ordered integer vector of the columns. Anything but a complete non-negative integer set is refused: a missing field is never read as zero.
export function counterVector(counts){
 if(!counts||typeof counts!=='object')throw failed('film_person_invalid');
 return COUNTER_FIELDS.map(([,path])=>{
  let value=counts;
  for(const part of path){if(value===null||typeof value!=='object')throw failed('film_person_invalid');value=value[part];}
  if(!count(value))throw failed('film_person_invalid');
  return value;
 });
}
// `gen` is NULL (unattributed), an integer lease generation, or `{lease}`: the C1 attribution bound in the applied statement itself (see ATTEMPT_GEN_SQL), valid only on a schema with the capability.
const attribution=({runKey=null,gen=null}={})=>{
 if(runKey!==null&&(typeof runKey!=='string'||!KEY.test(runKey)))throw failed('film_person_invalid');
 if(gen!==null&&!(Number.isInteger(gen)&&gen>=1)&&!(typeof gen==='object'&&typeof gen.lease==='string'&&gen.lease))throw failed('film_person_invalid');
 return {runKey,gen};
};
const genEntry=gen=>gen!==null&&typeof gen==='object'?{name:'measure_gen',sql:ATTEMPT_GEN_SQL,value:gen.lease}:{name:'measure_gen',value:gen};
const revisionOk=value=>Number.isInteger(value)&&value>=1;

// The measurement of a mutation in ACTIVE mode (enforce or hold): the exact final-plan counters (a zero vector is valid) under the live mode and control revision. `reason:'no_metadata'` only tags the zero vector of a
// call without a metadata input; it is a diagnostic, never an exemption. Attribution (`runKey`, `gen`) is optional and NULL means measured and unattributed.
export function measuredColumns({counts,mode,controlRevision,reason=null,runKey=null,gen=null}){
 if(mode!=='enforce'&&mode!=='hold')throw failed('film_person_invalid');
 if(!revisionOk(controlRevision)||(reason!==null&&reason!=='no_metadata'))throw failed('film_person_invalid');
 const owner=attribution({runKey,gen}),vector=counterVector(counts);
 return [{name:'measure_state',value:'measured'},{name:'measure_reason',value:reason},{name:'measure_mode',value:mode},{name:'measure_control_revision',value:controlRevision},{name:'measure_run_key',value:owner.runKey},genEntry(owner.gen),...COUNTER_COLUMNS.map((name,index)=>({name,value:vector[index]}))];
}
// Mode `off` (before the first enforce): the counters are unknown, not zero.
export function unmeasuredColumns({controlRevision,runKey=null,gen=null}){
 if(!revisionOk(controlRevision))throw failed('film_person_invalid');
 const owner=attribution({runKey,gen});
 return [{name:'measure_state',value:'unmeasured'},{name:'measure_reason',value:'mode_off'},{name:'measure_mode',value:'off'},{name:'measure_control_revision',value:controlRevision},{name:'measure_run_key',value:owner.runKey},genEntry(owner.gen)];
}
// An exact-proof historical settle: no own effect, every counter 0, no attribution and no mode.
export function settledColumns(){
 return [{name:'measure_state',value:'settled'},...COUNTER_COLUMNS.map(name=>({name,value:0}))];
}
const measureOf=entries=>({sets:entries.map(item=>item.name+'='+(item.sql??'?')).join(','),values:entries.map(item=>item.value)});

// The SET fragment {sets,values} of the settled columns, for the receipt-only `transition('applied')` of a scoped receipt (enabled by the `settle` option, node D3).
export const settledMeasure=()=>measureOf(settledColumns());

// The two statements a scoped writer appends INSTEAD of `fenced.receiptTail(...)` (wired by node D3 in `writeFilmFacts`): the applied UPDATE with the measurement columns, and the `changes()>=1` assertion.
// The scope is selected here by origin and operation, so a call for a receipt outside the scope is refused before the database is touched.
export function measuredTail({origin,operation,requestId,attempt,target,now,measurement}){
 if(!isMeasuredScope(origin,operation))throw failed('film_person_invalid');
 if(!Array.isArray(measurement)||!measurement.length||measurement.some(item=>!item||typeof item.name!=='string'||!MEASURE_COLUMNS.includes(item.name)))throw failed('film_person_invalid');
 return fenced.appliedTail({requestId,attempt,target,now,measure:measureOf(measurement)});
}
// The scoped witness BUMP for one receipt (the plain BUMP for everything outside the scope). One function (wired by node D3 in `writeFilmFacts`), so a test can enumerate every scoped writer and assert none uses the plain BUMP.
export function bumpFor({origin,operation,requestId,kind,id,at}){
 return isMeasuredScope(origin,operation)?fenced.witnessBump(kind,id,at,requestId):[fenced.BUMP,[kind,id,at]];
}

// F4 capability (D0): C1 attribution names `projection_run.attempt_gen`, a column that is not in every schema. The attributed branch is taken only when the ACTUAL `projection_run` schema has the column and the lease it
// belongs to (`lease_id`), never on a held filename or a schema version. Without the proof the C1 write is measured and unattributed (`measure_gen` NULL); the attribution is not lost for good, later writes attribute once the
// capability appears. `database` is a D1 handle (`prepare().all()`), read once per caller.
export async function attemptGenCapability(database){
 try{
  const result=await database.prepare("SELECT name FROM pragma_table_info('projection_run') WHERE name IN ('attempt_gen','lease_id')").all();
  const names=new Set((result?.results??[]).map(row=>row.name));
  return names.has('attempt_gen')&&names.has('lease_id');
 }catch{return false;}
}
// The attributed value of `measure_gen` for the catalog_enrichment lease this batch already holds. A subquery over `attempt_gen` is only valid on a schema that has it: callers take this branch only after `attemptGenCapability`.
export const ATTEMPT_GEN_SQL="(SELECT attempt_gen FROM projection_run WHERE projection='catalog_enrichment' AND lease_id=?)";

// ---- Node D3 (AIR-727): schema capability, EPG lineage attribution and receipt-derived reports ----
// The measurement schema (migration 0063) is all-or-nothing in the chain, but code deployed before its apply must keep the legacy tail byte for byte. The capability is probed from the ACTUAL tables (never a filename or version):
// the receipt measurement column, the revision witness column and the gate column must all be present; anything partial or unreadable reads as absent, and the writer/settle paths take the legacy branch.
const MEASURE_PROBE="SELECT (SELECT COUNT(*) FROM pragma_table_info('canonical_write_receipt') WHERE name='measure_state') AS receipt,(SELECT COUNT(*) FROM pragma_table_info('canonical_revision') WHERE name='last_request_id') AS witness,(SELECT COUNT(*) FROM pragma_table_info('film_metadata_provenance_control') WHERE name='measure_gate') AS gate";
export async function measureSchemaPresent(database){
 try{
  if(!database||typeof database.prepare!=='function')return false;
  const row=await one(database,MEASURE_PROBE,[]);
  return Number(row?.receipt)>0&&Number(row?.witness)>0&&Number(row?.gate)>0;
 }catch{return false;}
}
// The live gate and provenance mode of the control row, or null when the measurement schema is absent/unreadable (honest unknown, never a guessed `off`).
export async function measureGateState(database){
 try{
  if(!database||!await measureSchemaPresent(database))return null;
  const row=await one(database,'SELECT mode,revision,measure_gate,measure_gate_revision FROM film_metadata_provenance_control WHERE id=1',[]);
  if(!row)return null;
  return {mode:row.mode,revision:Number(row.revision),gate:row.measure_gate,gateRevision:Number(row.measure_gate_revision)};
 }catch{return null;}
}
// EPG attribution (ADR 0244 decision 20, D0 finding F10): ONE lineage key `programmeRunId:inputGeneration` — the `snapshotLabel` shape of the producer fence — carried by both fence kinds, so a retry write and the chain write it
// repairs are one lineage. A `chain` write additionally proves its owner epoch authoritatively, encoded as a trailing `:e<epoch>` segment; a `retry` write proves no epoch and invents none. `lineageOfRunKey` strips that one segment.
// A fence that cannot prove its lineage (unknown kind, malformed fields, a key outside the stored alphabet) attributes nothing: the receipt stays measured and unattributed, never a guessed lineage.
export function epgLineageOf(fence){
 if(!fence||typeof fence!=='object')return null;
 const {kind,programmeRunId,inputGeneration,epoch}=fence;
 if(typeof programmeRunId!=='string'||!programmeRunId||!Number.isInteger(inputGeneration)||inputGeneration<0)return null;
 const base=programmeRunId+':'+inputGeneration;
 let key=null;
 if(kind==='retry')key=base;
 else if(kind==='chain'){if(!Number.isInteger(epoch)||epoch<1)return null;key=base+':e'+epoch;}
 if(key===null||!KEY.test(key))return null;
 return key;
}
export function lineageOfRunKey(key){
 if(typeof key!=='string'||!key)return null;
 const cut=key.lastIndexOf(':');
 return cut>0&&/^e\d+$/.test(key.slice(cut+1))?key.slice(0,cut):key;
}
// ---- receipt-derived reports (ADR 0244 decision 20) ----
// Receipts are immutable once applied and their measurement columns never change, so a report over a disjoint scope is stable without any freeze/accumulator table: lifetime is one aggregate by origin, an EPG freeze is
// the cumulative attributed sum at an outcome's own `at` minus the cumulative at the prior outcome of the same lineage (late commits land in the residual, never in a frozen delta), and a C1 episode sum is the direct
// disjoint SUM over its closed `measure_gen` interval (written once into the episode row by the seal — the one freeze, no second one).
// Buckets are always separate: measured (attributed or not), settled, unmeasured and unknown (`measure_state IS NULL`: old code or a gate-off interval) are COUNTED beside the measured counter sums, never inside them.
// Counter sums cover `measured` rows only (`settled` counters are zero by shape; `unmeasured`/unknown counters are NULL, unknown, never zero).
const SCOPE_SQL="origin IN ('epg','catalog_enrichment','metadata_sync','dictionary') AND operation IN ('film_facts','film_metadata') AND state='applied'";
const BUCKET_SQL="COUNT(*) AS receipts,"
 +"SUM(CASE WHEN measure_state='measured' THEN 1 ELSE 0 END) AS measured,"
 +"SUM(CASE WHEN measure_state='measured' AND (measure_run_key IS NOT NULL OR measure_gen IS NOT NULL) THEN 1 ELSE 0 END) AS attributed,"
 +"SUM(CASE WHEN measure_state='measured' AND measure_run_key IS NULL AND measure_gen IS NULL THEN 1 ELSE 0 END) AS unattributed,"
 +"SUM(CASE WHEN measure_state='settled' THEN 1 ELSE 0 END) AS settled,"
 +"SUM(CASE WHEN measure_state='unmeasured' THEN 1 ELSE 0 END) AS unmeasured,"
 +"SUM(CASE WHEN measure_state IS NULL THEN 1 ELSE 0 END) AS unknown";
const SUM_SQL=COUNTER_COLUMNS.map(column=>'SUM(CASE WHEN measure_state=\'measured\' THEN '+column+' ELSE 0 END) AS '+column).join(',');
// One aggregate row -> the report shape: bucket counts plus the seventeen counters in the `emptyCounts()` shape.
function aggregateOf(row){
 const counts={};
 for(const [column,path] of COUNTER_FIELDS){
  let target=counts;
  for(const part of path.slice(0,-1))target=target[part]??={};
  target[path.at(-1)]=Number(row?.[column]??0);
 }
 const num=name=>Number(row?.[name]??0);
 return {receipts:num('receipts'),measured:num('measured'),attributed:num('attributed'),unattributed:num('unattributed'),settled:num('settled'),unmeasured:num('unmeasured'),unknown:num('unknown'),counts};
}
const EMPTY_AGGREGATE=()=>aggregateOf({});
function minusAggregate(a,b){
 const out={};
 for(const key of ['receipts','measured','attributed','unattributed','settled','unmeasured','unknown'])out[key]=(a?.[key]??0)-(b?.[key]??0);
 const counts={};
 for(const [column,path] of COUNTER_FIELDS){
  const at=(source)=>{let value=source;for(const part of path)value=value?.[part]??0;return value;};
  let target=counts;
  for(const part of path.slice(0,-1))target=target[part]??={};
  target[path.at(-1)]=at(a?.counts,path)-at(b?.counts,path);
 }
 return {...out,counts};
}
// The lifetime aggregate by origin (ADR 0244 decision 20): the four scoped origins only, one indexed pass over the partial attribution index per origin group. `{available:false}` when the measurement schema is absent.
export async function receiptLifetime(database){
 if(!await measureSchemaPresent(database))return {available:false,reason:'schema_missing'};
 const rows=await many(database,'SELECT origin,'+BUCKET_SQL+','+SUM_SQL+' FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_run WHERE '+SCOPE_SQL+' GROUP BY origin ORDER BY origin',[]);
 return {available:true,origins:rows.map(row=>({origin:row.origin,...aggregateOf(row)}))};
}
// The direct disjoint SUM of one closed C1 generation interval (ADR 0244 decision 20; the seal of ADR 0247 stores exactly this shape).
export async function episodeProvenance(database,{lower,upper}={}){
 if(!Number.isInteger(lower)||!Number.isInteger(upper)||lower<1||upper<lower)throw failed('film_person_invalid');
 if(!await measureSchemaPresent(database))return {available:false,reason:'schema_missing',lower,upper};
 const row=await one(database,'SELECT '+BUCKET_SQL+','+SUM_SQL+' FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_gen WHERE '+SCOPE_SQL+" AND origin='catalog_enrichment' AND measure_gen BETWEEN ? AND ?",[lower,upper]);
 return {available:true,lower,upper,...aggregateOf(row)};
}
// The lineage match: the exact lineage key, or a chain key of the same lineage carrying its `:e<epoch>` proof segment. Bound by length, so no LIKE wildcards of a run id can widen the scope.
function lineageWhere(lineage){
 const len=String(lineage).length;
 return {where:"measure_run_key IS NOT NULL AND substr(measure_run_key,1,?) = ? AND (length(measure_run_key) = ? OR (substr(measure_run_key,?+1,2) = ':e' AND length(substr(measure_run_key,?+3)) > 0 AND substr(measure_run_key,?+3) NOT GLOB '*[^0-9]*'))",binds:[len,lineage,len,len,len,len]};
}
async function lineageCumulative(database,lineage,throughAt){
 const {where,binds}=lineageWhere(lineage);
 const sql='SELECT '+BUCKET_SQL+','+SUM_SQL+' FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_run WHERE '+SCOPE_SQL+" AND origin='epg' AND "+where+(throughAt?' AND settled_at<=?':'');
 const row=await one(database,sql,throughAt?[...binds,throughAt]:binds);
 return aggregateOf(row);
}
// The EPG report of one lineage (ADR 0244 decision 20): each outcome's freeze delta against the prior outcome of the SAME lineage, the cumulative frozen total through the last included outcome and the attributed
// residual (`live - frozen`: late retries/reconciles/repairs are legitimate and visible, never added to a frozen delta, never an anomaly). `throughOutcomeId` bounds the frozen side to that outcome; the live side is always now.
export async function epgLineageReport(database,{programmeRunId,inputGeneration,throughOutcomeId=null}={}){
 if(typeof programmeRunId!=='string'||!programmeRunId||!Number.isInteger(inputGeneration)||inputGeneration<0)throw failed('film_person_invalid');
 if(!await measureSchemaPresent(database))return {available:false,reason:'schema_missing'};
 let outcomes;
 try{outcomes=await many(database,'SELECT id,at,outcome,owner_epoch FROM canonical_producer_outcome WHERE programme_run_id=? AND input_generation=? ORDER BY at,id',[programmeRunId,inputGeneration]);}
 catch{return {available:false,reason:'unavailable'};}
 const lineage=programmeRunId+':'+inputGeneration;
 if(throughOutcomeId!==null&&!outcomes.some(row=>row.id===throughOutcomeId))return {available:false,reason:'outcome_not_found',lineage};
 const included=throughOutcomeId===null?outcomes:outcomes.slice(0,outcomes.findIndex(row=>row.id===throughOutcomeId)+1);
 const deltas=[];let prior=EMPTY_AGGREGATE(),frozen=EMPTY_AGGREGATE();
 for(const row of included){
  const cumulative=await lineageCumulative(database,lineage,row.at);
  deltas.push({outcomeId:row.id,at:row.at,outcome:row.outcome,ownerEpoch:row.owner_epoch??null,delta:minusAggregate(cumulative,prior)});
  prior=cumulative;frozen=cumulative;
 }
 const live=await lineageCumulative(database,lineage,null);
 return {available:true,lineage,throughOutcomeId,outcomes:deltas,frozen,residual:minusAggregate(live,frozen),live};
}
