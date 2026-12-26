// ADR 0244 Part T (AIR-725 node D1, AIR-727 node D3): the measured-receipt vocabulary over migration 0063 (`migrations/0063_receipt_effect_measurement.sql`, applied by node D2) AND the writer wiring and receipt-derived reports of node D3. The gate (`measure_gate`) stays `off` until node D4, so every classification this module builds is inert on deploy: the database accepts it, nothing enforces presence yet. It is the one place that names the scope, the 23 columns, the statements and the report aggregates.
//
// SCOPE (D0 finding F3): a receipt is measured only when its ORIGIN and OPERATION are both in the lists below. The scope is selected by origin and operation, never by "a receipt tail is present":
// `film_sync_state`, the owner route (no receipt), merge, credits, Person, localization and admission writers are outside it and never carry a measurement.
import {readSchemaFact} from './schema-fact.js';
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
  return await readSchemaFact(database,'projection_run.attempt_gen_lease',async()=>{
   const result=await database.prepare("SELECT name FROM pragma_table_info('projection_run') WHERE name IN ('attempt_gen','lease_id')").all();
   const names=new Set((result?.results??[]).map(row=>row.name));
   return names.has('attempt_gen')&&names.has('lease_id');
  });
 }catch{return false;}
}
// The attributed value of `measure_gen` for the catalog_enrichment lease this batch already holds. A subquery over `attempt_gen` is only valid on a schema that has it: callers take this branch only after `attemptGenCapability`.
export const ATTEMPT_GEN_SQL="(SELECT attempt_gen FROM projection_run WHERE projection='catalog_enrichment' AND lease_id=?)";

// ---- Node D3 (AIR-727): schema capability, EPG lineage attribution and receipt-derived reports ----
// The measurement schema (migration 0063) is all-or-nothing in the chain, but code deployed before its apply must keep the legacy tail byte for byte. The capability is probed from the ACTUAL tables (never a filename or version):
// the receipt measurement column, the revision witness column and the gate column must all be present. Three states stay distinct: `present` (all proven), `absent` (the probe ran and found none — a proven pre-0063 schema) and
// `unavailable` (the probe failed or found a partial schema — never reported as absent). The writer/settle fallbacks key on `present` only; reporting surfaces must not call `unavailable`/`partial` absent.
const MEASURE_PROBE="SELECT (SELECT COUNT(*) FROM pragma_table_info('canonical_write_receipt') WHERE name='measure_state') AS receipt,(SELECT COUNT(*) FROM pragma_table_info('canonical_revision') WHERE name='last_request_id') AS witness,(SELECT COUNT(*) FROM pragma_table_info('film_metadata_provenance_control') WHERE name='measure_gate') AS gate";
export async function measureSchemaState(database){
 try{
  if(!database||typeof database.prepare!=='function')return 'unavailable';
  const row=await one(database,MEASURE_PROBE,[]);
  const found=[Number(row?.receipt)>0,Number(row?.witness)>0,Number(row?.gate)>0];
  if(found.every(Boolean))return 'present';
  return found.some(Boolean)?'unavailable':'absent';
 }catch{return 'unavailable';}
}
export async function measureSchemaPresent(database){return await measureSchemaState(database)==='present';}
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
// Receipts are immutable once applied and their measurement columns never change: lifetime is one aggregate by origin; an EPG freeze is the lineage's
// cumulative attributed sum COMPUTED IN the outcome's own batch and stored on the immutable outcome row (`lineageProvenanceSql`, staged nullable
// payload — the delta a report shows is that stored cumulative minus the stored previous cumulative, never a read-time recomputation by caller clock,
// so a late commit with a pre-bound timestamp cannot rewrite history); and a C1 episode sum is the direct disjoint SUM over its closed `measure_gen`
// interval (written once into the episode row by the seal — the one freeze, no second one; its stored scope is that attributed subset, never proven complete).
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
// a − b over two report aggregates (buckets and the seventeen counters), for residuals and stored-freeze deltas.
export const provenanceMinus=minusAggregate;
// The lifetime aggregate by origin (ADR 0244 decision 20): the four scoped origins only, one indexed pass over the partial attribution index per origin group.
// `{available:false,reason:'schema_missing'}` only on a PROVEN absent schema; a failed/partial probe is `reason:'unavailable'`, never absence.
export async function receiptLifetime(database){
 const state=await measureSchemaState(database);
 if(state!=='present')return {available:false,reason:state==='absent'?'schema_missing':'unavailable'};
 const rows=await many(database,'SELECT origin,'+BUCKET_SQL+','+SUM_SQL+' FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_run WHERE '+SCOPE_SQL+' GROUP BY origin ORDER BY origin',[]);
 return {available:true,origins:rows.map(row=>({origin:row.origin,...aggregateOf(row)}))};
}
// The direct disjoint SUM of one closed C1 generation interval (ADR 0244 decision 20; the seal of ADR 0247 stores exactly this shape).
// Its scope is the gen-attributed subset only: receipts measured without a generation (or before the column existed) are invisible to it, so a
// zero unknown/unmeasured inside the subset never proves complete episode coverage — `coverage` states that scope on every result.
export async function episodeProvenance(database,{lower,upper}={}){
 if(!Number.isInteger(lower)||!Number.isInteger(upper)||lower<1||upper<lower)throw failed('film_person_invalid');
 const state=await measureSchemaState(database);
 if(state!=='present')return {available:false,reason:state==='absent'?'schema_missing':'unavailable',lower,upper,coverage:'attributed_subset'};
 const row=await one(database,'SELECT '+BUCKET_SQL+','+SUM_SQL+' FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_gen WHERE '+SCOPE_SQL+" AND origin='catalog_enrichment' AND measure_gen BETWEEN ? AND ?",[lower,upper]);
 return {available:true,lower,upper,coverage:'attributed_subset',...aggregateOf(row)};
}
// The lineage match: the exact lineage key, or a chain key of the same lineage carrying its `:e<epoch>` proof segment. Bound by length, so no LIKE wildcards of a run id can widen the scope.
function lineageWhere(lineage,alias=''){
 const len=String(lineage).length,p=alias+'measure_run_key';
 return {where:p+" IS NOT NULL AND substr("+p+",1,?) = ? AND (length("+p+") = ? OR (substr("+p+",?+1,2) = ':e' AND length(substr("+p+",?+3)) > 0 AND substr("+p+",?+3) NOT GLOB '*[^0-9]*'))",binds:[len,lineage,len,len,len,len]};
}
async function lineageCumulative(database,lineage,throughAt){
 const {where,binds}=lineageWhere(lineage);
 const sql='SELECT '+BUCKET_SQL+','+SUM_SQL+' FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_run WHERE '+SCOPE_SQL+" AND origin='epg' AND "+where+(throughAt?' AND settled_at<=?':'');
 const row=await one(database,sql,throughAt?[...binds,throughAt]:binds);
 return aggregateOf(row);
}
// The stored-freeze payload expression for ONE outcome insert (ADR 0244 decision 20, reviews P1.1/P1.1a): evaluated INSIDE the outcome's own
// batch, so the cumulative is exactly the receipts committed before that batch — a later commit, whatever caller-bound timestamp it carries, is
// never inside it. `previous` is the latest prior outcome's stored cumulative BY DURABLE INSERTION ORDER (`rowid` of the append-only outcome
// table — never caller timestamps or id spelling, which misorder same-timestamp stopped/held rows): the explicit zero aggregate when no prior
// outcome exists (empty sum = 0, so a first freeze's delta is its cumulative), NULL when the latest prior outcome carries no payload (unproven
// history stays unknown, never a fabricated zero). Returns {expr, binds} for splicing into the outcome INSERT's select list.
export function lineageProvenanceSql({programmeRunId,inputGeneration}={}){
 if(typeof programmeRunId!=='string'||!programmeRunId||!Number.isInteger(inputGeneration)||inputGeneration<0)throw failed('film_person_invalid');
 const lineage=programmeRunId+':'+inputGeneration;
 const {where,binds}=lineageWhere(lineage,'r.');
 const leaf=([column,path])=>"'"+path.at(-1)+"',a."+column;
 const top=COUNTER_FIELDS.filter(([,path])=>path.length===1).map(leaf);
 const refusals=COUNTER_FIELDS.filter(([,path])=>path.length===2).map(leaf);
 const at=top.indexOf(top.find(item=>item.startsWith("'agreed'")));
 const countsJson="json_object("+[...top.slice(0,at+1),"'refusals',json_object("+refusals.join(',')+")",...top.slice(at+1)].join(',')+")";
 const buckets=['receipts','measured','attributed','unattributed','settled','unmeasured','unknown'].map(name=>"'"+name+"',a."+name).join(',');
 const aggregate="SELECT json_object("+buckets+",'counts',"+countsJson+") FROM (SELECT "+BUCKET_SQL+','+SUM_SQL+" FROM canonical_write_receipt r INDEXED BY canonical_write_receipt_measure_run WHERE "+SCOPE_SQL+" AND r.origin='epg' AND "+where+") a";
 const zeroCounts={};
 for(const [,path] of COUNTER_FIELDS){let target=zeroCounts;for(const part of path.slice(0,-1))target=target[part]??={};target[path.at(-1)]=0;}
 const zeroAggregate=JSON.stringify({receipts:0,measured:0,attributed:0,unattributed:0,settled:0,unmeasured:0,unknown:0,counts:zeroCounts}).replace(/'/g,"''");
 const previous="SELECT CASE WHEN COUNT(*)=0 THEN '"+zeroAggregate+"' ELSE json_extract((SELECT p2.provenance_json FROM canonical_producer_outcome p2 WHERE p2.programme_run_id=? AND p2.input_generation=? ORDER BY p2.rowid DESC LIMIT 1),'$.cumulative') END FROM canonical_producer_outcome p WHERE p.programme_run_id=? AND p.input_generation=?";
 return {expr:"json_object('v',1,'cumulative',json(("+aggregate+")),'previous',json(("+previous+")))",binds:[...binds,programmeRunId,inputGeneration,programmeRunId,inputGeneration]};
}
// One stored cumulative/previous payload value -> the report aggregate shape, or null when absent or malformed (never a partial guess).
function storedAggregate(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const out={};
 for(const key of ['receipts','measured','attributed','unattributed','settled','unmeasured','unknown']){
  const n=Number(value[key]);if(!Number.isFinite(n)||n<0)return null;out[key]=n;
 }
 if(!value.counts||typeof value.counts!=='object')return null;
 const counts={};
 for(const [column,path] of COUNTER_FIELDS){
  let v=value.counts;for(const part of path)v=v?.[part];
  const n=Number(v);if(!Number.isFinite(n)||n<0)return null;
  let target=counts;for(const part of path.slice(0,-1))target=target[part]??={};
  target[path.at(-1)]=n;
 }
 return {...out,counts};
}
// The EPG report of one lineage (ADR 0244 decision 20, review P1.1a): each outcome's STORED cumulative freeze (computed in its own batch, never
// recomputed from caller timestamps at read time), sequenced by DURABLE INSERTION ORDER (`rowid` of the append-only outcome table — the same
// order the builder used for `previous`, so same-timestamp stopped/held rows can never be misordered by caller clock or id spelling). A delta is
// this cumulative minus the previous outcome's stored cumulative in that order; the lineage's first outcome subtracts the empty sum (zero), so its
// delta is its cumulative. The frozen total is the last included outcome's stored cumulative in insertion order, and the attributed residual is
// `live - frozen` (late commits after an outcome are legitimate and visible there, never inside a frozen total). An outcome without a stored
// payload (written before the payload column, or malformed) has unknown cumulative/delta, poisons the delta of its successor (unproven history:
// unknown, never a fabricated zero), and makes the frozen total through it unknown — never a recomputed guess. `throughOutcomeId` bounds the
// frozen side; the live side is always now.
export async function epgLineageReport(database,{programmeRunId,inputGeneration,throughOutcomeId=null}={}){
 if(typeof programmeRunId!=='string'||!programmeRunId||!Number.isInteger(inputGeneration)||inputGeneration<0)throw failed('film_person_invalid');
 const state=await measureSchemaState(database);
 if(state!=='present')return {available:false,reason:state==='absent'?'schema_missing':'unavailable'};
 let outcomes,payloadPresent=false;
 try{
  const probe=await one(database,"SELECT COUNT(*) AS n FROM pragma_table_info('canonical_producer_outcome') WHERE name='provenance_json'",[]);
  payloadPresent=Number(probe?.n)>0;
  outcomes=await many(database,'SELECT id,at,outcome,owner_epoch'+(payloadPresent?',provenance_json':'')+' FROM canonical_producer_outcome WHERE programme_run_id=? AND input_generation=? ORDER BY rowid ASC',[programmeRunId,inputGeneration]);
 }catch{return {available:false,reason:'unavailable'};}
 const lineage=programmeRunId+':'+inputGeneration;
 if(throughOutcomeId!==null&&!outcomes.some(row=>row.id===throughOutcomeId))return {available:false,reason:'outcome_not_found',lineage,payloadPresent};
 const throughIndex=throughOutcomeId===null?outcomes.length-1:outcomes.findIndex(row=>row.id===throughOutcomeId);
 const cumulativeOf=row=>{
  if(!payloadPresent||row.provenance_json==null)return null;
  let payload=null;try{payload=JSON.parse(row.provenance_json);}catch{payload=null;}
  return payload?storedAggregate(payload.cumulative):null;
 };
 const entries=outcomes.slice(0,throughIndex+1).map((row,index)=>{
  const cumulative=cumulativeOf(row);
  const previousCumulative=index===0?EMPTY_AGGREGATE():cumulativeOf(outcomes[index-1]);
  return {outcomeId:row.id,at:row.at,outcome:row.outcome,ownerEpoch:row.owner_epoch??null,cumulative,delta:cumulative&&previousCumulative?provenanceMinus(cumulative,previousCumulative):null};
 });
 const frozen=entries.length?entries.at(-1).cumulative:null;
 const live=await lineageCumulative(database,lineage,null);
 return {available:true,lineage,payloadPresent,throughOutcomeId,outcomes:entries,frozen,residual:frozen?provenanceMinus(live,frozen):null,live};
}
