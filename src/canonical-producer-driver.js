// AIR-374 S4-4 (ADR 0128, Accepted as DESIGN). The DURABLE DRIVER of the canonical producer pass. DORMANT: nothing in the Worker imports this module, it is not bundled (build.mjs is unchanged), `epgSync` does not call it and no route, job, cron or
// Task does; it imports nothing from `worker.js`. It COMPOSES, and decides nothing itself: the plan identity, the strike machine, the classification, the result-row decisions and the retry decisions are the pure S4-1 module
// (src/canonical-producer-run.js); every durable write is the S4-3 store (src/canonical-producer-store.js, one fenced batch each); a unit is applied by the existing `apply*Units` of the producers (their own receipts, fences and kept outcomes).
// What is here, by ADR 0128 decision:
//   1  phase boundary      every exported function catches everything: a thrown error NEVER reaches the caller, it becomes a named result (`state:'error'` with a code, or a recorded stop). It touches no run stage, publication or executor budget (it has no access to them).
//   2,3 plan identity      `runEpgProducerPass` builds the ordered entries (digested units + the planner's per-unit refusals), the fingerprint, and opens or resumes the run by compare-and-set (`openEpgRun`).
//   5,7 slices and strikes the pass applies units one at a time (a ONE-unit sub-plan, so the outcome belongs to that unit), folds each outcome through `strikeStep`, and commits the durable prefix of a slice in ONE batch (`commitSlice`); a first or second
//                          strike is its own commit (`commitStrike`) and ends the step; the third strike and every named refusal are results written in the slice batch with the cursor move.
//   6  systemic stops      a systemic code, an unclassified code, a lost compare-and-set, a failed commit, a moved marker, an unresolved receipt: `commitStop` (best effort) and a `stopped` result; the cursor and the strike count stay as they were.
//   8  retry pass          `retryEpgProducerResults`: the due results of owner `unit`, revalidated by `retryDecision`, applied through the same appliers, settled only after write proof (`afterRetry`); the receipt-owned ones belong to the own-origin reconcile, called here.
//   11 completion          the pass-complete commit is the only claim of `applied_generation`; `readCanonicalFreshness` and `readerDecision` are the consumer boundary.
//   12 dictionary          `runDictionaryProducerPass` resolves each entry to a canonical Film and checks the owner review BEFORE the planner and the version mint.
// Required parameters (no default, ADR 0128 "Measurement gates"): `sliceSize`, `maxSlicesPerRun`, `sliceDeadlineMs` (and `limit` for the retry pass). The deadline must sit inside the 5 minute step lease with its margin, or the call is refused as `invalid_parameters`
// before the marker is read. Dormancy: below marker `open` a call reads the marker ONCE and returns `{state:'skipped'}`; nothing is written. Nothing here authorizes or performs a production read or write.
import {EPG_UNIT_HARD_CAP,applyEpgUnits,epgEvent,planEpgUnitsWithRefusals} from './canonical-epg-producer.js';
import {applyEpgPersonUnits,planEpgPersonUnitsWithRefusals,reconcileEpgRun} from './canonical-epg-person-producer.js';
import {applyDictionaryUnits,planDictionaryUnits} from './canonical-dictionary-producer.js';
import {FILM_FACTS_OPERATION,digestOf,filmFactsDigest,producerRouteOpen,resolveReleaseInput} from './canonical-producer-adapters.js';
import {PERSON_MUTATION_OPERATION,personMutationDigest} from './canonical-person-mutation-producer.js';
import {FILM_CREDITS_OPERATION,PERSON_STATE_OPERATION,unitDigest} from './canonical-person-adapters.js';
import {
 CLASS,afterRetry,keyOfRow,buildPlanEntries,canonicalFreshness,classOfCode,classifyProducerError,dictionaryUnitDigest,failureWrite,ownerReviewGuard,planFingerprint,prereqStamp,resumeIndex,retryDecision,strikeStep,
} from './canonical-producer-run.js';
import {
 DUE_LIMIT_MAX,SLICE_STATEMENT_CAP,commitPassComplete,commitResume,commitSlice,commitStop,commitStrike,dueResults,earlierLiveResults,epgRunForGeneration,liveCoverageObligations,liveMembershipCount,liveResult,liveRunResults,mintDictionaryRun,openEpgRun,settleResult,updateResult,
} from './canonical-producer-store.js';
import {emitEpgFilmCredits,planPersonUnitsForIdentity} from './canonical-producer-required-children.js';

// The step lease of the EPG executor (`LEASE_MS` and `BOUNDARY_MARGIN_MS` of src/epg-orchestration.js; a test pins both numbers to that file).
export const STEP_LEASE_MS=5*60000;
export const STEP_LEASE_MARGIN_MS=15000;
export const MAX_DEADLINE_MS=STEP_LEASE_MS-STEP_LEASE_MARGIN_MS;
export const MAX_SLICES_CEILING=1000;
const SLICE_BASE_STATEMENTS=4;
export const SUPERSEDE_PAGE=50;
export const SUPERSEDE_MAX_PAGES=20;
export const SAME_RUN_LIVE_LIMIT=200;
export const SAME_RUN_PAGE=100;
// The two bounds a caller may only LOWER (a test seam): a larger or invalid value is the reviewed constant.
export const supersedeBound=value=>Number.isInteger(value)&&value>=1?Math.min(value,SUPERSEDE_MAX_PAGES):SUPERSEDE_MAX_PAGES;
export const sameRunPageBound=value=>Number.isInteger(value)&&value>=1?Math.min(value,SAME_RUN_PAGE):SAME_RUN_PAGE;
export const sameRunBound=value=>Number.isInteger(value)&&value>=1?Math.min(value,SAME_RUN_LIVE_LIMIT):SAME_RUN_LIVE_LIMIT;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
export {classifyProducerError,applyEpgUnits,epgEvent,planEpgUnitsWithRefusals};
const codeOf=error=>classifyProducerError(error).code;
const keyOf=unit=>unit.kind+'\u0000'+unit.id;
function fail(code){const error=new Error(code);error.code=code;return error;}

// ---------------------------------------------------------------------------------------------------------------------------------
// Parameters.
// ---------------------------------------------------------------------------------------------------------------------------------
const intIn=(value,min,max)=>Number.isInteger(value)&&value>=min&&value<=max;
// Returns null when valid, otherwise the NAME of the first invalid parameter. Nothing has a default.
export function parameterProblem(params,{retry=false}={}){
 if(!plain(params))return 'params';
 if(!intIn(params.sliceDeadlineMs,1,MAX_DEADLINE_MS))return 'sliceDeadlineMs';
 if(params.deadlineAt!==undefined&&!Number.isFinite(params.deadlineAt))return 'deadlineAt';
 if(typeof params.prerequisites!=='function')return 'prerequisites';
 if(retry)return intIn(params.limit,1,DUE_LIMIT_MAX)?null:'limit';
 if(!intIn(params.sliceSize,1,EPG_UNIT_HARD_CAP))return 'sliceSize';
 if(!intIn(params.maxSlicesPerRun,1,MAX_SLICES_CEILING))return 'maxSlicesPerRun';
 return null;
}
const clockOf=params=>typeof params.clock==='function'?params.clock:()=>Date.now();
const nowOf=params=>typeof params.now==='function'?params.now:()=>new Date().toISOString();
const applierOf=params=>({film:applyEpgUnits,person:applyEpgPersonUnits,dictionary:applyDictionaryUnits,...(plain(params.appliers)?params.appliers:{})});
const applyOptionsOf=params=>({...(plain(params.applyOptions)?params.applyOptions:{})});

// The result of an isolated call that failed outside any unit: a code, never a message.
// ADR 0238 2.7 (AIR-772): ONE bounded first-cause line at the classification boundary, where the cause is still known. Every field is an allowlisted value, never a copied string:
// the error name from a fixed set, no raw error code (the `mapped` class from `classifyProducerError` is the only code value), the D1 category from a fixed set found by `includes`, the unit kind from the planner's own kinds.
// No unit id, SQL, binding or message text. The mapping to `stopped_by` is unchanged.
const DIAG_NAMES=new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError','TimeoutError']);
const DIAG_D1=['D1_ERROR','D1_RESET_DO','D1_DUMP_ERROR','D1_TYPE_ERROR','D1_COLUMN_NOTFOUND'];
const DIAG_KINDS=new Set([FILM_FACTS_OPERATION,PERSON_MUTATION_OPERATION,PERSON_STATE_OPERATION,FILM_CREDITS_OPERATION]);
// The NAMED terminal reasons a diagnostic may carry (diagnostic only, never a recovery class): the snapshot refusals and the outcome-schema probe results of the Workflow.
const DIAG_REASONS=new Set(['producer_membership_marker_unreadable','producer_membership_unreadable','producer_identity_unresolved','producer_identity_ambiguous','producer_identity_redirect_chain','producer_identity_bounded','producer_identity_unreadable','producer_outcome_schema_invalid','producer_outcome_schema_unreadable']);
// ADR 0238 2.7 (slice 7): the per-execution FIRST-CAUSE recorder. The Workflow creates one per work execution (`epoch`, the deterministic `instance` id of the accepted instance form) and hands it down as
// `params.cause`. The first failure of the execution is emitted with `first: true`; later failures (a stop, readback or replay that fails after it) are emitted with `first: false` and the ORIGINAL `firstMapped`
// and `firstPhase`, never replacing it, at most MAX_CAUSE_LINES lines in all. A unit failure is only ever a first cause (`followup: false`). Without a recorder the line is exactly the one of slice 1.
const DIAG_PHASES=new Set(['plan','slice','receipt','pass','unit','step','stop','complete','schema','entry','chain_read','snapshot','pin','receipt_page','complete_chain']);
const INSTANCE_FORM=/^pw_[0-9a-f]{8}_[0-9]{1,9}$/;
export const MAX_CAUSE_LINES=4;
export function createCauseRecorder({epoch,instance}={}){
 return {epoch:Number.isInteger(epoch)&&epoch>=0&&epoch<=1e9?epoch:null,instance:typeof instance==='string'&&INSTANCE_FORM.test(instance)?instance:null,first:null,lines:0,logged:new WeakSet()};
}
export function diagnoseFailure(error,{phase,kind,passNo,reason,recorder,followup=true}={}){
 try{
  const rec=recorder!==null&&typeof recorder==='object'&&'lines' in recorder&&'first' in recorder?recorder:null;
  // A thrown object is logged once PER EXECUTION (the recorder owns the memory), however many catches it propagates through; it is marked only when a line is really emitted.
  if(rec&&error!==null&&typeof error==='object'&&rec.logged.has(error))return;
  let first=true;
  if(rec&&rec.first!==null){
   if(followup===false||rec.lines>=MAX_CAUSE_LINES)return;
   first=false;
  }
  // The store wraps a raw failure in a classified error and keeps the raw one as `cause` (`failed(code, cause)`): the name and the D1 category come from the innermost raw error (at most three links), the
  // mapped code from the error the caller classifies. Only allowlisted values are ever copied.
  let raw=error;
  for(let depth=0;depth<3&&raw!==null&&typeof raw==='object'&&raw.cause!==null&&typeof raw.cause==='object';depth++)raw=raw.cause;
  const name=DIAG_NAMES.has(raw?.name)?raw.name:DIAG_NAMES.has(error?.name)?error.name:'other';
  const text=[raw,error].map(item=>typeof item?.message==='string'?item.message:'').join(' ');
  const d1=DIAG_D1.find(token=>text.includes(token));
  const at=DIAG_PHASES.has(phase)?phase:'pass';
  const mapped=codeOf(error);
  console.log(JSON.stringify({event:'canonical_producer_failure_cause',phase:at,name,...(d1?{d1}:{}),...(DIAG_KINDS.has(kind)?{kind}:{}),...(DIAG_REASONS.has(reason)?{reason}:{}),...(Number.isInteger(passNo)?{passNo}:{}),mapped,
   ...(rec?{...(rec.epoch!==null?{epoch:rec.epoch}:{}),...(rec.instance!==null?{instance:rec.instance}:{}),first,...(first?{}:{firstMapped:rec.first.mapped,firstPhase:rec.first.phase})}:{})}));
  if(rec){rec.lines++;if(first)rec.first={mapped,phase:at};if(error!==null&&typeof error==='object')rec.logged.add(error);}
 }catch{/* a diagnostic is never part of the pass */}
}
const errorResult=(error,extra={})=>({state:'error',code:codeOf(error),...extra});

// ---------------------------------------------------------------------------------------------------------------------------------
// The ordered plan: entries (digested units and planner refusals), the units to apply, the fingerprint.
// ---------------------------------------------------------------------------------------------------------------------------------
// Builds {event, entries, byKey, absent} for one EPG run from the source inputs. A release unit with no stored Film has nothing to release and is left out of the plan (counted `absent`). A unit whose digest cannot be built because its input is refused
// becomes a refused entry (the planner's own rule); any other failure refuses the whole build (a named result, nothing written).
const LOCAL_IDENTITY=new Set(['producer_identity_unresolved','producer_identity_ambiguous','producer_identity_redirect_chain']);
export async function buildEpgPlan(env,{runId,at,films=[],departed=[],persons=[],credits=[],personRows=[],identityRefused=[]}={}){
 const filmPlan=planEpgUnitsWithRefusals({runId,at,films,departed});
 const personPlan=planEpgPersonUnitsWithRefusals({runId,at,persons,credits:emitEpgFilmCredits()?credits:[],personRows});
 if(filmPlan.event!==personPlan.event)throw fail('film_person_run_mismatch');
 const personUnits=planPersonUnitsForIdentity({units:personPlan.units});
 const units=[...filmPlan.units.map(unit=>({kind:'film_facts',id:unit.id,release:unit.release===true,input:unit.input})),...personUnits.map(unit=>({kind:unit.kind,id:unit.id,release:false,input:unit.input}))];
 const refused=[...filmPlan.refused,...personPlan.refused.filter(item=>item.kind!=='film_credits'||emitEpgFilmCredits())];
 for(const item of Array.isArray(identityRefused)?identityRefused:[]){
  if(!plain(item)||typeof item.id!=='string'||!item.id||!LOCAL_IDENTITY.has(item.code))continue;
  refused.push({kind:'film_identity',id:item.id,code:item.code,source:{id:item.id,code:item.code}});
 }
 const entries=[],byKey=new Map();
 let absent=0;
 for(const unit of units){
  try{
   let digestInput=unit.input;
   if(unit.kind==='film_facts'&&unit.release){
    digestInput=await resolveReleaseInput(env,unit.input);
    if(!digestInput){absent++;continue;}
   }
   const digest=unit.kind==='film_facts'?await filmFactsDigest(digestInput):unit.kind===PERSON_MUTATION_OPERATION?await personMutationDigest(unit.input):await unitDigest(unit.kind,unit.input);
   entries.push({kind:unit.kind,id:unit.id,unitDigest:digest});
   byKey.set(keyOf(unit),{...unit,digest});
  }catch(error){
   const cls=classOfCode(error?.code);
   if(cls!==CLASS.PERMANENT&&cls!==CLASS.RECOVERABLE)throw error;
   refused.push({kind:unit.kind,id:unit.id,code:error.code,source:unit.input});
  }
 }
 const ordered=await buildPlanEntries({units:entries,refused});
 return {event:filmPlan.event,entries:ordered,byKey,absent,filmPlan,personPlan};
}

// ---------------------------------------------------------------------------------------------------------------------------------
// One unit: apply it through the existing layer and read the outcome that belongs to it.
// ---------------------------------------------------------------------------------------------------------------------------------
// result: the return of an `apply*Units` call over a ONE-unit plan. Returns {type:'done', outcome} | {type:'failed', error} | {type:'stop', code}. The reply is EVIDENCE and is validated before it is believed: it must be the exact shape of one unit that was
// visited (`skipped:false`, `cursor:1`, `done:true`, `counts` a plain object of non-negative integers with exactly ONE outcome counted once, `failures` an array that agrees with the count). A `skipped` answer (the marker moved) and a held code are stops; anything
// malformed, empty, contradictory or unknown is the systemic `canonical_producer_invalid` (fail closed: the cursor does not pass it and nothing is claimed). Only an EXPLICIT outcome is accepted: applied or already applied, a no-op, or a named kept outcome
// (`absent`, `kept`, `identity_mismatch`); a redirected Film is a refusal; `unknown`, `pending` or a receipt `failed` is an unresolved receipt (a stop, the receipt owns it); a thrown unit error is a failure of the unit (`failed` with one failure).
const MALFORMED=Object.freeze({type:'stop',code:'canonical_producer_invalid'});
const KEPT_COUNTS=Object.freeze(['absent','kept','identity_mismatch']);
// ADR 0214 decision 13 (AIR-701): the EPG applier reports the writer's per-field metrics as `counts.provenance`, a structured object that is NOT an outcome count. It is validated strictly (D13 vocabulary, safe non-negative integers, no unknown key, never beside `already`) and then ignored by the driver: it is not aggregated or stored here (durable D13 accounting is a separate design).
const PROVENANCE_METRICS=Object.freeze(['offered','fills','adoptions','replacements','agreed','source_absent','superseded_kept','same_rank_conflict','agreement_stale','provenance_mismatch','history','owner_actions','upgrades_waiting']);
const PROVENANCE_REFUSALS=Object.freeze(['owner_kept','stored_differs','disagreement','anchor_changed','attributed_kept','hold','language_kept']);
const count=value=>Number.isSafeInteger(value)&&value>=0;
function checkProvenance(raw){
 if(!plain(raw))return null;
 const out={refusals:{}};
 for(const [key,value] of Object.entries(raw)){
  if(key==='refusals'){
   if(!plain(value))return null;
   for(const [reason,n] of Object.entries(value)){if(!PROVENANCE_REFUSALS.includes(reason)||!count(n))return null;out.refusals[reason]=n;}
  }else if(PROVENANCE_METRICS.includes(key)&&count(value))out[key]=value;
  else return null;
 }
 return out;
}
export function interpretApply(result){
 if(!plain(result))return MALFORMED;
 if(result.skipped===true)return {type:'stop',code:'film_person_not_open'};
 if(result.skipped!==false)return MALFORMED;
 if(result.stoppedBy!==null&&result.stoppedBy!==undefined)return typeof result.stoppedBy==='string'&&result.stoppedBy?{type:'stop',code:codeOf(result.stoppedBy)}:MALFORMED;
 if(!plain(result.counts)||!Array.isArray(result.failures)||result.cursor!==1||result.done!==true)return MALFORMED;
 const {provenance:provenanceRaw,...outcomeCounts}=result.counts;
 const provenance=provenanceRaw===undefined?null:checkProvenance(provenanceRaw);
 if(provenanceRaw!==undefined&&!provenance)return MALFORMED;
 const entries=Object.entries(outcomeCounts);
 if(entries.some(([,value])=>!Number.isInteger(value)||value<0))return MALFORMED;
 const named=entries.filter(([,value])=>value>0);
 if(named.length!==1||named[0][1]!==1)return MALFORMED;
 const failures=result.failures;
 if(failures.length>1||failures.some(item=>!plain(item)||typeof item.code!=='string'||!item.code))return MALFORMED;
 const key=named[0][0];
 if(key==='failed')return failures.length===1?{type:'failed',error:{code:failures[0].code}}:{type:'stop',code:'receipt_state_conflict'};
 if(failures.length)return MALFORMED;
 const done=outcome=>({type:'done',outcome});
 if(key==='already'&&provenance)return MALFORMED;
 if(key==='applied'||key==='already')return done('applied');
 if(key==='noop')return done('noop');
 if(KEPT_COUNTS.includes(key))return done('kept');
 if(key==='redirected')return {type:'failed',error:{code:'film_person_redirect'}};
 if(key==='unknown'||key==='pending')return {type:'stop',code:'receipt_state_conflict'};
 return MALFORMED;
}
async function applyOne(env,ctx,entry){
 const unit=ctx.byKey.get(keyOf(entry));
 if(!unit)return {type:'failed',error:{code:'film_person_invalid'}};
 let result;
 // ADR 0238 2.7: the real one-unit appliers catch a writer error and report only `{id,code}` or `stoppedBy`. The PRIVATE `onError` seam hands the raw error of that catch to this call (kept in memory only, never
 // stored or returned): it travels on the verdict as `cause` so the first-cause line can read the real name, D1 category and cause chain once the disposition is known. The appliers' result shape is unchanged.
 let raw;
 const onError=error=>{raw=error;};
 try{
  if(ctx.origin==='dictionary')result=await ctx.appliers.dictionary(env,{plan:{event:ctx.event,snapshot:ctx.snapshot,at:ctx.at,units:[unit.unit]},cursor:0,limit:1,onError,...ctx.applyOptions});
  else if(entry.kind==='film_facts')result=await ctx.appliers.film(env,{plan:{event:ctx.event,units:[{id:unit.id,release:unit.release===true,input:unit.input}]},cursor:0,limit:1,onError,...ctx.applyOptions});
  else result=await ctx.appliers.person(env,{plan:{event:ctx.event,units:[{kind:unit.kind,id:unit.id,input:unit.input}]},cursor:0,limit:1,onError,...ctx.applyOptions});
 }catch(error){return {type:'failed',error};}
 const verdict=interpretApply(result);
 return raw!==undefined&&(verdict.type==='failed'||verdict.type==='stop')?{...verdict,cause:raw}:verdict;
}
// A unit's verdict for the slice: a planner-refused entry is a refusal at first observation (it is never applied); the first two codes of REPLAN_FIRST are applied once more at once, because the other writer may have moved.
async function evaluate(env,ctx,entry){
 if(entry.refusal!==undefined)return {type:'failed',error:{code:entry.refusal}};
 let verdict=await applyOne(env,ctx,entry);
 if(verdict.type==='failed'&&classifyProducerError(verdict.error).replanFirst)verdict=await applyOne(env,ctx,entry);
 return verdict;
}
async function stampFor(env,ctx,entry,code){
 const snapshot=await ctx.prerequisites({env,origin:ctx.origin,code,kind:entry.kind,id:entry.id});
 return prereqStamp(code,snapshot);
}

// Cross-run supersession (ADR 0128: results covered by a newer run's plan become `superseded` / `newer_run`) and the owner-approved left-plan cleanup (option C, PR #601 decision record): once the COMPLETE, COMMITTED, SEALED candidate input of THIS generation
// (`provenance`, see `inputProvenanceOk`) shows that a unit with an older live result is absent from the current full plan, that result is superseded `left_plan`, history kept. Without that provenance nothing is settled for an absent unit (fail closed).
// Only a run PROVEN earlier is touched: `order(earlierGeneration, laterGeneration)` is the caller's authoritative ordering of published generations (-1 earlier, 1 later); a row of a later run (a delayed older pass) is left alone, and a COVERED row whose order
// cannot be proven (no ordering, a throw, an equal or unordered answer) fails the sweep closed (no claim); an uncovered one is simply not settled. One keyset page at a time, one terminal settle per row (compare-and-set on state and attempts), at most `maxPages`
// pages, and the remaining deadline is checked before EVERY read and EVERY write. The same-run left-plan cleanup (the live rows an earlier pass of THIS run left for a unit the new plan no longer holds) runs last, once provenance holds.
async function supersedeEarlierResults(env,{run,entries,now,maxPages,order,expired,provenance,ownPage,admit,settled,retainOwn,identityWitness}){
 const covered=new Set(entries.map(keyOf));
 // ADR 0141 D5 (AIR-572): `admit(op)` false = the caller's instance budget has no room for this read or write; the sweep ends resumable (`budget`), nothing claimed.
 const out=op=>typeof admit==='function'&&admit(op)===false;
 let after=null,superseded=0,leftPlan=0,unproven=false,finished=false;
 const settle=async(row,settledBy)=>{
  const answer=await settleResult(env,{row,state:'superseded',settledBy,at:now()});
  if(answer.state==='skipped')throw fail('film_person_not_open');
  if(typeof settled==='function')settled();
 };
 for(let page=0;page<maxPages&&!finished;page++){
  if(expired())return {complete:false,superseded,leftPlan,reason:'deadline'};
  if(out('sweep_read'))return {complete:false,superseded,leftPlan,reason:'budget'};
  const rows=await earlierLiveResults(env,{runKey:run.run_key,after,limit:SUPERSEDE_PAGE});
  for(const row of rows){
   // ADR 0228 D11 / ADR 0266 D11-lite: without identityWitness keep Stage 0 (leave live). With a sealed listed-id witness: absent → left_plan; present as film_identity in this plan → newer_run; listed but now a Film unit → leave live for repair-lite.
   if(row.kind==='film_identity'){
    const witness=Array.isArray(identityWitness)?new Set(identityWitness):null;
    if(!witness)continue;
    const listed=witness.has(row.unit_id);
    const coveredIdentity=covered.has(keyOf({kind:'film_identity',id:row.unit_id}));
    if(listed&&!coveredIdentity)continue;
    if(!listed&&!provenance)continue;
    let verdict=null;
    try{verdict=typeof order==='function'?await order(row.run_source_generation,run.source_generation):null;}catch{verdict=null;}
    if(verdict===1)continue;
    if(verdict!==-1){if(coveredIdentity)unproven=true;continue;}
    if(expired())return {complete:false,superseded,leftPlan,reason:'deadline'};
    if(out('sweep_settle'))return {complete:false,superseded,leftPlan,reason:'budget'};
    await settle(row,coveredIdentity?'newer_run':'left_plan');
    if(coveredIdentity)superseded++;else leftPlan++;
    continue;
   }
   const isCovered=covered.has(keyOf({kind:row.kind,id:row.unit_id}));
   if(!isCovered&&!provenance)continue;
   // AIR-953: an uncovered earlier-run unit the caller owns outside the plan (the owed-admission stage) is not `left_plan`; the caller transfers or retires it. An unreadable or refused classification keeps it (never disposal).
   if(!isCovered&&typeof retainOwn==='function'){
    let keep=true;
    try{keep=(await retainOwn(row))===true;}catch{keep=true;}
    if(keep)continue;
   }
   let verdict=null;
   try{verdict=typeof order==='function'?await order(row.run_source_generation,run.source_generation):null;}catch{verdict=null;}
   if(verdict===1)continue;
   if(verdict!==-1){if(isCovered)unproven=true;continue;}
   if(expired())return {complete:false,superseded,leftPlan,reason:'deadline'};
   if(out('sweep_settle'))return {complete:false,superseded,leftPlan,reason:'budget'};
   await settle(row,isCovered?'newer_run':'left_plan');
   if(isCovered)superseded++;else leftPlan++;
  }
  if(rows.length<SUPERSEDE_PAGE)finished=true;
  else{const last=rows[rows.length-1];after={run_key:last.run_key,pass_no:last.pass_no,kind:last.kind,unit_id:last.unit_id};}
 }
 if(!finished)return {complete:false,superseded,leftPlan,reason:'max_pages'};
 if(unproven)return {complete:false,superseded,leftPlan,reason:'order_unproven'};
 if(provenance){
  if(expired())return {complete:false,superseded,leftPlan,reason:'deadline'};
  // One keyset page at a time over ALL the live rows of this run, receipt-owned and still-covered rows included (they are paged past, never settled, and cannot starve the rest). A page budget that runs out is NOT completion: the call ends
  // `max_pages`, no claim, and the next call resumes (the settled rows are no longer live, so it makes progress as long as the unsettleable rows fit in one call's budget).
  let afterOwn=null;
  for(let page=0;;page++){
   if(expired())return {complete:false,superseded,leftPlan,reason:'deadline'};
   if(out('sweep_read'))return {complete:false,superseded,leftPlan,reason:'budget'};
   if(page>=maxPages)return {complete:false,superseded,leftPlan,reason:'max_pages'};
   const own=await liveRunResults(env,{origin:'epg',runKey:run.run_key,after:afterOwn,limit:ownPage});
   for(const row of own){
    if(row.kind==='film_identity')continue;
    if(row.retry_owner!=='unit'||covered.has(keyOf({kind:row.kind,id:row.unit_id})))continue;
    // AIR-953: a caller that owns units outside the plan (the owed-admission stage) names them; they are not `left_plan` of their own run. Absent, nothing changes.
    if(typeof retainOwn==='function'){let keep=true;try{keep=(await retainOwn(row))===true;}catch{keep=true;}if(keep)continue;}
    if(expired())return {complete:false,superseded,leftPlan,reason:'deadline'};
    if(out('sweep_settle'))return {complete:false,superseded,leftPlan,reason:'budget'};
    await settle(row,'left_plan');
    leftPlan++;
   }
   if(own.length<ownPage)break;
   const last=own[own.length-1];
   afterOwn={pass_no:last.pass_no,kind:last.kind,unit_id:last.unit_id};
  }
 }
 return {complete:true,superseded,leftPlan};
}
// The provenance of the candidate input: the caller states, strictly, that the input this plan was built from is COMPLETE, COMMITTED and SEALED for the published generation of this run (a chunk, a partial or unsealed scan, a failed build, a pending
// generation is none of that). Anything but exactly `true` on each field and the same generation is no provenance.
export const inputProvenanceOk=(provenance,sourceGeneration)=>plain(provenance)&&provenance.complete===true&&provenance.committed===true&&provenance.sealed===true&&typeof sourceGeneration==='string'&&provenance.publishedGeneration===sourceGeneration;

// The obsolete live result of the SAME run (an earlier pass of it) for a unit that has now succeeded (applied, a verified no-op, a named kept outcome): the settle that goes in the same batch as the cursor move. A receipt-owned row is never settled here (an unresolved
// receipt belongs to its owner), a changed digest is `superseded` / `source_changed`, the same digest is `settled` after the unit's own proof. Returns the `supersede` write of `commitSlice` or null.
function obsoleteWrite(row,entry,outcome,at){
 if(!row||row.retry_owner!=='unit')return null;
 const same=row.unit_digest===entry.unitDigest;
 const state=same?'settled':'superseded';
 const settledBy=!same?'source_changed':outcome==='kept'?'kept_outcome':row.state==='refused_recoverable'?'prerequisite_resolved':'applied';
 return {supersede:{key:keyOfRow(row),patch:{state,settled_by:settledBy,settled_at:at,updated_at:at}}};
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The slice loop, shared by the EPG and the dictionary pass.
// ---------------------------------------------------------------------------------------------------------------------------------
const runFields=run=>({cursor_kind:run.cursor_kind??null,cursor_id:run.cursor_id??null,strike_kind:run.strike_kind??null,strike_id:run.strike_id??null,strike_digest:run.strike_digest??null,strike_class:run.strike_class??null,strike_count:run.strike_count??0,pass_no:run.pass_no});
const strikeColumns=folded=>({strike_kind:folded.strike_kind,strike_id:folded.strike_id,strike_digest:folded.strike_digest,strike_class:folded.strike_class,strike_count:folded.strike_count});
const writeCost=write=>(write.supersede?2:0)+(write.insert?1:0)+(write.update?2:0);
const emptyCounts=()=>({applied:0,noop:0,kept:0,failed:0});

// The a-priori size of a unit for the caller's budget ceiling: its kind and the number of credits in its input.
function unitCostInput(ctx,entry){
 const unit=ctx.byKey?.get(keyOf(entry));
 const credits=Array.isArray(unit?.input?.credits)?unit.input.credits.length:0;
 return {kind:entry.kind,credits,refusal:entry.refusal!==undefined};
}

// ADR 0238 2.6 observation: `params.onTiming(kind, ms, ok)` (optional) receives the elapsed time of ONE awaited operation scope, whether it finished or threw (`ok` false), under a fixed kind name
// (plan2, fingerprint, open, setup, held_read, unit, flush, sweep, coverage, complete). The clock is read only when an observer is present, and an observer exception never changes the pass.
async function timed(params,kind,fn){
 // The sweep phase is marked on the params for its duration so that `durable` can tell a settlement from a slice commit (see `onSettle`).
 if(kind==='sweep'){params.inSweep=true;try{return await timedInner(params,kind,fn);}finally{params.inSweep=false;}}
 return timedInner(params,kind,fn);
}
async function timedInner(params,kind,fn){
 if(typeof params.onTiming!=='function')return fn();
 const clock=clockOf(params),start=clock();
 let ok=false;
 try{const out=await fn();ok=true;return out;}
 finally{try{params.onTiming(kind,Math.max(0,clock()-start),ok);}catch{/* an observer never changes the pass */}}
}
// ADR 0238 2.6: the PHASE rule at every phase entry of the pass (second plan, fingerprint, run open, slice setup and the held-results read), wall time and lease asked INDEPENDENTLY: `phaseDeadlineAt`
// is the attempt deadline minus the phase floor (without it the unit deadline stays the bound), `leasePhaseGate()` answers false when the lease left no longer covers one phase. Never the unit gate.
function phaseLate(params){
 const timeLate=Number.isFinite(params.phaseDeadlineAt)?clockOf(params)()>params.phaseDeadlineAt:(Number.isFinite(params.deadlineAt)&&clockOf(params)()>=params.deadlineAt);
 return timeLate||(typeof params.leasePhaseGate==='function'&&params.leasePhaseGate()===false);
}

async function runSlices(env,ctx){
 const {params,entries}=ctx,clock=clockOf(params),now=nowOf(params);
 const t0=clock();
 // ADR 0238 2.6: `params.leaseGate()` (optional) answers false when the lease left no longer covers one more unit plus its flush; the slice then ends at a durable boundary (its commit renews the lease).
 const leaseShort=()=>typeof params.leaseGate==='function'&&params.leaseGate()===false;
 const expired=()=>clock()-t0>=params.sliceDeadlineMs||(Number.isFinite(params.deadlineAt)&&clock()>=params.deadlineAt)||leaseShort();
 // Optional instance budget (ADR 0141 D5, AIR-572): `params.admit(op, detail)` answers false when the caller's metered spend has no room for the next operation at its a-priori
 // ceiling (a unit by its kind and input size, a sweep read or settle, the completion). Asked BEFORE every unit, every sweep read and write and the completion; a refusal ends the
 // step `partial` with reason `budget` at a durable boundary (the slice prefix is committed first, nothing is claimed), and the next step resumes from the cursor.
 const admitted=(op,detail)=>typeof params.admit!=='function'||params.admit(op,detail)!==false;
 // `params.onDurable()` (optional) is told after every commit that succeeded: a slice, a sweep settle, the completion. `params.onSettle()` (optional) is told after a sweep settlement only (the supersession commit of an earlier run's results), the one non-slice commit that is consumption.
 // During the sweep the acknowledged commits are settlements of an earlier run's results: the one non-slice commit that is consumption, reported apart through `onSettle`.
 const durable=()=>{if(typeof params.onDurable==='function')params.onDurable();if(params.inSweep===true&&typeof params.onSettle==='function'){try{params.onSettle();}catch{/* observation only */}}};
 let run=ctx.run,index=ctx.startIndex,slices=0,deadlineHit=false,budgetHit=false,commitFailed=false;
 let folded=runFields(run);
 const total=emptyCounts();
 
 let pending={writes:[],cost:SLICE_BASE_STATEMENTS,counts:emptyCounts(),last:null};
 const reset=()=>{pending={writes:[],cost:SLICE_BASE_STATEMENTS,counts:emptyCounts(),last:null};};
 const base=()=>({state:'',origin:ctx.origin,runKey:run.run_key,passNo:run.pass_no,slices,counts:{...total},cursor:folded.cursor_id===null?null:{kind:folded.cursor_kind,id:folded.cursor_id}});
 // Commits the durable prefix of the slice in ONE batch. A `skipped` answer means the marker left `open` between two writes: a stop, the batch was not written.
 const flush=async()=>{
  if(!pending.last)return;
  let answer;
  try{answer=await timed(params,'flush',()=>commitSlice(env,{run,next:{cursor_kind:pending.last.kind,cursor_id:pending.last.id,...strikeColumns(folded)},writes:pending.writes,counts:pending.counts,at:now()}));}
  catch(error){
   commitFailed=true;
   // AIR-772 decision 9: a slice batch whose reply was lost or whose readback failed MAY have committed (the existing failure path, no new read or retry): the observer is told the slice is UNCERTAIN, so progress is reported unknown, never as an observed absence.
   if(typeof params.onSlice==='function'){try{params.onSlice({before:run,after:null,uncertain:true});}catch{/* observation only */}}
   throw error;
  }
  if(answer.state==='skipped'){commitFailed=true;throw fail('film_person_not_open');}
  const committedFrom=run;
  run=answer.run;
  for(const key of Object.keys(total))total[key]+=pending.counts[key];
  reset();
  // AIR-772 stage 2 decision 9: the ACKNOWLEDGED run row before and after this slice commit (both already in hand; no read) for the telemetry. An observer failure is never part of the commit.
  if(typeof params.onSlice==='function'){try{params.onSlice({before:committedFrom,after:answer.run});}catch{/* observation only */}}
  durable();
 };
 let failureKind=null;
 const stop=async code=>{
  let recorded=false;
  // A stop never retries a slice commit that just failed: nothing from that slice was acknowledged, the cursor stays and the units are revisited. (The callers that stop on a unit commit its durable prefix first.)
  try{const answer=await commitStop(env,{run,stoppedBy:code,at:now()});recorded=answer.state==='committed';}catch(error){diagnoseFailure(error,{phase:'stop',passNo:run?.pass_no,recorder:params.cause});recorded=false;}
  return {...base(),state:'stopped',code,recorded};
 };
 try{
  // ADR 0238 2.1: the setup of the slices is a phase boundary too: asked before the resume and again after it, before the held-results read.
  if(phaseLate(params))return {...base(),state:'partial',reason:'deadline'};
  // A run an earlier step stopped is taken over: it is `passing` again before any slice or strike is written (the cursor and the strike columns are not touched by that move).
  if(run.pass_state==='stopped'){
   const answer=await timed(params,'setup',()=>commitResume(env,{run,at:now()}));
   if(answer.state==='skipped')throw fail('film_person_not_open');
   run=answer.run;
   if(phaseLate(params))return {...base(),state:'partial',reason:'deadline'};
  }
  // The live results this run already holds (an earlier pass of it): a unit that now succeeds settles its obsolete row in the slice batch. At most SAME_RUN_LIVE_LIMIT are read once; more than that and every success is looked up exactly.
  const cap=sameRunBound(params.sameRunLiveLimit);
  const held=await timed(params,'held_read',()=>liveRunResults(env,{origin:ctx.origin,runKey:run.run_key,limit:cap+1}));
  const overflow=held.length>cap;
  const heldRows=new Map(held.slice(0,cap).map(row=>[keyOf({kind:row.kind,id:row.unit_id}),row]));
  const obsolete=async(unit,entry,outcome)=>{
   if(!overflow&&heldRows.size===0)return null;
   const row=overflow?await liveResult(env,{origin:ctx.origin,runKey:run.run_key,kind:unit.kind,unitId:unit.id}):heldRows.get(keyOf(unit))||null;
   return obsoleteWrite(row,entry,outcome,now());
  };
  const attach=async write=>{
   const cost=writeCost(write);
   if(pending.cost+cost>SLICE_STATEMENT_CAP)await flush();
   pending.writes.push(write);pending.cost+=cost;
  };
  while(index<entries.length&&slices<params.maxSlicesPerRun&&!deadlineHit){
   let inSlice=0;
   while(index<entries.length&&inSlice<params.sliceSize){
    const entry=entries[index];
    failureKind=entry.kind;
    // ADR 0238 2.1: time is asked BEFORE the budget, so an expired attempt never reaches a budget answer.
    if(expired()){deadlineHit=true;break;}
    if(!admitted('unit',unitCostInput(ctx,entry))){budgetHit=true;break;}
    const unit={kind:entry.kind,id:entry.id};
    // The COMPLETE admitted unit is one timed scope: the evaluation and everything the unit then does (stamp, live-result lookup, strike, obsolete settle), also when it throws.
    const unitScope=typeof params.onTiming==='function'?{start:clock()}:null;
    try{
    const verdict=await evaluate(env,ctx,entry);
    // ADR 0238 2.7: the terminal typed stop verdict (a held code the writer threw, a skipped writer, an unresolved or malformed answer) is logged BEFORE the flush and the stop, from the raw error the applier kept when there was one.
    if(verdict.type==='stop'){diagnoseFailure(verdict.cause??{code:verdict.code},{phase:'unit',kind:entry.kind,passNo:run?.pass_no,recorder:params.cause});await flush();return await stop(verdict.code);}
    if(verdict.type==='done'){
     folded={...folded,...strikeStep(folded,{type:'unit_done',unit}).run};
     const settle=await obsolete(unit,entry,verdict.outcome);
     if(settle)await attach(settle);
     pending.counts[verdict.outcome==='applied'?'applied':verdict.outcome==='noop'?'noop':'kept']++;
     pending.last=unit;index++;inSlice++;continue;
    }
    const step=strikeStep(folded,{type:'unit_failed',unit:{...unit,digest:entry.unitDigest},error:verdict.error});
    // ADR 0238 2.7: the unit failure that ends the pass (a stop) or the step (a strike) is the first cause where it is still known: the raw error of a throw, or the classified code. Never for a unit that is only recorded.
    if(step.action==='stop'||step.action==='strike')diagnoseFailure(verdict.cause??verdict.error,{phase:'unit',kind:entry.kind,passNo:run?.pass_no,recorder:params.cause,followup:step.action==='stop'});
    if(step.action==='stop'){await flush();return await stop(step.run.stopped_by);}
    if(step.action==='unit_done'){folded={...folded,...step.run};const settle=await obsolete(unit,entry,'kept');if(settle)await attach(settle);pending.counts.kept++;pending.last=unit;index++;inSlice++;continue;}
    if(step.action==='strike'){
     // The count rises in its own commit (the cursor does not move with it); the step ends and the next one re-attempts the unit.
     await flush();
     const answer=await commitStrike(env,{run,next:step.run,at:now()});
     if(answer.state==='skipped')throw fail('film_person_not_open');
     run=answer.run;folded={...folded,...runFields(run)};
     return {...base(),state:'struck',code:step.run.strike_class,unit,strikes:step.run.strike_count};
    }
    // A durable result: a named refusal at first observation or the third proven failure.
    const result=step.result;
    const stamp=result.state==='refused_recoverable'?await stampFor(env,ctx,entry,result.code):null;
    const live=await liveResult(env,{origin:ctx.origin,runKey:run.run_key,kind:unit.kind,unitId:unit.id});
    const write=failureWrite(live,{origin:ctx.origin,runKey:run.run_key,passNo:run.pass_no,fingerprint:run.fingerprint,unit:{...unit,digest:entry.unitDigest},state:result.state,code:result.code,attempts:result.attempts,prereqStamp:stamp,at:now()});
    const cost=writeCost(write);
    if(pending.cost+cost>SLICE_STATEMENT_CAP)await flush();
    pending.writes.push(write);pending.cost+=cost;pending.counts.failed++;
    folded={...folded,...step.run};pending.last=unit;index++;inSlice++;
    }catch(error){if(unitScope)unitScope.ok=false;throw error;}
    finally{if(unitScope){try{params.onTiming('unit',Math.max(0,clock()-unitScope.start),unitScope.ok!==false);}catch{/* an observer never changes the pass */}}}
   }
   await flush();
   slices++;
   if(budgetHit)break;
  }
  await flush();
  if(index<entries.length)return {...base(),state:'partial',reason:budgetHit?'budget':deadlineHit?'deadline':'max_slices'};
  if(budgetHit)return {...base(),state:'partial',reason:'budget'};
  if(ctx.origin==='epg'){
   // Every unit of THIS plan now has a durable outcome. The live results that an EARLIER run left for a unit this plan covers are superseded `newer_run` (the history stays; this run owns the unit now), BEFORE the claim counts what is still open. An earlier live
   // result of a unit this plan does not cover stays live: it keeps blocking `current` and is never discarded silently (bounded: a sweep that cannot finish does not claim).
   // The remaining deadline holds through the whole sweep and before the claim: no write and no claim after it; the next step resumes (the cursor is already past the last unit).
   if(expired())return {...base(),state:'partial',reason:'deadline'};
   const sweep=await timed(params,'sweep',()=>supersedeEarlierResults(env,{run,entries,now,order:params.generationOrder,expired,admit:op=>admitted(op),settled:durable,provenance:inputProvenanceOk(params.inputProvenance,ctx.sourceGeneration),ownPage:sameRunPageBound(params.sameRunPage),retainOwn:params.retainOwn,maxPages:supersedeBound(params.supersedeMaxPages),identityWitness:params.identityWitness}));
   if(!sweep.complete)return {...base(),state:'partial',reason:'supersession_pending',detail:sweep.reason,supersededEarlier:sweep.superseded,leftPlan:sweep.leftPlan};
   if(expired())return {...base(),state:'partial',reason:'deadline',supersededEarlier:sweep.superseded};
   if(!admitted('complete'))return {...base(),state:'partial',reason:'budget',supersededEarlier:sweep.superseded};
   let open=await timed(params,'coverage',()=>liveCoverageObligations(env));
   if(typeof params.beforePassComplete==='function'){
    let gate;
    try{gate=await params.beforePassComplete({run,openAtCompletion:open});}
    catch(error){diagnoseFailure(error,{phase:'receipt',passNo:run?.pass_no,recorder:params.cause});return await stop(codeOf(error)||'receipt_state_conflict');}
    // AIR-953: a gate that committed run slices of its own (the owed-admission stage) hands back the acknowledged run row. It is adopted BEFORE any stop or yield, so a stop commits on the live revision, never a stale one.
    if(gate&&plain(gate.run))run=gate.run;
    if(gate&&gate.stop===true)return await stop(gate.code||'receipt_state_conflict');
    // The caller's receipt reconcile ran out of budget before it finished: no claim, the next step resumes at the cursor (past the last unit).
    if(gate&&gate.yield===true)return {...base(),state:'partial',reason:gate.deadline===true?'deadline':'budget',supersededEarlier:sweep.superseded};
    // The completion claim names the live open count after what the gate committed.
    if(gate&&plain(gate.run))open=await timed(params,'coverage',()=>liveCoverageObligations(env));
   }
   // The completion claim is a NEW operation: the absolute deadline (with its operation allowance and flush reserve) is asked once more, after the last receipt page and the gate above.
   if(expired())return {...base(),state:'partial',reason:'deadline',supersededEarlier:sweep.superseded,beforeClaim:true};
   if(!admitted('complete'))return {...base(),state:'partial',reason:'budget',supersededEarlier:sweep.superseded};
   // ADR 0238 2.7: with a chain gate the pass completion is the SAME batch as the chain completion; a throw here is the completion cause, classified where its phase is known.
   const answer=await timed(params,'complete',()=>commitPassComplete(env,{run,openAtCompletion:open,at:now()})).catch(error=>{diagnoseFailure(error,{phase:'complete',passNo:run?.pass_no,recorder:params.cause});throw error;});
   if(answer.state==='skipped')throw fail('film_person_not_open');
   run=answer.run;
   // AIR-772 stage 2 decision 9: the acknowledged completion row (`completed_at` is the `at` of the same batch that completed the chain); observation only.
   if(typeof params.onComplete==='function'){try{params.onComplete({run});}catch{/* observation only */}}
   durable();
   return {...base(),state:'complete',openAtCompletion:open,appliedGeneration:run.applied_generation,supersededEarlier:sweep.superseded,leftPlan:sweep.leftPlan};
  }
  return {...base(),state:'complete'};
 }catch(error){
  // A failure of a unit step (a prerequisite read, a malformed answer) keeps the durable prefix of the slice; a failed slice commit is never retried here (nothing from it was acknowledged).
  diagnoseFailure(error,{phase:commitFailed?'slice':'pass',kind:failureKind,passNo:run?.pass_no,recorder:params.cause});
  if(!commitFailed)await flush().catch(secondary=>{diagnoseFailure(secondary,{phase:'slice',kind:failureKind,passNo:run?.pass_no,recorder:params.cause});});
  return await stop(codeOf(error));
 }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The EPG pass.
// ---------------------------------------------------------------------------------------------------------------------------------
// params: {runId, sourceGeneration, at (the plan clock), films, departed, persons, credits, personRows, sliceSize, maxSlicesPerRun, sliceDeadlineMs, prerequisites({env,origin,code,kind,id}) -> the snapshot of `prereqStamp`, now?, clock?, applyOptions?, appliers?}.
// Returns {state:'skipped'} (marker below `open`, one read) | {state:'invalid_parameters', field} | {state:'already_complete'} | {state:'complete'|'partial'|'stopped'|'struck', ...} | {state:'error', code}. Never throws.
export async function runEpgProducerPass(env,params={}){
 try{
  const problem=parameterProblem(params);
  if(problem)return {state:'invalid_parameters',field:problem};
  if(typeof params.runId!=='string'||!params.runId||typeof params.sourceGeneration!=='string'||!params.sourceGeneration||typeof params.at!=='string'||!params.at)return {state:'invalid_parameters',field:'run'};
  if(!(await producerRouteOpen(env)))return {state:'skipped',reason:'film_person_route_not_open'};
  // ADR 0238 2.1: the SAME absolute gate at every actual phase entry of the pass, after the awaits before it: the second plan, the fingerprint, the run open and the setup of the slices.
  // The PASS phases (second plan, fingerprint, run open, slice setup) are gated by the PHASE bound (`params.leasePhaseGate`), never by the unit bound of `runSlices` (`params.leaseGate`).
  const late=()=>phaseLate(params);
  if(late())return {state:'partial',reason:'deadline'};
  const plan=await timed(params,'plan2',()=>buildEpgPlan(env,params));
  if(late())return {state:'partial',reason:'deadline'};
  const event=epgEvent(params.runId);
  const fingerprint=await timed(params,'fingerprint',()=>planFingerprint({origin:'epg',event,units:plan.entries}));
  if(late())return {state:'partial',reason:'deadline'};
  const opened=await timed(params,'open',()=>openEpgRun(env,{runKey:event,sourceGeneration:params.sourceGeneration,fingerprint,units:plan.entries,at:nowOf(params)()}));
  if(opened.state==='skipped')return {state:'skipped',reason:'film_person_route_not_open'};
  // AIR-772 stage 3: the ACKNOWLEDGED open, resume or replay row (run key, generation, pass, starting counters) is handed to the caller at the point it is obtained, BEFORE any late return below, so a handoff decision is made on the
  // actual plan of this attempt and never on a pass summary that a deadline or a refusal did not return. Observation only: a failing observer changes nothing.
  if(typeof params.onOpen==='function'){try{params.onOpen({run:opened.run,startIndex:opened.startIndex});}catch{/* observation only */}}
  if(opened.run.pass_state==='passed'&&opened.run.applied_generation!==null)return {state:'already_complete',passNo:opened.run.pass_no,appliedGeneration:opened.run.applied_generation};
  if(late())return {state:'partial',reason:'deadline'};
  return await runSlices(env,{params,origin:'epg',sourceGeneration:params.sourceGeneration,event,at:params.at,entries:plan.entries,byKey:plan.byKey,run:opened.run,startIndex:opened.startIndex,absent:plan.absent,
   prerequisites:params.prerequisites,appliers:applierOf(params),applyOptions:applyOptionsOf(params)});
 }catch(error){diagnoseFailure(error,{phase:'plan',recorder:params.cause});return errorResult(error);}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The dictionary pass: the resolver and the owner-review check run BEFORE the planner and the version mint.
// ---------------------------------------------------------------------------------------------------------------------------------
// params: {version, entries (as `planDictionaryUnits`, `filmId` NOT required), at, resolveFilm(entry) -> {filmId} | {refusal, source?}, readOwnerReview(filmId) -> the input of `ownerReviewGuard`, prerequisites, sliceSize, maxSlicesPerRun, sliceDeadlineMs, ...}.
// `resolveFilm` maps a dictionary entry to ONE canonical Film (a trusted, non-conflicting identity) or refuses: `dictionary_source_ambiguous` (permanent: the ambiguity is inside the snapshot) or `dictionary_identity_ambiguous` (recoverable: it comes from mutable
// identity or claim rows). An owner entry present but not materialised (or unreadable) is the recoverable `owner_review_inconsistent`; a check that cannot be performed STOPS the pass before anything is minted; no owner entry is never a refusal.
export async function runDictionaryProducerPass(env,params={}){
 try{
  const problem=parameterProblem(params);
  if(problem)return {state:'invalid_parameters',field:problem};
  if(typeof params.version!=='string'||!Array.isArray(params.entries)||typeof params.at!=='string'||!params.at||typeof params.resolveFilm!=='function'||typeof params.readOwnerReview!=='function')return {state:'invalid_parameters',field:'dictionary'};
  if(!(await producerRouteOpen(env)))return {state:'skipped',reason:'film_person_route_not_open'};
  const resolved=[],refused=[];
  for(const entry of params.entries){
   const label=plain(entry)&&typeof entry.id==='string'?entry.id:null;
   if(label===null)throw fail('film_person_invalid');
   const found=await params.resolveFilm(entry);
   if(plain(found)&&typeof found.refusal==='string'){
    if(![CLASS.PERMANENT,CLASS.RECOVERABLE].includes(classOfCode(found.refusal)))throw fail('film_person_invalid');
    refused.push({kind:'film_facts',id:typeof found.filmId==='string'&&found.filmId?found.filmId:label,code:found.refusal,source:found.source===undefined?entry:found.source});
    continue;
   }
   if(!plain(found)||typeof found.filmId!=='string'||!found.filmId.startsWith('film:'))throw fail('film_person_invalid');
   let owner;
   try{owner=await params.readOwnerReview(found.filmId);}catch{owner={read:'failed'};}
   const guard=ownerReviewGuard(owner);
   if(guard.decision==='stop')return {state:'stopped',code:guard.code,recorded:false,minted:false};
   if(guard.decision==='refuse'){refused.push({kind:'film_facts',id:found.filmId,code:guard.code,source:entry});continue;}
   resolved.push({...entry,filmId:found.filmId});
  }
  const plan=await planDictionaryUnits({version:params.version,entries:resolved,at:params.at});
  const byKey=new Map(),units=[];
  for(const unit of plan.units){
   const digest=await dictionaryUnitDigest(unit);
   units.push({kind:'film_facts',id:unit.id,unitDigest:digest});
   byKey.set(keyOf({kind:'film_facts',id:unit.id}),{kind:'film_facts',id:unit.id,unit,digest});
  }
  const entries=await buildPlanEntries({units,refused});
  const fingerprint=await planFingerprint({origin:'dictionary',event:plan.event,units:entries});
  const snapshotDigest=refused.length?await digestOf({snapshot:plan.snapshot.digest,refused:entries.filter(entry=>entry.refusal!==undefined).map(entry=>({id:entry.id,code:entry.refusal,digest:entry.unitDigest}))}):plan.snapshot.digest;
  const minted=await mintDictionaryRun(env,{snapshotDigest,fingerprint,unitCount:entries.length,at:nowOf(params)()});
  if(minted.state==='skipped')return {state:'skipped',reason:'film_person_route_not_open'};
  // A reused version carries the fingerprint it was minted with; a different one means the plan of this snapshot moved (a plan version change): it needs a new version, never a guessed resume.
  if(minted.run.fingerprint!==fingerprint)return {state:'stopped',code:'producer_cas_lost',recorded:false,minted:false};
  return await runSlices(env,{params,origin:'dictionary',event:plan.event,at:params.at,snapshot:plan.snapshot,entries,byKey,run:minted.run,startIndex:resumeIndex(entries,minted.run.cursor_kind===null?null:{kind:minted.run.cursor_kind,id:minted.run.cursor_id}),
   prerequisites:params.prerequisites,appliers:applierOf(params),applyOptions:applyOptionsOf(params)});
 }catch(error){return errorResult(error);}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The retry pass (decision 8): bounded, one owner per result, no scheduler.
// ---------------------------------------------------------------------------------------------------------------------------------
// params: the inputs of the CURRENT plan (as `runEpgProducerPass`: runId, at, films, departed, persons, credits, personRows), limit (rows, 1..DUE_LIMIT_MAX), sliceDeadlineMs, prerequisites, now?, clock?, applyOptions?, appliers?, reconcile? (default true).
// Optional owed seams (live `retryEpgProducerResultsFenced` passes both): `beforeDue({run})` runs first (the owed stage), `retainOwn(row)` keeps an owed unit out of ordinary due disposition so retry never supersedes it `left_plan` / `source_changed`.
// Takes the due live results of origin `epg` owned by the unit, decides each with `retryDecision` against the current plan, applies through the same appliers and settles only after write proof. The receipt-owned results are left to the own-origin reconcile,
// which this call runs once at the end within the same limit. Returns {state:'skipped'} | {state:'invalid_parameters'} | {state:'done'|'stopped', counts, reconcile} | {state:'error', code}. Never throws.
export async function retryEpgProducerResults(env,params={}){
 try{
  const problem=parameterProblem(params,{retry:true});
  if(problem)return {state:'invalid_parameters',field:problem};
  if(typeof params.runId!=='string'||!params.runId||typeof params.at!=='string'||!params.at)return {state:'invalid_parameters',field:'run'};
  if(!(await producerRouteOpen(env)))return {state:'skipped',reason:'film_person_route_not_open'};
  const clock=clockOf(params),now=nowOf(params),t0=clock();
  const counts={taken:0,settled:0,superseded:0,abandoned:0,deferred:0,updated:0,unchanged:0,other_origin:0,not_proven:0};
  if(typeof params.beforeDue==='function'&&typeof params.sourceGeneration==='string'&&params.sourceGeneration){
   const current=await epgRunForGeneration(env,{sourceGeneration:params.sourceGeneration});
   if(current){
    const answer=await params.beforeDue({run:current});
    if(answer?.stop===true)return {state:'stopped',code:answer.code||'unclassified',counts,reconcile:{state:'not_run'}};
    if(answer?.yield===true)return {state:'done',counts,reconcile:{state:'not_run'}};
   }
  }
  const rows=await dueResults(env,{now:now(),limit:params.limit,origin:'epg'});
  let plan=null,stopCode=null;
  const ctx={origin:'epg',prerequisites:params.prerequisites,appliers:applierOf(params),applyOptions:applyOptionsOf(params),at:params.at};
  for(const row of rows){
   if(clock()-t0>=params.sliceDeadlineMs)break;
   if(row.origin!=='epg'){counts.other_origin++;continue;}
   if(typeof params.retainOwn==='function'){
    let keep=false;
    try{keep=(await params.retainOwn(row))===true;}catch{keep=true;}
    if(keep){counts.unchanged++;continue;}
   }
   if(plan===null)plan=await buildEpgPlan(env,params);
   counts.taken++;
   const entry=plan.entries.find(item=>item.kind===row.kind&&item.id===row.unit_id)||null;
   const nowMs=Date.parse(now());
   const stamp=row.state==='refused_recoverable'&&entry!==null&&entry.unitDigest===row.unit_digest?await stampFor(env,ctx,{kind:row.kind,id:row.unit_id},row.code):undefined;
   const decision=retryDecision(row,{nowMs,currentUnitDigest:entry===null?null:entry.unitDigest,...(stamp?{currentStamp:stamp}:{}),trigger:'due'});
   if(decision.action==='none'){counts.unchanged++;continue;}
   if(decision.action==='supersede'||decision.action==='abandon'){
    await settleResult(env,{row,state:decision.patch.state,settledBy:decision.patch.settled_by,at:now()});
    counts[decision.action==='supersede'?'superseded':'abandoned']++;continue;
   }
   if(decision.action==='defer'){await updateResult(env,{row,patch:decision.patch,at:now()});counts.deferred++;continue;}
   // retry_apply | plan_and_apply: the unit of the CURRENT plan, under the result's own event, through the existing writers.
   if(entry.refusal!==undefined){counts.unchanged++;continue;}
   const verdict=await applyOne(env,{...ctx,event:row.run_key,byKey:plan.byKey},entry);
   if(verdict.type==='stop'){stopCode=verdict.code;break;}
   let outcome;
   if(verdict.type==='done')outcome=verdict.outcome==='applied'?{kind:'proof',proof:'applied_receipt'}:verdict.outcome==='noop'?{kind:'proof',proof:'verified_noop'}:{kind:'not_proven'};
   else if(classifyProducerError(verdict.error).action==='refuse_recoverable')outcome={kind:'refused',error:verdict.error,stamp:await stampFor(env,ctx,{kind:row.kind,id:row.unit_id},codeOf(verdict.error))};
   else outcome={kind:'failed',error:verdict.error};
   const next=afterRetry(row,outcome,{nowMs:Date.parse(now())});
   if(next.action==='stop'){stopCode=next.code;break;}
   if(next.action==='settle'){await settleResult(env,{row,state:next.patch.state,settledBy:next.patch.settled_by,at:now()});counts.settled++;}
   else if(next.action==='update'){await updateResult(env,{row,patch:next.patch,at:now()});counts.updated++;}
   else counts.not_proven++;
  }
  let reconcile={state:'not_run'};
  if(stopCode===null&&params.reconcile!==false){
   try{
    plan=plan||await buildEpgPlan(env,params);
    const summary=await reconcileEpgRun(env,{plan:plan.personPlan,filmPlan:plan.filmPlan,limit:Math.max(1,params.limit-counts.taken),...applyOptionsOf(params)});
    reconcile={state:'done',...(plain(summary)&&plain(summary.counts)?{counts:summary.counts}:{})};
   }catch(error){reconcile={state:'failed',code:codeOf(error)};}
  }
  return {state:stopCode?'stopped':'done',...(stopCode?{code:stopCode}:{}),counts,reconcile};
 }catch(error){return errorResult(error);}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The consumer boundary (decision 11).
// ---------------------------------------------------------------------------------------------------------------------------------
// The one read of freshness: the latest epg run, the live membership results and the published generation, through `canonicalFreshness`. A store that is absent or unreadable is `unknown`; this function never throws.
export async function readCanonicalFreshness(env,{publishedGeneration}={}){
 try{
  const run=typeof publishedGeneration==='string'&&publishedGeneration?await epgRunForGeneration(env,{sourceGeneration:publishedGeneration}):undefined;
  const live=await liveCoverageObligations(env);
  return {freshness:canonicalFreshness({publishedGeneration,run,liveCoverageObligations:live}),liveCoverageObligations:live,publishedGeneration:publishedGeneration??null,appliedGeneration:run?.applied_generation??null,passState:run?.pass_state??null};
 }catch(error){return {freshness:'unknown',publishedGeneration:publishedGeneration??null,appliedGeneration:null,passState:null,code:codeOf(error)};}
}
// A reader that depends on canonical EPG membership FAILS CLOSED on anything but `current`; a display reader serves the data with the explicit state beside it.
export function readerDecision(state,mode){
 if(!plain(state)||typeof state.freshness!=='string')return {ok:false,code:'canonical_not_current',freshness:'unknown'};
 if(mode==='display')return {ok:true,freshness:state.freshness,publishedGeneration:state.publishedGeneration,appliedGeneration:state.appliedGeneration};
 if(mode!=='membership')throw fail('film_person_invalid');
 return state.freshness==='current'?{ok:true,freshness:'current'}:{ok:false,code:'canonical_not_current',freshness:state.freshness};
}
