// ADR 0244 Part T (AIR-725, node D1): the DORMANT measured-receipt vocabulary over migration 0061 (`migrations/0061_receipt_effect_measurement.sql`). Nothing in the Worker imports this module and migration 0061 is applied by
// no deploy (node D2 is a separate owner GO); the writer that uses it is node D3 and the gate stays `off` until node D4. It is the one place that names the scope, the 23 columns and the statements the tests prove.
//
// SCOPE (D0 finding F3): a receipt is measured only when its ORIGIN and OPERATION are both in the lists below. The scope is selected by origin and operation, never by "a receipt tail is present":
// `film_sync_state`, the owner route (no receipt), merge, credits, Person, localization and admission writers are outside it and never carry a measurement.
import {fenced} from './canonical-mutations.js';
import {failed} from './film-person-authority.js';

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

// The SET fragment {sets,values} of the settled columns, for the receipt-only `transition('applied')` of a scoped receipt (node D3 turns it on with `settle`).
export const settledMeasure=()=>measureOf(settledColumns());

// The two statements a scoped writer appends INSTEAD of `fenced.receiptTail(...)` (node D3 wires it): the applied UPDATE with the measurement columns, and the `changes()>=1` assertion.
// The scope is selected here by origin and operation, so a call for a receipt outside the scope is refused before the database is touched.
export function measuredTail({origin,operation,requestId,attempt,target,now,measurement}){
 if(!isMeasuredScope(origin,operation))throw failed('film_person_invalid');
 if(!Array.isArray(measurement)||!measurement.length||measurement.some(item=>!item||typeof item.name!=='string'||!MEASURE_COLUMNS.includes(item.name)))throw failed('film_person_invalid');
 return fenced.appliedTail({requestId,attempt,target,now,measure:measureOf(measurement)});
}
// The scoped witness BUMP for one receipt (the plain BUMP for everything outside the scope). One function, so a test can enumerate every scoped writer and assert none uses the plain BUMP (node D3).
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
