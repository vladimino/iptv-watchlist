// AIR-886 (ADR 0245 node P6): the DORMANT runner and submit contract on canonical film.id (decisions 7, 8, 10, 14, 15, 16).
//
// It composes what exists and owns no new authority: the relational repository of P2 (every Film write is ONE guarded batch with the lease, epoch, gate, run-open, owner, redirect and pointer compare-and-set), the computed
// selection planner of P5 (injected: it selects and inspects, it never writes), the canonical material-input adapter of P3, the pure validation contracts of the legacy submit (injected, so P0 parity is the legacy
// functions themselves), the run record family `prediction_run` written ONLY through the existing run writer of the old authority (`saveMutable`: domain marker generation, P18 journal, lease guard, composed outbox
// rows), the auxiliary builders (held stage, persisted manifest, Event outbox) and the lease, migration-control and marker guards. It adds no queue, no second fence, no second control system and no lane. Nothing in
// the Worker or the scripts imports it (asserted); the legacy runner keeps serving.
//
// What it does: `start` (authoritative predecessor recovery, computed selection, canonical input pin, compatibility verdict, consistency fence, pinned manifest), `hold` (digest-fenced transferable stage), `submit` (per-film
// isolation, commit-time re-pin and compare-and-set, exact receipts, replay, durable failure before retry), `complete` (single terminal Event). A late call after the lease, the epoch, the gate or the run itself was lost
// answers a typed refusal and reports exactly what it wrote.
// Not here: the lease acquisition (the existing lease writer issues the lease the caller passes in), the model, the profile authority, the film_id cutover marker (P11 owns it; this module requires it at the seam and
// refuses while it is not open), the legacy runner's retirement (P12), the owner re-key and import (P8) and the provider deliveries (X1 to X4).
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {assertBatchInput,compareBasisProof,inOrder,persistedBasisOf} from './prediction-model-input.js';
import {expectedFromOutcome,fingerprintIdentityOf,versionIdOf} from './film-prediction-repository.js';
import {saveMutable} from './prediction-d1.js';
import {dropStageRows,mergeStage,outboxAdmission,outboxKey,readManifest,readOutboxRow,readStage,requireAuxD1,runNotSupersededGuard,writeManifest} from './prediction-aux-d1.js';

export const RUNNER_CONTRACT=2;
export const RUN_PROTOCOL='batch_v2';          // the existing run protocol the aux builders' run guard names; the key scheme below is what distinguishes the film.id runner
export const KEY_SCHEME='film_id';
export const RETRY_BUDGET=10;                   // ADR 0152, unchanged (the planner holds the same value; asserted equal by the test)
export const RETRY_BASE_MS=3600000;             // retry growth of the legacy `mergeRetryRecord`: failedAt + min(6 h, 1 h * 2^(attempts-1))
export const RETRY_CAP_MS=6*3600000;
export const RETRYABLE_KINDS=Object.freeze(['parse_error','validation_error','validation_failure']);
const AUX_RETRIES=8;                              // repeats of one write refused because the auxiliary generation moved
export const FORMAT_STORM_LIMIT=5;             // consecutive format failures that stop a run (legacy `batchSubmitItem`)
export const SUBMIT_MAX_ITEMS=10;               // BATCH_RUNNER.submitMaxItems of the legacy runner (asserted equal by the test)
export const SUBMIT_MAX_BYTES=56*1024;          // BATCH_RUNNER.submitMaxBodyBytes
export const RUN_ID=/^[A-Za-z0-9_-]{1,100}$/;
export const REFUSALS=Object.freeze(['invalid_input','lease_lost','gate_lost','authority_closed','authority_moved','run_not_found','run_finished','run_recovered','run_changed','run_exists_without_manifest','retry_heal_pending',
 'predecessor_foreign','selection_unknown','selection_moved','not_in_manifest','input_digest_mismatch','idempotency_collision','stale_input','input_unavailable','stale_owner','pointer_moved','not_eligible','validation_failure',
 'stage_full','stage_changed','unauthorized_stage','payload_too_large','manifest_conflict','unavailable']);

const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const encoder=new TextEncoder();
const text=value=>typeof value==='string'&&value.length>0;
const integer=(value,min=0)=>Number.isInteger(value)&&value>=min;
const iso=ms=>new Date(ms).toISOString();
const digestOf=value=>sha256Hex(canonicalJson(value));
const bytesOf=value=>encoder.encode(value).length;
const refuse=(refusal,detail,extra)=>({ok:false,refusal,detail:detail??null,wrote:false,...(extra||{})});
const TERMINAL=new Set(['complete','partial','stopped']);
// A run of another key scheme (a legacy run record) that did not end and was not recovered. The film_id runner never closes it, so while it is `latest` every start is refused `predecessor_foreign`;
// the cutover operator reads the same predicate before it lets the fence or the flip through.
export const isOpenForeignRun=run=>run.keyScheme!==KEY_SCHEME&&!TERMINAL.has(run.status)&&!run.recoveredByRunId;
const journalKeyOf=event=>'events/items/'+String(9999999999999-Date.parse(event.at)).padStart(13,'0')+'-'+event.id+'.json';   // the shape `removalEventKey` gives an Event of the legacy runner
const runKey=runId=>'enrichment/runs/'+runId+'.json';
const LATEST_KEY='enrichment/latest-run.json';
const COMMIT_GUARD=Symbol.for('iptv.prediction.commitGuard'),COMMIT_EXTRA=Symbol.for('iptv.prediction.commitExtra');
const CONTRACT_FUNCTIONS=['fingerprintIssues','predictionIssues','assessmentIssues','pickPrediction','deriveFingerprintSource','callerFailureIssues','callerFailureClaim','assessPredictionConfidence'];
// The run-open predicate of the auxiliary family: a stage write of a run that is no longer running (completed or recovered) is refused in the same batch.
const runOpenAux=runId=>['UPDATE prediction_aux_cas SET ok=(SELECT count(*) FROM prediction_run WHERE run_id=? AND json_extract(document_json,\'$.status\')=\'running\' AND json_extract(document_json,\'$.recoveredByRunId\') IS NULL) WHERE id=1',[runId]];

export class RunnerError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='RunnerError';this.code=code;}}
class Refusal extends Error{constructor(refusal,detail,extra){super(refusal);this.refusal=refusal;this.detail=detail??null;this.extra=extra||{};}}

// The backoff of one failed attempt (legacy `mergeRetryRecord`): never earlier than the stored `retryAt`.
export const retryAtOf=({failedAtMs,attempts,previousRetryAtMs=0})=>Math.max(previousRetryAtMs||0,failedAtMs+Math.min(RETRY_CAP_MS,RETRY_BASE_MS*2**(attempts-1)));

// The legacy storm rule (`countsTowardFormatStorm`): a caller claim with a closed reason is neutral; every other failure counts, an issued prediction resets, any other Film is neutral.
// `order` is the request order of the Films; `at` is the position of the Film that reached the limit (-1: none).
function formatStreak(start,order,failures,issued){
 let streak=start||0;
 for(let at=0;at<order.length;at++){
  const id=order[at],failure=failures[id];
  if(issued[id])streak=0;
  else if(failure&&!(failure.validation?.stage==='caller_reported'&&failure.validation.claimed?.reason)&&++streak>=FORMAT_STORM_LIMIT)return {streak,at};
 }
 return {streak,at:-1};
}

// ---- validation of one submitted film (decision 8: "prepare"). The contracts are the LEGACY submit's own pure functions (injected as `contracts`): the same fingerprint, prediction and assessment rules, the same derived
// source fields, the same caller failure vocabulary. The Worker stamps provenance from the pinned manifest and its own clock, never from the caller.
// Returns {ok:true,item} (the held/commit form), {ok:false,failure} (a per-film retryable failure with the legacy validation record) or a caller-error refusal ({ok:false,refusal}).
export function prepareItem(submitted,entry,{profile,context,generatedAt,contracts,metadata=null}){
 if(!submitted||typeof submitted!=='object'||Array.isArray(submitted))return refuse('invalid_input','item');
 if(submitted.filmId!==entry.filmId)return refuse('not_in_manifest',String(submitted.filmId));
 if(submitted.inputDigest!==entry.inputDigest)return refuse('input_digest_mismatch',entry.filmId);
 const base={filmId:entry.filmId,inputDigest:entry.inputDigest,expected:entry.expected,basis:entry.basis,fingerprintMode:entry.fingerprintMode,reuse:entry.fingerprintMode==='reuse'?entry.reuse:null,generatedAt,profile,
  context:{fingerprintSchemaVersion:context.fingerprintSchemaVersion,fingerprintPromptVersion:context.fingerprintPromptVersion,predictionPromptVersion:context.predictionPromptVersion}};
 // a failure the caller reports itself (the legacy `item.failure` branch): a closed vocabulary, a claim, never a validation by the Worker
 if(submitted.failure!==undefined){
  const bad=contracts.callerFailureIssues(submitted.failure);
  if(bad.length)return refuse('invalid_input','caller_failure_schema');
  const claim=contracts.callerFailureClaim(submitted.failure);
  const failure={stage:'caller_reported',reportedBy:'caller',issues:[],...(claim?{claimed:claim}:{})};
  return failed(base,failure,claim);
 }
 let fingerprint=null,fingerprintDigest=null,confidenceAssessment=entry.fingerprintMode==='reuse'?(entry.reuse?.confidenceAssessment??null):null;
 if(entry.fingerprintMode==='generate'){
  if(!submitted.fingerprint||typeof submitted.fingerprint!=='object'||Array.isArray(submitted.fingerprint))return failed(base,{stage:'fingerprint_missing',reportedBy:'worker',issues:[{path:'fingerprint',code:'required'}]});
  const derived=contracts.deriveFingerprintSource(submitted.fingerprint,metadata),found=contracts.fingerprintIssues(derived,metadata);
  if(found.length)return failed(base,{stage:'fingerprint_schema',reportedBy:'worker',issues:found});
  if(derived.fingerprintSchemaVersion!==context.fingerprintSchemaVersion)return failed(base,{stage:'fingerprint_schema',reportedBy:'worker',issues:[{path:'fingerprint.fingerprintSchemaVersion',code:'invalid_version'}]});
  try{
   const identity=fingerprintIdentityOf({...derived,filmId:entry.filmId});
   if(identity.featuresJson.length>12000)return failed(base,{stage:'fingerprint_schema',reportedBy:'worker',issues:[{path:'fingerprint',code:'too_large'}]});
   fingerprint={...identity,schemaVersion:derived.fingerprintSchemaVersion};fingerprintDigest=identity.contentSha256;
   confidenceAssessment=contracts.assessPredictionConfidence({...derived,fingerprintHash:identity.fingerprintHash});
  }catch{return failed(base,{stage:'fingerprint_schema',reportedBy:'worker',issues:[{path:'fingerprint',code:'invalid_type'}]});}
 }else if(submitted.fingerprint!==undefined&&submitted.fingerprint!==null)return failed(base,{stage:'fingerprint_schema',reportedBy:'worker',issues:[{path:'fingerprint',code:'unknown_field'}]});
 const foundPrediction=contracts.predictionIssues(submitted.prediction);
 if(foundPrediction.length)return failed(base,{stage:'prediction_schema',reportedBy:'worker',issues:foundPrediction});
 let assessment=null;
 if(submitted.assessment!==undefined){
  const foundAssessment=contracts.assessmentIssues(submitted.assessment,metadata);
  if(foundAssessment.length)return failed(base,{stage:'assessment_schema',reportedBy:'worker',issues:foundAssessment});
  assessment=JSON.stringify(submitted.assessment);
 }
 const prediction=contracts.pickPrediction(submitted.prediction);
 const body={prediction,fingerprint:fingerprint?{featuresJson:fingerprint.featuresJson,fingerprintHash:fingerprint.fingerprintHash,contentSha256:fingerprint.contentSha256,schemaVersion:fingerprint.schemaVersion}:null,assessment};
 // the content digest of the item: the model fields, the fingerprint content, the assessment and (for a reuse) the generation it binds to; distinct from the model INPUT digest (decision 7)
 const itemDigest=digestOf({filmId:entry.filmId,inputDigest:entry.inputDigest,prediction,confidence:confidenceAssessment,fingerprint:fingerprintDigest,assessment:assessment===null?null:sha256Hex(assessment),reuse:base.reuse});
 return {ok:true,item:{...base,itemDigest,body,confidenceAssessment}};
 function failed(item,validation,claim){
  return {ok:false,failure:{kind:'parse_error',validation,itemDigest:digestOf({filmId:entry.filmId,inputDigest:entry.inputDigest,submitted}),claimed:claim||null}};
 }
}

// The version and generation rows one prepared item commits. Worker-generated fields come from the item's pins (what the model actually saw), the run and the pinned binding; the payload is canonical, so the version id
// is deterministic and a replay after a lost response rebuilds exactly the same rows (generatedAt is part of the item, taken from the stored version on a replay, never the clock of the retry).
function buildCommit(item,{runId,trigger,generatedAt=item.generatedAt}){
 const {prediction,fingerprint,assessment}=item.body,promptOf=item.reuse?item.reuse.promptVersion:item.context.fingerprintPromptVersion,boundHash=item.reuse?item.reuse.hash:fingerprint.fingerprintHash,boundSchema=item.reuse?item.reuse.schema:fingerprint.schemaVersion,payload={filmId:item.filmId,...prediction,tasteProfileVersion:item.profile.version,tasteProfileHash:item.profile.hash,fingerprintHash:boundHash,fingerprintSchemaVersion:boundSchema,
  fingerprintPromptVersion:promptOf,predictionPromptVersion:item.context.predictionPromptVersion,runId,trigger,generatedAt,...(item.confidenceAssessment?{confidenceAssessment:item.confidenceAssessment}:{})};
 const version={versionId:versionIdOf(payload),payloadJson:canonicalJson(payload),predictedRating:prediction.predictedRating,probability4Plus:prediction.probability4Plus,confidence:prediction.confidence,profileVersion:item.profile.version,profileHash:item.profile.hash,
  predictionPromptVersion:item.context.predictionPromptVersion,runId,generatedAt};
 const generation=fingerprint?{runId,inputDigest:item.inputDigest,discriminator:0,fingerprintHash:fingerprint.fingerprintHash,featuresJson:fingerprint.featuresJson,contentSha256:fingerprint.contentSha256,schemaVersion:fingerprint.schemaVersion,promptVersion:item.context.fingerprintPromptVersion,produced:'generated',generatedAt}:null;
 return {version,generation,assessment};
}

// ---- the runner ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
export function createFilmPredictionRunner({db,repository,planner,readInputs,contracts,compat,cutover,observation,presentation=null,now=()=>Date.now(),reads=null}){
 // `reads`: the binding and repository of the read-only per-Film work (the coalescing ones at runtime); every write stays on `db` and `repository`
 const readDb=reads?.db??db,readRepository=reads?.repository??repository;
 if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw new RunnerError('d1_binding_required');
 for(const method of ['commitVersion','saveRetry','readCurrent','readRetry','readVersion','readGeneration','readVersionPairs','versionPairsCountGuard'])if(!repository||typeof repository[method]!=='function')throw new RunnerError('repository_required');
 if(!planner||typeof planner.select!=='function'||typeof planner.inspect!=='function')throw new RunnerError('planner_required');
 if(typeof readInputs!=='function')throw new RunnerError('input_reader_required');
 if(!contracts||CONTRACT_FUNCTIONS.some(name=>typeof contracts[name]!=='function'))throw new RunnerError('contracts_required');
 if(typeof compat!=='function')throw new RunnerError('compatibility_required');
// The typed observation seam of the decision facts the planner and the verdicts depend on but the runner cannot read itself (ADR 0245 decision 3, ADR 0035): `observation.read({context,profile})` answers
 // {recoveryRevision,providerRevision}, two opaque non-empty strings naming the state of the recovery-intent and provider (admission, hot, membership, watched, need) relations the selection was computed over. The
 // runner pins them at start (opening and closing the consistency fence) and compares them again at hold and submit; a missing, malformed or moved observation is a typed refusal, never a nullable placeholder.
 if(!observation||typeof observation.read!=='function')throw new RunnerError('observation_required');
 if(!cutover||typeof cutover.read!=='function'||typeof cutover.guard!=='function')throw new RunnerError('cutover_required');
 const env={DB:db,PREDICTION_DB_REQUIRED:'on'};
 const one=async(sql,params=[])=>(await db.prepare(sql).bind(...params).first())??null;
 const leaseOf=lease=>lease&&text(lease.runId)&&integer(lease.epoch)&&text(lease.token)?{runId:lease.runId,epoch:lease.epoch,token:lease.token}:null;

 // ---- the authority at the seam. The film_id cutover marker is P11's and is read through the injected provider: the runner serves only while it answers `open` for the `film_id` key scheme (a closed or old marker is a typed
 // refusal and nothing is written), and the generation it saw is pinned on the run. The auxiliary state must be D1-authoritative too (the existing marker the stage, manifest and Event outbox are written under).
 async function opened({pinned=null}={}){
  const state=await cutover.read();
  if(!state||state.keyScheme!==KEY_SCHEME||state.state!=='open'||!integer(state.generation,0))throw new Refusal('authority_closed',state?.state??'unknown');
  if(pinned!==null&&pinned!==state.generation)throw new Refusal('authority_moved',String(state.generation));
  const authority=await requireAuxD1(db,env);
  // The marker's own in-batch condition is the provider's (P11): a scalar SELECT that is 1 only while the film_id marker is open at this generation. Every write of the runner carries it in its own batch.
  const condition=await cutover.guard(state.generation);
  if(!condition||typeof condition.condition!=='string'||!/^SELECT /.test(condition.condition)||condition.condition.includes(';')||!Array.isArray(condition.binds))throw new RunnerError('cutover_guard_invalid');
  const gate={condition:condition.condition,binds:condition.binds,domain:['UPDATE prediction_domain_cas SET ok=('+condition.condition+') WHERE id=1',condition.binds],aux:['UPDATE prediction_aux_cas SET ok=('+condition.condition+') WHERE id=1',condition.binds]};
  return {cut:state,authority,gate,control:{journalActive:authority.journalActive===true}};
 }
 // The lease the caller holds is compared with the stored runner lease BEFORE any write: a late call answers lease_lost (run, epoch or expiry) or gate_lost (the submit gate moved) and writes nothing. Every write then
 // carries the same compare-and-set inside its own batch, which is what makes the check unbypassable; this read only gives the typed answer.
 async function leaseProblem(lease){
  const row=await one("SELECT expires_at,document_json FROM prediction_lease WHERE name='runner'");
  if(!row)return refuse('lease_lost','no_lease');
  let doc;try{doc=JSON.parse(row.document_json);}catch{return refuse('lease_lost','lease_unreadable');}
  if(Number(row.expires_at)<=now())return refuse('lease_lost','expired');
  if(doc.runId!==lease.runId)return refuse('lease_lost','other_run');
  if(doc.epoch!==lease.epoch)return refuse('lease_lost','epoch');
  if(doc.submitGate?.token!==lease.token)return refuse('gate_lost');
  return null;
 }
 // ---- the auxiliary generation is ONE counter for every auxiliary write (it moves while the change journal is active), so a concurrent write of another request, such as the skipped Event of a turned-away
 // start (ADR 0180), moves it under a longer step. A write refused only for that is repeated on a fresh read; every other guard is in the same batch and refuses again. An unmoved generation is never retried.
 async function movedAux(authority){const next=await requireAuxD1(db,env);return next.generation===authority.generation?null:next;}
 async function onFreshAux(authority,write){
  for(let attempt=0;;attempt++){
   try{return await write(authority);}
   catch(error){
    const next=attempt<AUX_RETRIES?await movedAux(authority):null;
    if(!next)throw error;
    authority=next;
   }
  }
 }
 async function onFreshFence(fence,write){
  for(let attempt=0;;attempt++){
   const out=await write(fence);
   if(out.ok||out.refusal!=='fence_lost'||attempt>=AUX_RETRIES)return out;
   const next=await movedAux(fence.authority);
   if(!next)return out;
   fence={...fence,authority:{generation:next.generation}};
  }
 }
 async function readRun(runId){
  const row=await one('SELECT document_json AS doc FROM prediction_run WHERE run_id=?',[runId]);
  return row?JSON.parse(row.doc):null;
 }
 // ---- the run record: ONE writer, the existing run family writer of the old authority (domain marker generation, P18 journal, lease guard). An update carries a revision compare-and-set; the composed outbox row of a terminal
 // transition and the "not recovered by a successor" guard travel in the same batch (`COMMIT_EXTRA`, exactly as the legacy stop recorder composes them).
 async function persistRun(run,{lease,gate,expectRevision=null,elect=false,extra=null}){
  const next={...run,revision:(run.revision||0)+1,updatedAt:iso(now())};
  const guarded={...env,[COMMIT_GUARD]:{runId:lease.runId,epoch:lease.epoch,token:lease.token}};
  const pre=[...(!elect&&expectRevision!==null?[['UPDATE prediction_domain_cas SET ok=(SELECT count(*) FROM prediction_run WHERE run_id=? AND json_extract(document_json,\'$.revision\') IS ?) WHERE id=1',[run.runId,expectRevision]]]:[]),...(gate?[gate.domain]:[]),...(extra?.pre||[])];
  if(pre.length||extra)guarded[COMMIT_EXTRA]={runId:run.runId,...(elect?{electPre:true}:{}),pre,statements:extra?.statements||[],journal:extra?.journal||[],...(typeof extra?.journalActive==='boolean'?{journalActive:extra.journalActive}:{})};
  try{
   const written=await saveMutable(guarded,elect?LATEST_KEY:runKey(run.runId),next);
   if(!written||written.handled!==true)throw new Refusal('authority_moved','run_family_not_d1');   // the old authority moved: the run was not written
  }
  catch(error){
   if(error?.code==='prediction_domain_cas'||error?.code==='prediction_aux_cas'){
    const late=await leaseProblem(lease);if(late)throw new Refusal(late.refusal,late.detail);
    throw new Refusal('run_changed','run_write_fenced');
   }
   throw error;
  }
  return next;
 }

 // ---- retry state (ADR 0152): the only per-film settle state. A failure is durable on the run (retryHeal pending) BEFORE its retry row is written; the mark is cleared only when EVERY failure of the run is confirmed. A heal is
 // idempotent on `lastRunId` and carries the pointer the failure observed, so a success that moved the pointer meanwhile (and deleted the retry row in its own batch) is never resurrected by a late heal.
 async function healRetries(run,{fence}){
  const failures=Object.entries(run.failures||{}).filter(([,failure])=>failure.healed!==true);
  if(!failures.length)return {failures:run.failures||{},complete:true,wrote:false};
  const existing=await repository.readRetry(failures.map(([id])=>id));
  const next={...run.failures};let complete=true,wrote=false;
  for(const [filmId,failure] of failures){
   const stored=existing[filmId];
   if(!stored||stored.state==='unknown'){complete=false;continue;}
   if(!RETRYABLE_KINDS.includes(failure.kind)){next[filmId]={...failure,healed:true};continue;}            // a systemic failure does not grow the per-film budget
   if(stored.state==='present'&&stored.row.last_run_id===run.runId){next[filmId]={...failure,healed:true};continue;}   // already written once for this run (unknown outcome of an earlier attempt)
   const previous=stored.state==='present'?stored.row:null,attempts=(previous?.attempts||0)+1,failedMs=Date.parse(failure.failedAt)||now();
   const observedRetry=previous?{state:'present',attempts:previous.attempts,lastRunId:previous.last_run_id??null,updatedAt:previous.updated_at,retryAt:previous.retry_at??null,kind:previous.kind,failedAt:previous.failed_at,validationSummary:previous.validation_summary_json??null}:{state:'absent'};
   const out=await onFreshFence(fence,at=>repository.saveRetry({filmId,attempts,retryAt:iso(retryAtOf({failedAtMs:failedMs,attempts,previousRetryAtMs:previous?.retry_at?Date.parse(previous.retry_at):0})),failedAt:iso(failedMs),kind:failure.kind,lastRunId:run.runId,validationSummary:failure.validation??null,expected:failure.expected,observedRetry,fence:at}));
   if(out.ok){wrote=true;next[filmId]={...failure,healed:true,attempts,retryAt:iso(retryAtOf({failedAtMs:failedMs,attempts,previousRetryAtMs:previous?.retry_at?Date.parse(previous.retry_at):0}))};}
   else if(out.refusal==='stale_owner')next[filmId]={...failure,healed:true,obsolete:out.refusal};   // a retired owner: nothing to retry any more
   else if(out.refusal==='pointer_moved'){
    // the pointer moved (a success: nothing to retry) or only the retry row moved under a concurrent writer (re-observe on the next heal, never overwrite a newer transition)
    const again=(await repository.readCurrent([filmId]))[filmId];
    if(again&&again.state!=='unknown'&&canonicalJson(expectedFromOutcome(again))!==canonicalJson(failure.expected))next[filmId]={...failure,healed:true,obsolete:'pointer_moved'};else complete=false;
   }
   else complete=false;
  }
  return {failures:next,complete,wrote};
 }

 // ---- the held stage (decision 8): digest-fenced and transferable. A row names its film, its digest and its holder; only that exact triple is ever dropped.
 const tripleOf=item=>({filmId:item.filmId,itemDigest:item.itemDigest,heldByRunId:item.origin?.runId??null});
 // The stage is shared with the rows the legacy runner held before the cutover (keyed by a stored id, without a pinned `expected` or `body`). They are preserved evidence: never read for input, never
 // transferable, never committed or dropped here (`mergeStage` carries them through a hold unchanged).
 const isFilmStageRow=item=>typeof item.filmId==='string'&&item.filmId.startsWith('film:')&&Boolean(item.body&&item.expected);
 const readFilmStage=async()=>(await readStage(db)).items.filter(isFilmStageRow);

 // The named films of the terminal Event, read at the terminal commit of THIS run: the rating and source kinds come from the immutable version row each receipt names (never a later current pointer), the title is
 // the canonical display title of this moment. A title that cannot be read is omitted and never blocks the run's close.
 async function eventDetails(run){
  const selected=run.selectedIds||[],results=run.results||{},failures=run.failures||{};
  const issued=selected.filter(id=>results[id]?.kind==='created'||results[id]?.kind==='recalculated'),failedIds=selected.filter(id=>failures[id]&&!results[id]),named=[...issued,...failedIds];
  const titles=new Map(),years=new Map(),versions=new Map();
  if(named.length){
  }
  const facts=named.length?await repository.readEventFacts(named,issued.map(id=>[id,results[id].versionId])):{years:[],versions:[],originals:new Map()};
  for(const row of facts.years)if(Number.isInteger(row.year))years.set(row.film_id,row.year);
  // Canonical display title; a Film with no resolved title (`title_missing`) is named by its original title, an owner conflict is never resolved by a guess.
  let canonical=new Map();
  if(named.length)try{canonical=(await presentation?.titles?.(named))?.titles??canonical;}catch{/* the original title below */}
  for(const id of named){const entry=canonical.get(id),value=entry?.tier==='owner_conflict'?null:entry?.value||facts.originals.get(id);if(typeof value==='string'&&value.trim())titles.set(id,value.trim().slice(0,200));}
  for(const row of facts.versions)versions.set(row.film_id,row);
  const identity=id=>({filmId:id,...(titles.has(id)?{title:titles.get(id)}:{}),...(years.has(id)?{year:years.get(id)}:{})});
  const success=issued.map(id=>{
   const row=versions.get(id);let source={};
   try{if(row?.assessment_json)source=presentation?.source?.(JSON.parse(row.assessment_json))??{};}catch{source={};}
   return {...identity(id),status:results[id].kind,...(typeof row?.predicted_rating==='number'?{rating:row.predicted_rating}:{}),source};
  });
  const failure=failedIds.map(id=>{
   const record=failures[id],claimed=record.validation?.claimed?.reason;
   return {...identity(id),kind:record.kind??null,...(integer(record.attempts,1)?{attempts:record.attempts,...(record.attempts>=RETRY_BUDGET?{exhausted:true}:{})}:{}),...(typeof claimed==='string'?{claimed}:{})};
  });
  return {processed:selected.filter(id=>results[id]||failures[id]).length,success,failure};
 }
 // The terminal Event of a run (one outbox identity per run; the insert-or-nothing makes a repeat a no-op), in the shape of the batch_v2 terminal Event the Events screen reads. Counters are the run's receipts, not
 // guesses. No queue remainder: the only source of it is the planner's census of every admitted Film, which a terminal commit does not run.
 async function eventOf(run,{status,stopReason,at}){
  const receipts=Object.values(run.results||{});
  const added=receipts.filter(r=>r.kind==='created').length,updated=receipts.filter(r=>r.kind==='recalculated').length,failed=Object.keys(run.failures||{}).length,selected=(run.selectedIds||[]).length;
  return {id:'enrichment-'+run.runId,type:'enrichment',runId:run.runId,at,stage:status,trigger:run.trigger||'manual',protocol:RUN_PROTOCOL,keyScheme:KEY_SCHEME,manifestHash:run.manifestHash??null,
   presentation:'batch_v2_terminal',queueSchemaVersion:6,title:status==='complete'?(failed?'Пакет прогнозов обработан с ошибками':'Пакет прогнозов обработан'):'Пакет прогнозов прерван',
   added,updated,alreadyCurrent:receipts.filter(r=>r.kind==='already_current').length,failed,checked:selected,selectedCount:selected,delta:{added,updated,failed},stopReason:stopReason??null,details:await eventDetails(run)};
 }
 async function terminalExtra(run,{status,stopReason,authority,guardRecovered=true,pre=[]}){
  const pres=[...(guardRecovered?[runNotSupersededGuard(run.runId)]:[]),...pre];
  // AIR-1108: a completed run that added, recalculated and failed nothing is not news: no terminal Event and no outbox row.
  if(status==='complete'&&!Object.keys(run.failures||{}).length&&!Object.values(run.results||{}).some(r=>r.kind==='created'||r.kind==='recalculated'))return {event:null,extra:{pre:pres,statements:[],journal:[],journalActive:authority.journalActive===true}};
  const event=await eventOf(run,{status,stopReason,at:run.completedAt}),journalKey=journalKeyOf(event);
  const observed=await readOutboxRow(db,outboxKey('stop',run.runId));
  const admission=await outboxAdmission(authority,{kind:'stop',identity:run.runId,event,journalKey,runId:run.runId,now},{expectInsert:authority.journalActive===true&&!observed});
  const journal=admission.expectInsert?[{family:'outbox_event',kind:'added',evidence:{eventKey:admission.eventKey,state:'pending',row:{eventKey:admission.eventKey,kind:'stop',eventId:String(event.id),at:admission.at,journalKey,runId:run.runId,state:'pending',attempts:0,since:admission.stamp,lastAttemptAt:null,settledAt:null,payloadDigest:admission.digest,compacted:false,event}}}]:[];
  return {event,extra:{pre:pres,statements:admission.statements,journal,journalActive:authority.journalActive===true}};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ recovery of the previous run
 // The predecessor is DERIVED, never named by the caller: the run the old authority elected `latest`. A film_id predecessor that did not end cleanly is settled before anything is selected: its stranded retries are written
 // (idempotent on `lastRunId`), and the run is closed `partial` with ONE terminal Event, under the SUCCESSOR'S lease, the revision compare-and-set of the predecessor and the "not already recovered" guard. A foreign
 // (legacy or other key scheme) predecessor that is still open is not this runner's to close: typed refusal. The held stage rows of a dead run stay transferable (re-pinned at their next use).
 async function recoverPredecessor({runId,lease,authority,control,tally,gate}){
  const row=await one('SELECT run_id AS id,document_json AS doc FROM prediction_run WHERE latest=1');
  if(!row||row.id===runId)return null;
  const run=JSON.parse(row.doc);
  if(run.keyScheme!==KEY_SCHEME){
   if(!isOpenForeignRun(run))return null;
   throw new Refusal('predecessor_foreign',row.id,{status:'blocked'});
  }
  if(TERMINAL.has(run.status)&&run.retryHeal!=='pending')return null;
  const fence={control,lease,authority:{generation:authority.generation},gate};
  let current=run;
  const recManifest=await readManifest(db,run.runId);                                        // identity BEFORE any write: a mismatched manifest refuses before a retry or the run is touched
  if(recManifest&&manifestPinProblem(run,recManifest))throw new Refusal('manifest_conflict','run_pin',{status:'blocked',wrote:tally.wrote});
  if(Object.keys(run.pending||{}).length&&!recManifest)throw new Refusal('run_not_found','manifest',{status:'blocked',wrote:tally.wrote});
  if(run.retryHeal==='pending'){
   const healed=await healRetries(run,{fence});
   if(healed.wrote)tally.wrote=true;
   if(!healed.complete)throw new Refusal('retry_heal_pending','retries',{pendingRunId:row.id,status:'blocked'});
   const cleared={...run,failures:healed.failures};delete cleared.retryHeal;
   current=cleared;
   if(TERMINAL.has(run.status)){await persistRun(cleared,{lease,gate,expectRevision:run.revision??null});tally.wrote=true;return row.id;}
  }
  const rec=await reconcile(current,recManifest);
  const closed={...current,results:rec.results,status:'partial',stopReason:'lease_lost_recovered',recoveredByRunId:lease.runId,completedAt:iso(now())};
  delete closed.retryHeal;delete closed.pending;
  await onFreshAux(authority,async at=>{
   const terminal=await terminalExtra(closed,{status:'partial',stopReason:'lease_lost_recovered',authority:at,guardRecovered:true,pre:rec.guard?[rec.guard]:[]});
   await persistRun(closed,{lease,gate,expectRevision:run.revision??null,extra:terminal.extra});
  });
  tally.wrote=true;
  return row.id;
 }

 // One identity contract between a run and its stored manifest: the run pins the manifest hash and run id it was created under, and a valid, internally consistent manifest that is not THAT manifest is never reconciled
 // against, held into, submitted into or closed over. It is the already stored `manifestHash`, no new storage or hash protocol; it fails closed (typed refusal, zero writes) before any intent is promoted or dropped.
 const manifestPinProblem=(run,manifest)=>!manifest||manifest.runId!==run.runId||!text(run.manifestHash)||manifest.manifestHash!==run.manifestHash?'run_pin':null;

 // A Film commit is its own batch and its receipt a later run write. The settlement is therefore a recoverable protocol: (A) the run durably records a settlement INTENT per Film (exact item digest, input digest,
 // version id, original issue time, settlement kind) under the revision compare-and-set, (B) the Film commits, (C) the receipt replaces the intent. A crash after B leaves an intent whose version exists; before any
 // terminal transition each intent is verified against the manifest and the version row it names (a primary-key read bounded by the intents, never a scan), promoted to its exact receipt, and the terminal batch carries a
 // count guard over the same pairs: a commit that lands after this read fails the close, which re-reads. A version is never accepted by run id alone, and an intent without a version is dropped.
 async function reconcile(run,manifest){
  const intents=run.pending&&typeof run.pending==='object'?run.pending:{};
  const results={...(run.results||{})},ids=Object.keys(intents);
  const valid=ids.filter(id=>{const entry=(manifest?.films?.find(f=>f.filmId===id)??manifest?.drain?.find(f=>f.filmId===id)),intent=intents[id];return entry&&intent&&entry.inputDigest===intent.inputDigest&&text(intent.versionId)&&text(intent.itemDigest);});
  const found=await repository.readVersionPairs(valid.map(id=>[id,intents[id].versionId]));
  const present=new Set(found.filter(row=>row.run_id===run.runId).map(row=>row.film_id+'\0'+row.version_id));
  const unresolved=ids.filter(id=>!(valid.includes(id)&&present.has(id+'\0'+intents[id].versionId)));
  for(const id of valid){
   const intent=intents[id];
   if(present.has(id+'\0'+intent.versionId)&&!results[id])results[id]={kind:intent.kind,status:'created',versionId:intent.versionId,inputDigest:intent.inputDigest,itemDigest:intent.itemDigest,generatedAt:intent.generatedAt,reconciled:true};
  }
  const issued=Object.entries(results).filter(([,r])=>r.kind==='created'||r.kind==='recalculated');
  const pairs=[...issued.map(([id,r])=>[id,r.versionId]),...unresolved.map(id=>[id,intents[id]?.versionId]).filter(pair=>text(pair[1]))];
  return {results,dropped:unresolved,changed:valid.some(id=>present.has(id+'\0'+intents[id].versionId)),guard:pairs.length?repository.versionPairsCountGuard(pairs,issued.length):null};
 }

 // The commit-time pin of one item: the canonical input is re-read and compared with the pinned digest AND basis (decision 7), the owner and pointer must still be what the pin saw, and the profile and contract
 // the item was prepared under must still be the ones of the run (or of the active context for a stage row).
 async function pinProblem(item,record,pointer,pins=null){
  if(pins&&(item.profile?.hash!==pins.profile.hash||item.profile?.version!==pins.profile.version||item.context?.fingerprintSchemaVersion!==pins.context.fingerprintSchemaVersion||item.context?.fingerprintPromptVersion!==pins.context.fingerprintPromptVersion||item.context?.predictionPromptVersion!==pins.context.predictionPromptVersion))return 'stale_input';
  if(!record||record.state!=='ready'||record.stable!==true||record.inputCoherent!==true)return 'input_unavailable';
  let digest;try{digest=assertBatchInput(record);}catch{return 'input_unavailable';}
  if(digest!==item.inputDigest)return 'stale_input';
  const filmId=item.filmId||record.filmId;
  if((await compareBasisProof({DB:readDb},filmId,item.basis,record)).status!=='same')return 'stale_input';
  if(!pointer||pointer.state==='redirected'||pointer.state==='unknown_film')return 'stale_owner';
  if(pointer.state==='unknown')return 'unavailable';
  return canonicalJson(expectedFromOutcome(pointer))===canonicalJson(item.expected)?null:'pointer_moved';
 }
 // The held stage at start: every row is re-pinned against the film's current canonical input, pointer and the active profile and contract; a row whose pin moved is dropped by its exact triple, a valid one is reported transferable.
 async function reviewStage({authority,lease,pins,gate}){
  const held=await readFilmStage();
  if(!held.length)return {kept:[],transferable:[],transferableStage:[],dropped:[],wrote:false};
  const ids=held.map(item=>item.filmId),inputs=await readInputs(ids),current=await repository.readCurrent(ids);
  const keep=[],drop=[];
  const problems=await inOrder(held,item=>pinProblem(item,inputs.get(item.filmId),current[item.filmId],pins));
  held.forEach((item,at)=>(problems[at]?drop:keep).push(problems[at]?{item,problem:problems[at]}:item));
  if(drop.length)await onFreshAux(authority,at=>dropStageRows(db,at,drop.map(({item})=>tripleOf(item)),{guard:lease,pre:[gate.aux]}));
  return {kept:keep,transferable:keep.map(item=>item.filmId),transferableStage:keep.map(tripleOf),dropped:drop.map(({item,problem})=>({filmId:item.filmId,reason:problem})),wrote:drop.length>0};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ start
const REVISION=/^[\x21-\x7e]{1,128}$/;
 async function readObservation(context,profile){
  let seen=null;try{seen=await observation.read({context,profile});}catch{return null;}
  return seen&&REVISION.test(seen.recoveryRevision||'')&&REVISION.test(seen.providerRevision||'')?{recoveryRevision:seen.recoveryRevision,providerRevision:seen.providerRevision}:null;
 }
// the decision facts of the manifest are compared with the live observation before any hold or submit: a moved recovery or provider state means the selection and the verdicts the manifest pinned are no longer the ones in force.
// The recovery revision is global, and the owner may confirm or cancel during a live run (ADR 0165): a moved revision refuses only when the recovery state of a manifest Film this run has not settled differs from the pinned one.
// Without per-Film states (no such provider method, or none pinned) every move refuses.
 const manifestFilmIds=manifest=>[...(manifest.films||[]),...(manifest.drain||[])].map(f=>f.filmId);
 async function recoveryMoved(manifest,run){
  if(typeof observation.recoveryStates!=='function'||!manifest.recoveryStates)return true;
  const ids=manifestFilmIds(manifest).filter(id=>!run?.results?.[id]&&!run?.failures?.[id]);
  const live=await observation.recoveryStates(ids,manifest.startedAt);
  return ids.some(id=>(live[id]??null)!==(manifest.recoveryStates[id]??null));
 }
 async function observationMoved(manifest,run,current=null){
  const seen=current??await readObservation({...manifest.contract,profileHash:manifest.profile?.hash,profileVersion:manifest.profile?.version},manifest.profile);
  if(!seen)return 'unavailable';
  if(seen.recoveryRevision!==manifest.recoveryRevision){try{if(await recoveryMoved(manifest,run))return 'recovery';}catch{return 'unavailable';}}
  return seen.providerRevision!==manifest.providerRevision?'provider':null;
 }
 const TASK=/^[A-Za-z0-9_.:-]{1,64}$/;
 // the invocation is the typed identity of the Scheduled Task call that starts the run: its task label, the hash of its arguments, its part (index of total) and the declared readiness; at most 2048 bytes
 function invocationProblem(invocation){
  if(!invocation||typeof invocation!=='object'||Array.isArray(invocation)||bytesOf(canonicalJson(invocation))>2048)return 'invocation';
  const {task,argumentHash,parts,readiness,...rest}=invocation;
  if(Object.keys(rest).length||!TASK.test(task||'')||!/^[0-9a-f]{64}$/.test(argumentHash||'')||!parts||typeof parts!=='object'||!integer(parts.index,1)||!integer(parts.total,1)||parts.total>100||parts.index>parts.total||Object.keys(parts).length!==2)return 'invocation';
  if(readiness!=='ready'&&readiness!=='not_ready')return 'invocation';
  return readiness==='ready'?null:'invocation_not_ready';
 }
 async function start({runId,size,context,profile=null,lease,dryRun=false,trigger='manual',invocation=null,only=null}){
  if(!RUN_ID.test(runId||'')||!integer(size,1)||!context||typeof context!=='object')return refuse('invalid_input','start');
  if(!dryRun&&!(profile&&/^[0-9a-f]{64}$/.test(profile.hash||'')&&integer(profile.version,1)))return refuse('invalid_input','profile');
  if(profile&&(profile.hash!==context.profileHash||profile.version!==context.profileVersion))return refuse('invalid_input','profile_context_mismatch');
  {const bad=invocationProblem(invocation);if(bad)return refuse('invalid_input',bad);}
  const held=leaseOf(lease),tally={wrote:false};
  if(!dryRun&&(!held||held.runId!==runId))return refuse('invalid_input','lease');
  const startedAtMs=now();
  if(!dryRun){const problem=await leaseProblem(held);if(problem)return problem;}
  const {control,cut,gate,...seen}=await opened();
  let {authority}=seen;
  const pins={profile:profile?{hash:profile.hash,version:profile.version}:{hash:context.profileHash??null,version:context.profileVersion??null},
   context:{fingerprintSchemaVersion:context.fingerprintSchemaVersion,fingerprintPromptVersion:context.fingerprintPromptVersion,predictionPromptVersion:context.predictionPromptVersion}};
  const obs0=await readObservation(context,pins.profile);
  if(!obs0)return refuse('observation_unavailable','opening',{status:'blocked',wrote:tally.wrote});
  // an adopted or replayed manifest is accepted only for the SAME invocation: profile, contract, lease epoch and cutover generation must equal what this call pins, never blindly re-created under current arguments
  const pinConflict=manifest=>manifest.profile?.hash!==pins.profile.hash||manifest.profile?.version!==pins.profile.version?'profile':canonicalJson(manifest.contract&&{fingerprintSchemaVersion:manifest.contract.fingerprintSchemaVersion,fingerprintPromptVersion:manifest.contract.fingerprintPromptVersion,predictionPromptVersion:manifest.contract.predictionPromptVersion})!==canonicalJson(pins.context)?'contract':manifest.lease?.epoch!==(held?held.epoch:null)?'epoch':manifest.cutoverGeneration!==cut.generation?'cutover':manifest.size!==size?'size':(manifest.trigger??'manual')!==trigger?'trigger':canonicalJson(manifest.invocation??null)!==canonicalJson(invocation)?'invocation':null;
  let adopted=null;
  if(!dryRun){
   const existing=await readRun(runId);
   if(existing){
    if(TERMINAL.has(existing.status))return refuse('run_finished',existing.status);
    if(existing.cutoverGeneration!==cut.generation)return refuse('authority_moved',String(cut.generation));
    const manifest=await readManifest(db,runId);
    if(!manifest)return refuse('run_exists_without_manifest',runId);
    const conflict=pinConflict(manifest)||(await observationMoved(manifest,existing,obs0)&&'observation')||(manifestPinProblem(existing,manifest)&&'run_pin');
    return conflict?refuse('manifest_conflict',conflict):{ok:true,status:'started',replay:true,manifest,wrote:false};
   }
   await recoverPredecessor({runId,lease:held,authority,control,tally,gate});
   adopted=await readManifest(db,runId);                                                   // a start that crashed between its manifest and its run record: the stored manifest is the pin
  }
  if(adopted){const conflict=pinConflict(adopted)||(await observationMoved(adopted,null,obs0)&&'observation');if(conflict)return refuse('manifest_conflict',conflict,{wrote:tally.wrote});return await createRun({runId,manifest:adopted,held,trigger,cut,tally,replay:true,gate});}
  const stage=dryRun?{kept:[],transferable:[],transferableStage:[],dropped:[],wrote:false}:await reviewStage({authority,lease:held,pins,gate});
  // a drop is an auxiliary write: with the change journal on it moves the auxiliary generation, so every later write of this start is fenced on the generation read again (the drop is not this start's conflict)
  if(stage.wrote){tally.wrote=true;authority=await requireAuxD1(db,env);}
  const selection=await planner.select({size,context,...(only?{only}:{})});
  // Unknown eligibility alone does not block the batch: those Films are left out and reported, the ready ones run. Any other unknown ending refuses.
  if(!selection||(selection.outcome==='unknown'&&selection.blockedBy!=='eligibility')||!Array.isArray(selection.ids))return refuse('selection_unknown',selection?.outcome??'no_answer',{status:'blocked',wrote:tally.wrote});
  const unknownEligibility=selection.blockedBy==='eligibility'?{unknownEligibility:selection.unknownFilms??[]}:{};
  const ids=selection.ids,[inputs,pointers]=ids.length?await inOrder([()=>readInputs(ids),()=>readRepository.readCurrent(ids)],read=>read()):[new Map(),{}];
  const films=[],skipped=[];
  // the Films are judged together; the manifest and the skipped list keep the selection order
  const judged=await inOrder(ids,async filmId=>{
   const record=inputs.get(filmId),pointer=pointers[filmId];
   if(!record||record.state!=='ready'||record.stable!==true||record.inputCoherent!==true)return {skip:{filmId,reason:'input_unavailable',state:record?.state??'missing'}};   // not ready: no retry attempt, no failure, no write
   if(!pointer||pointer.state==='redirected'||pointer.state==='unknown_film')return {skip:{filmId,reason:'stale_owner',state:pointer?.state??'missing'}};
   if(pointer.state==='unknown')return {skip:{filmId,reason:'unavailable',state:'unknown'}};
   const expected=expectedFromOutcome(pointer);
   // the compatibility verdict is the provider's (ADR 0035 residual): a typed answer or the film is skipped, never silently regenerated; a reuse is proven against the stored generation of THIS film
   let verdict=null;try{verdict=await compat({filmId,pointer,record,context,profile:pins.profile});}catch{verdict=null;}
   let reuse=null;
   if(verdict?.verdict==='reuse'){
    const generation=text(verdict.eventId)?await readRepository.readGeneration(filmId,verdict.eventId):null;
    // the nominated occurrence must be the film's AUTHORIZED one (the generation the current version is bound to or the pointer's current generation), not any stored occurrence
    const authorized=generation?.state==='present'&&(verdict.eventId===pointer.boundGenerationId||verdict.eventId===pointer.currentGenerationId);
    if(!(authorized&&expected.state==='present'&&generation.invalidated===false&&generation.row.fingerprint_hash===verdict.hash&&generation.row.schema_version===verdict.schema&&verdict.schema===context.fingerprintSchemaVersion&&/^[0-9a-f]{64}$/.test(verdict.hash||'')))return {skip:{filmId,reason:'reuse_invalid',state:'reuse'}};
    let features=null;try{features=JSON.parse(generation.content.features_json);if(features&&generation.row.evidence_json)features={...features,evidence:JSON.parse(generation.row.evidence_json)};}catch{features=null;}   // the separate evidence of the exact occurrence is AUTHORITATIVE over any inline evidence of the content (the accepted P17b contract)
    if(!features)return {skip:{filmId,reason:'reuse_invalid',state:'content'}};
    reuse={eventId:verdict.eventId,hash:verdict.hash,schema:verdict.schema,promptVersion:generation.row.prompt_version,confidenceAssessment:contracts.assessPredictionConfidence({...features,fingerprintHash:verdict.hash})};
   }else if(verdict?.verdict!=='generate')return {skip:{filmId,reason:'compat_unknown',state:String(verdict?.reason??verdict?.verdict??'no_answer').slice(0,60)}};
   return {film:{filmId,inputDigest:assertBatchInput(record),basis:persistedBasisOf(record),expected,fingerprintMode:reuse?'reuse':'generate',reuse,modelMetadata:record.modelMetadata}};
  });
  for(const one of judged)if(one.film)films.push(one.film);else skipped.push(one.skip);
  // the consistency fence: the planner result, the inputs and the pointers were read at different moments; they are re-read once more and must agree with what the manifest pins, and the planner's own predicate must
  // still hold for every selected Film (eligibility, ready input), or nothing is created and the caller retries the start.
  if(films.length){
   const filmIds=films.map(f=>f.filmId),[again,pointersAgain,inspected]=await inOrder([()=>readInputs(filmIds),()=>readRepository.readCurrent(filmIds),()=>planner.inspect(filmIds,context)],read=>read()),state=new Map(inspected.map(r=>[r.filmId,r]));
   const moved=await inOrder(films,async f=>{
    const view=state.get(f.filmId);
    return Boolean(await pinProblem({filmId:f.filmId,inputDigest:f.inputDigest,basis:f.basis,expected:f.expected},again.get(f.filmId),pointersAgain[f.filmId])||!view||view.eligible!==true||view.modelInputReady!==true);
   });
   const first=films[moved.indexOf(true)];
   if(first)return refuse('selection_moved',first.filmId,{status:'blocked',wrote:tally.wrote});
  }
  let pinnedStates=null;
  const kept=stage.kept.filter(item=>!films.some(f=>f.filmId===item.filmId));
  if(typeof observation.recoveryStates==='function'){try{pinnedStates=await observation.recoveryStates([...films,...kept].map(f=>f.filmId),iso(startedAtMs));}catch{return refuse('observation_unavailable','recovery',{status:'blocked',wrote:tally.wrote});}}
  {const closing=await readObservation(context,pins.profile);if(!closing||closing.recoveryRevision!==obs0.recoveryRevision||closing.providerRevision!==obs0.providerRevision)return refuse('selection_moved','observation',{status:'blocked',wrote:tally.wrote});}
  // The valid held results of dead runs (every pin re-proven above): the planner leaves a staged Film out of the selection, so this run takes them as its own to commit from the stage (`useHeld`), without a new
  // generation. They join `selectedIds` but not `films`: nothing about them is asked of the model. A Film the planner no longer finds eligible or ready stays held.
  const standing=new Map((kept.length?await planner.inspect(kept.map(item=>item.filmId),context):[]).map(r=>[r.filmId,r]));
  // a bounded start commits only the held results of current members; the others stay held
  const drain=kept.filter(item=>{const view=standing.get(item.filmId);return view?.eligible===true&&view.modelInputReady===true&&(!only||view.member===true);}).map(item=>({filmId:item.filmId,inputDigest:item.inputDigest,basis:item.basis,expected:item.expected,fingerprintMode:item.fingerprintMode,reuse:item.reuse??null}));
  const manifestHash=digestOf({runId,...pins,cutover:cut.generation,size,trigger,invocation,recoveryRevision:obs0.recoveryRevision,providerRevision:obs0.providerRevision,epoch:held?held.epoch:null,selection:{ids:selection.ids,outcome:selection.outcome,recovery:selection.recovery??[],ordinary:selection.ordinary??[],unclassifiedTail:selection.unclassifiedTail===true,unfilled:selection.unfilled??0,skippedMigration:selection.skippedMigration??[]},stage:stage.transferableStage??[],films:films.map(f=>[f.filmId,f.inputDigest,f.expected,f.fingerprintMode,f.reuse,digestOf(f.basis)]),...(pinnedStates?{recoveryStates:pinnedStates}:{})});
  const manifest={runId,protocol:RUN_PROTOCOL,keyScheme:KEY_SCHEME,contractVersion:RUNNER_CONTRACT,manifestHash,startedAt:iso(startedAtMs),size,trigger,invocation,recoveryRevision:obs0.recoveryRevision,providerRevision:obs0.providerRevision,...(pinnedStates?{recoveryStates:pinnedStates}:{}),lease:{epoch:held?held.epoch:null},cutoverGeneration:cut.generation,ending:selection.outcome,
   selection:{outcome:selection.outcome,...unknownEligibility,recovery:selection.recovery??[],ordinary:selection.ordinary??[],unclassifiedTail:selection.unclassifiedTail===true,unfilled:selection.unfilled??0,skippedMigration:selection.skippedMigration??[]},
   drained:selection.outcome==='exhausted'&&films.length===0&&!skipped.length,selectedIds:[...drain,...films].map(f=>f.filmId),drain,skipped,transferable:stage.transferable,transferableStage:stage.transferableStage??[],droppedStage:stage.dropped,films,profile:pins.profile,contract:{...pins.context,retryBudget:RETRY_BUDGET,keyScheme:KEY_SCHEME}};
  if(dryRun)return {ok:true,status:'dry_run',manifest,wrote:false};
  if(!films.length&&!drain.length)return {ok:true,status:'idle',reason:selection.outcome==='exhausted'?'no_ready_work':'nothing_selectable',ending:selection.outcome,...unknownEligibility,skipped,transferable:stage.transferable,wrote:tally.wrote};
  // the manifest first (create-only, under the lease), then the run record: a crash between the two is recovered by the next start of the same run from the stored manifest (above), never a run without a manifest
  try{await onFreshAux(authority,at=>writeManifest(db,at,runId,manifest,{guard:held,runRow:false,extra:[gate.aux]}));tally.wrote=true;}
  catch(error){
   if(error?.code==='prediction_aux_budget')return refuse('payload_too_large',String(error.detail||'manifest').slice(0,80),{wrote:tally.wrote});
   if(error?.code==='prediction_aux_conflict')return refuse('manifest_conflict',runId,{wrote:tally.wrote});
   throw error;
  }
  return await createRun({runId,manifest,held,trigger,cut,tally,replay:false,gate});
 }
 async function createRun({runId,manifest,held,trigger,cut,tally,replay,gate}){
  if(await readRun(runId))throw new Refusal('manifest_conflict','run_exists',{wrote:tally.wrote});   // a conflicting start never overwrites a running or settled row
  const run={runId,protocol:RUN_PROTOCOL,keyScheme:KEY_SCHEME,status:'running',trigger,createdAt:manifest.startedAt,manifestHash:manifest.manifestHash,selectedIds:manifest.selectedIds,results:{},failures:{},epoch:held.epoch,cutoverGeneration:cut.generation};
  const stored=await readManifest(db,runId);
  if(!stored||stored.manifestHash!==manifest.manifestHash)throw new Refusal('manifest_conflict','manifest_moved',{wrote:tally.wrote});
  const predecessor=await one('SELECT run_id AS id FROM prediction_run WHERE latest=1');
  const electPre=[['UPDATE prediction_domain_cas SET ok=(SELECT count(*)=0 FROM prediction_run WHERE run_id=?) WHERE id=1',[runId]],
   ['UPDATE prediction_domain_cas SET ok=(SELECT count(*)=1 FROM prediction_run_manifest WHERE run_id=? AND manifest_hash=?) WHERE id=1',[runId,manifest.manifestHash]],
   predecessor?['UPDATE prediction_domain_cas SET ok=(SELECT count(*)=1 FROM prediction_run WHERE latest=1 AND run_id=?) WHERE id=1',[predecessor.id]]:['UPDATE prediction_domain_cas SET ok=(SELECT count(*)=0 FROM prediction_run WHERE latest=1) WHERE id=1',[]]];
  try{await persistRun(run,{lease:held,gate,elect:true,extra:{pre:electPre}});}
  catch(error){if(error instanceof Refusal&&error.refusal==='run_changed')throw new Refusal('manifest_conflict','run_exists_or_predecessor_moved',{wrote:tally.wrote});throw error;}
  tally.wrote=true;
  return {ok:true,status:'started',replay,manifest,wrote:true};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ the run and request gate of hold, submit and complete
 async function openRun({runId,lease,allowTerminal=false}){
  const held=leaseOf(lease);
  if(!held||held.runId!==runId)throw new Refusal('invalid_input','lease');
  const problem=await leaseProblem(held);if(problem)throw new Refusal(problem.refusal,problem.detail);   // late call: typed refusal, zero writes
  const run=await readRun(runId);
  if(!run)throw new Refusal('run_not_found');
  if(run.recoveredByRunId)throw new Refusal('run_recovered',run.recoveredByRunId);
  if(!allowTerminal&&TERMINAL.has(run.status))throw new Refusal('run_finished',run.status);
  const state=await opened({pinned:run.cutoverGeneration});
  return {held,run,...state};
 }
 const requestProblem=items=>{
  if(!Array.isArray(items)||!items.length||items.length>SUBMIT_MAX_ITEMS)return 'item_count';
  let bytes;try{bytes=bytesOf(JSON.stringify(items));}catch{return 'unserializable';}
  return bytes>SUBMIT_MAX_BYTES?'body_bytes':null;
 };

 // ------------------------------------------------------------------------------------------------------------------------------ hold
 async function hold({runId,lease,items}){
  const {held,run,authority,gate}=await openRun({runId,lease});
  const bad=requestProblem(items);
  if(bad)return refuse(bad==='item_count'?'invalid_input':'payload_too_large',bad);
  const manifest=await readManifest(db,runId);
  if(!manifest)return refuse('run_not_found','manifest');
  if(manifestPinProblem(run,manifest))return refuse('manifest_conflict','run_pin');
  {const moved=await observationMoved(manifest,run);if(moved)return refuse('observation_moved',moved);}
  const results=[],stageItems=[],seenIds=new Set();
  for(const submitted of items){
   try{
    const entry=manifest.films.find(f=>f.filmId===submitted?.filmId);
    if(!entry){results.push({filmId:submitted?.filmId??null,status:'refused',refusal:'not_in_manifest'});continue;}
    if(seenIds.has(entry.filmId)||run.results?.[entry.filmId]||run.failures?.[entry.filmId]||run.pending?.[entry.filmId]){results.push({filmId:entry.filmId,status:'refused',refusal:'idempotency_collision',detail:'already_settled_or_repeated'});continue;}
    seenIds.add(entry.filmId);
    const prepared=prepareItem(submitted,entry,{profile:manifest.profile,context:manifest.contract,generatedAt:iso(now()),contracts,metadata:entry.modelMetadata});
    if(prepared.ok===false&&prepared.refusal){results.push({filmId:entry.filmId,status:'refused',refusal:prepared.refusal});continue;}
    if(prepared.ok===false){results.push({filmId:entry.filmId,status:'validation_failure',validation:prepared.failure.validation});continue;}   // a failure is not held: it is reported at submit
    stageItems.push({...prepared.item,origin:{runId},stagedAt:iso(now())});
   }catch{results.push({filmId:submitted?.filmId??null,status:'refused',refusal:'invalid_input'});}
  }
  let wrote=false;
  if(stageItems.length){
   const refused=new Map();
   try{
    await onFreshAux(authority,at=>mergeStage(db,at,({items:current})=>{
     refused.clear();
     const next=[...current];
     for(const item of stageItems){
      const at=next.findIndex(row=>row.filmId===item.filmId);
      if(at<0){next.push(item);continue;}
      if(next[at].itemDigest===item.itemDigest&&next[at].origin?.runId===runId)continue;                // an exact re-hold of the same item: nothing changes
      refused.set(item.filmId,next[at].origin?.runId===runId?'idempotency_collision':'stage_changed');   // a held row is never replaced by another digest
     }
     return {items:next};
    },{measure:item=>bytesOf(JSON.stringify(item)),guard:held,pre:[gate.aux,runOpenAux(runId)]}));
    wrote=true;
   }catch(error){
    const code=error?.detail||error?.code||error?.message;
    return refuse(/prediction_aux_budget|stage_items|stage_bytes/.test(String(code)+String(error?.code))?'stage_full':'stage_changed',String(code).slice(0,100),{results});
   }
   for(const item of stageItems)results.push(refused.has(item.filmId)?{filmId:item.filmId,status:'refused',refusal:refused.get(item.filmId)}:{filmId:item.filmId,status:'held',itemDigest:item.itemDigest});
  }
  return {ok:true,wrote,results};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ submit
 // Per-film isolation: one film's refusal, failure or exception never changes another's. `useHeld` drains ONLY the stage rows this run is authorized to settle: its own, and the transferable rows of a dead run whose
 // pins (input, expected pointer, profile and contract) still equal the manifest's. A film already settled by this run answers from its EXACT receipt (the content digest), never from the model-input digest alone.
 async function submit(args){const tally={wrote:false};try{return await submitBody(args,tally);}catch(error){if(error instanceof Refusal)error.extra={...error.extra,wrote:tally.wrote};throw error;}}
 async function submitBody({runId,lease,items=[],useHeld=false},tally){
  const opening=await openRun({runId,lease,allowTerminal:true}),{held,run,control,gate}=opening;
  let {authority}=opening;
  const drop=async item=>{await onFreshAux(authority,at=>dropStageRows(db,at,[tripleOf(item)],{guard:held,pre:[gate.aux,runOpenAux(runId)]}));tally.wrote=true;authority=await requireAuxD1(db,env);};
  const manifest=await readManifest(db,runId);
  if(!manifest)return refuse('run_not_found','manifest');
  if(manifestPinProblem(run,manifest))return refuse('manifest_conflict','run_pin');
  const terminal=TERMINAL.has(run.status);
  if(!terminal){const moved=await observationMoved(manifest,run);if(moved)return refuse('observation_moved',moved);}
  const results={},work=[],failures={},pendingFailures=[];
  if(useHeld){
   if(terminal)return refuse('run_finished',run.status);
   for(const item of await readFilmStage()){
    const entry=manifest.films.find(f=>f.filmId===item.filmId)??manifest.drain?.find(f=>f.filmId===item.filmId);
    const own=item.origin?.runId===runId,transferable=(manifest.transferableStage||[]).some(t=>t.filmId===item.filmId&&t.itemDigest===item.itemDigest&&t.heldByRunId===(item.origin?.runId??null));
    if(!entry||(!own&&!transferable))continue;                                                                // not this run's business: never touched, never reported
    if(run.failures?.[item.filmId]){results[item.filmId]={status:'refused',refusal:'idempotency_collision',detail:'failed_in_run'};continue;}   // a film this run recorded as failed is never committed from the stage
    if(entry.fingerprintMode!==item.fingerprintMode||canonicalJson(entry.reuse??null)!==canonicalJson(item.reuse??null)||canonicalJson(entry.basis)!==canonicalJson(item.basis)){results[item.filmId]={status:'refused',refusal:'unauthorized_stage'};continue;}
    if(!own&&(entry.inputDigest!==item.inputDigest||canonicalJson(entry.expected)!==canonicalJson(item.expected)||item.profile?.hash!==manifest.profile.hash||item.profile?.version!==manifest.profile.version||canonicalJson(item.context)!==canonicalJson({fingerprintSchemaVersion:manifest.contract.fingerprintSchemaVersion,fingerprintPromptVersion:manifest.contract.fingerprintPromptVersion,predictionPromptVersion:manifest.contract.predictionPromptVersion}))){results[item.filmId]={status:'refused',refusal:'unauthorized_stage'};continue;}
    work.push({item,staged:true});
   }
  }else{
   const bad=requestProblem(items);
   if(bad)return refuse(bad==='item_count'?'invalid_input':'payload_too_large',bad);
   const seen=new Map();for(const submitted of items)seen.set(submitted?.filmId,(seen.get(submitted?.filmId)||0)+1);
   for(const submitted of items){
    try{
     const entry=manifest.films.find(f=>f.filmId===submitted?.filmId);
     if(!entry){results[submitted?.filmId??'?']={status:'refused',refusal:'not_in_manifest'};continue;}
     if(seen.get(entry.filmId)>1||results[entry.filmId]||work.some(w=>w.item.filmId===entry.filmId)||failures[entry.filmId]){results[entry.filmId]={status:'refused',refusal:'duplicate_in_request'};continue;}
     const prepared=prepareItem(submitted,entry,{profile:manifest.profile,context:manifest.contract,generatedAt:iso(now()),contracts,metadata:entry.modelMetadata});
     const receipt=run.results?.[entry.filmId],failed=run.failures?.[entry.filmId];
     if(prepared.ok===false&&prepared.refusal){results[entry.filmId]={status:'refused',refusal:prepared.refusal,detail:prepared.detail};continue;}
     const digest=prepared.ok===false?prepared.failure.itemDigest:prepared.item.itemDigest;
     if(receipt||failed){                                                                                      // a film this run already settled: only the identical content is a replay; anything else is a conflict
      const recorded=receipt||failed;
      results[entry.filmId]=recorded.itemDigest===digest?(receipt?{status:'already_current',versionId:receipt.versionId,inputDigest:receipt.inputDigest,replay:true,settledAs:receipt.kind}:{status:'validation_failure',validation:failed.validation,replay:true}):{status:'refused',refusal:'idempotency_collision',detail:'conflicting_item_digest'};
      continue;
     }
     if(terminal){results[entry.filmId]={status:'refused',refusal:'run_finished',detail:run.status};continue;}
     if(prepared.ok===false){pendingFailures.push({entry,failure:prepared.failure});continue;}   // persisted only after the live input, owner, pointer and eligibility checks below
     work.push({item:prepared.item,staged:false});
    }catch{results[submitted?.filmId??'?']={status:'refused',refusal:'invalid_input'};}
   }
  }
  // held rows: a row the run already settled is a replay (the same digest) or its stage row is dropped, never committed twice
  for(const w of [...work]){
   const receipt=run.results?.[w.item.filmId];
   if(receipt){results[w.item.filmId]=receipt.itemDigest===w.item.itemDigest?{status:'already_current',versionId:receipt.versionId,inputDigest:receipt.inputDigest,replay:true,settledAs:receipt.kind}:{status:'refused',refusal:'idempotency_collision',detail:'conflicting_item_digest'};work.splice(work.indexOf(w),1);}
  }
  if(terminal&&!work.length&&!Object.keys(failures).length)return {ok:true,wrote:false,results,replay:true};   // a safe terminal replay is read-only
  const filmIds=[...work.map(w=>w.item.filmId),...pendingFailures.map(f=>f.entry.filmId)],inputs=filmIds.length?await readInputs(filmIds):new Map(),pointers=filmIds.length?await repository.readCurrent(filmIds):{};
  const contextNow={now:now(),profileHash:manifest.profile.hash,profileVersion:manifest.profile.version,fingerprintSchemaVersion:manifest.contract.fingerprintSchemaVersion,fingerprintPromptVersion:manifest.contract.fingerprintPromptVersion,predictionPromptVersion:manifest.contract.predictionPromptVersion};
  const inspected=filmIds.length?new Map((await planner.inspect(filmIds,contextNow)).map(r=>[r.filmId,r])):new Map();
  const gateOf={condition:gate.condition,binds:gate.binds};
  // a validation failure consumes a retry attempt only when the film is still the film it was prepared for: a stale, retired, moved or ineligible film is reported and records nothing
  const candidateFailures={};
  // AIR-1294: the per-Film checks below only read. They run concurrently, so reads of the same turn travel as one D1 batch and the call costs round trips by the depth of one Film's chain, not by the number of Films.
  // The outcomes are then applied in request order, and every write (the drop of a stage row) stays sequential.
  const failureProblems=await inOrder(pendingFailures,({entry})=>pinProblem({filmId:entry.filmId,inputDigest:entry.inputDigest,basis:entry.basis,expected:entry.expected},inputs.get(entry.filmId),pointers[entry.filmId]));
  for(const [at,{entry,failure}] of pendingFailures.entries()){
   const id=entry.filmId,problem=failureProblems[at],view=inspected.get(id);
   if(problem){results[id]={status:problem==='unavailable'||problem==='input_unavailable'?'input_unavailable':problem,inputDigest:entry.inputDigest};continue;}
   if(!view||view.eligible!==true||view.modelInputReady!==true){results[id]={status:'refused',refusal:'not_eligible',inputDigest:entry.inputDigest};continue;}
   candidateFailures[id]={kind:failure.kind,itemDigest:failure.itemDigest,inputDigest:entry.inputDigest,expected:entry.expected,failedAt:iso(now()),validation:failure.validation,healed:false};
  }
  // ---- prepare: every item is re-pinned against the live input, owner, pointer, eligibility, authorized reuse and the current compatibility verdict BEFORE anything is recorded
  const prepared=[];
  const unavailable=(item,error)=>({status:'refused',refusal:'unavailable',detail:String(error?.code||error?.message||error).slice(0,100),inputDigest:item.inputDigest});   // per-film exception isolation
  // one Film's verdict: {result} to report, {drop} for a held row that can never pass, {prepared} for the commit phase
  const judge=async({item,staged})=>{
   const id=item.filmId;
   try{
    const pointer=pointers[id];
    // a replay after a lost response: the pointer names a version THIS run committed for exactly this content (payload.runId, the same version id rebuilt from the stored generatedAt)
    let replayOf=null,generatedAt=item.generatedAt;
    if(pointer?.state==='present'&&pointer.versionId!==item.expected.versionId){
     const stored=await readRepository.readVersion(id,pointer.versionId);
     if(stored.state==='present'&&stored.payload.runId===runId){
      generatedAt=stored.payload.generatedAt;
      const rebuilt=buildCommit(item,{runId,trigger:run.trigger||'manual',generatedAt});
      if(rebuilt.version.versionId===pointer.versionId&&(stored.assessment===null?rebuilt.assessment===null:rebuilt.assessment!==null&&canonicalJson(stored.assessment)===canonicalJson(JSON.parse(rebuilt.assessment))))replayOf=pointer;
      else return {result:{status:'refused',refusal:'idempotency_collision',detail:'stored_version_differs',inputDigest:item.inputDigest}};
     }
    }
    if(!replayOf&&item.reuse){
     // the exact reuse is re-proven now: the authorized stored occurrence AND the current ADR 0035 verdict for this film and context
     const generation=await readRepository.readGeneration(id,item.reuse.eventId);
     let verdict=null;try{verdict=await compat({filmId:id,pointer,record:inputs.get(id),context:contextNow,profile:manifest.profile});}catch{verdict=null;}
     if(generation.state!=='present'||generation.invalidated!==false||generation.row.fingerprint_hash!==item.reuse.hash||!(item.reuse.eventId===pointer?.boundGenerationId||item.reuse.eventId===pointer?.currentGenerationId)||verdict?.verdict!=='reuse'||verdict.eventId!==item.reuse.eventId||verdict.hash!==item.reuse.hash){const weak=verdict?.reason==='weak_fingerprint';
     // a held row over a thin fingerprint would never pass: it is dropped, so the planner can select the Film again
     return {result:{status:'stale_input',inputDigest:item.inputDigest,detail:weak?'reuse_weak':'reuse_moved'},drop:weak&&staged};}
    }
    const pinned=replayOf?null:await pinProblem(item,inputs.get(id),pointer);
    if(pinned)return {result:{status:pinned==='unavailable'?'refused':pinned,...(pinned==='unavailable'?{refusal:'unavailable'}:{}),inputDigest:item.inputDigest},drop:staged&&['stale_input','stale_owner','pointer_moved'].includes(pinned)};
    const view=inspected.get(id);
    if(!replayOf&&(!view||view.eligible!==true||view.modelInputReady!==true))return {result:{status:'refused',refusal:'not_eligible',inputDigest:item.inputDigest}};
    const built=buildCommit(item,{runId,trigger:run.trigger||'manual',generatedAt});
    return {prepared:{item,staged,id,replayOf,built,kind:item.expected.state==='present'?'recalculated':'created'}};
   }catch(error){
    if(error instanceof Refusal)throw error;
    return {result:unavailable(item,error)};
   }
  };
  const verdicts=await inOrder(work,judge);
  for(const [at,{item}] of work.entries()){
   const verdict=verdicts[at];
   if(verdict.result)results[item.filmId]=verdict.result;
   if(verdict.prepared)prepared.push(verdict.prepared);
   if(!verdict.drop)continue;
   try{await drop(item);}catch(error){if(error instanceof Refusal)throw error;results[item.filmId]=unavailable(item,error);}
  }
  if(!prepared.length&&!Object.keys(candidateFailures).length){
   if(Object.keys(results).length||!terminal)return {ok:true,wrote:tally.wrote,results};
  }
  // ---- A: the durable settlement intents and failures, in ONE run write under the revision compare-and-set. A success and a failure of the same Film are mutually exclusive here (whichever write lands first moves the
  // revision; the other re-reads, sees it and refuses), so no Film is ever settled twice, and the original attempt outcome is preserved.
  let latest=null,streakStart=0,streakOrder=[],streakFailures={};
  for(let attempt=0;attempt<4;attempt++){
   const fresh=await readRun(runId);
   if(!fresh||fresh.recoveredByRunId||fresh.status!=='running'){
    const why=!fresh?'run_not_found':fresh.recoveredByRunId?'run_recovered':'run_finished';
    for(const entry of prepared)if(!results[entry.id])results[entry.id]={status:'refused',refusal:why,inputDigest:entry.item.inputDigest};
    for(const id of Object.keys(candidateFailures))results[id]={status:'refused',refusal:why};
    return {ok:false,refusal:why,detail:'lost_during_submit',results,wrote:tally.wrote};
   }
   const conflict=(id,digest,asFailure)=>{
    const settled=fresh.results?.[id],failed=fresh.failures?.[id],inflight=fresh.pending?.[id];
    if(settled)return settled.itemDigest===digest&&!asFailure?{status:'already_current',versionId:settled.versionId,inputDigest:settled.inputDigest,replay:true,settledAs:settled.kind}:{status:'refused',refusal:'idempotency_collision',detail:'settled_concurrently'};
    if(failed)return failed.itemDigest===digest&&asFailure?{status:'validation_failure',validation:failed.validation,replay:true}:{status:'refused',refusal:'idempotency_collision',detail:'failed_concurrently'};
    if(inflight)return {status:'refused',refusal:'settlement_in_flight',detail:'pending_intent'};
    return null;
   };
   const intents={},failures={};
   const promoted={};
   for(const entry of [...prepared]){
    // the SAME item already has a durable intent: it is never overwritten (its version id and issue time stay). If its version exists (a lost response) the intent is promoted to its exact receipt; otherwise it is in flight.
    const prior=fresh.pending?.[entry.id];
    if(prior&&prior.itemDigest===entry.item.itemDigest&&!fresh.results?.[entry.id]&&!fresh.failures?.[entry.id]){
     const rows=text(prior.versionId)?await repository.readVersionPairs([[entry.id,prior.versionId]]):[];
     if(rows.some(row=>row.run_id===runId)){
      promoted[entry.id]={kind:prior.kind,status:'created',versionId:prior.versionId,inputDigest:prior.inputDigest,itemDigest:prior.itemDigest,generatedAt:prior.generatedAt};
      results[entry.id]={status:'already_current',settledAs:prior.kind,versionId:prior.versionId,inputDigest:prior.inputDigest,replay:true};
      prepared.splice(prepared.indexOf(entry),1);continue;
     }
    }
    const blocked=conflict(entry.id,entry.item.itemDigest,false);
    if(blocked){results[entry.id]=blocked;prepared.splice(prepared.indexOf(entry),1);continue;}
    intents[entry.id]={itemDigest:entry.item.itemDigest,inputDigest:entry.item.inputDigest,versionId:entry.replayOf?entry.replayOf.versionId:entry.built.version.versionId,kind:entry.kind,generatedAt:entry.built.version.generatedAt,replay:Boolean(entry.replayOf)};
   }
   for(const [id,failure] of Object.entries(candidateFailures)){
    const blocked=conflict(id,failure.itemDigest,true);
    if(blocked){results[id]=blocked;delete candidateFailures[id];continue;}
    failures[id]=failure;results[id]={status:'validation_failure',validation:failure.validation};
   }
   // the format-failure streak of the run, in request order (decided on the fresh record, so it travels with the run's revision compare-and-set). Past the limit nothing of the run is taken any more.
   const order=useHeld?work.map(w=>w.item.filmId):items.map(item=>item?.filmId);
   streakStart=fresh.formatFailureStreak||0;streakOrder=order;streakFailures=failures;   // only the failures THIS call records: a replayed one was counted when it was recorded
   const storm=formatStreak(streakStart,order,failures,intents);
   for(const id of fresh.systemicStopReason?order:storm.at<0?[]:order.slice(storm.at+1)){
    if(!intents[id]&&!failures[id])continue;
    delete intents[id];delete failures[id];results[id]={status:'blocked',reason:'format_error_storm'};
    const at=prepared.findIndex(entry=>entry.id===id);if(at>=0)prepared.splice(at,1);
   }
   if(!Object.keys(intents).length&&!Object.keys(failures).length&&!Object.keys(promoted).length){return {ok:true,wrote:tally.wrote,results};}
   const pendingNow={...(fresh.pending||{}),...intents};for(const id of Object.keys(promoted))delete pendingNow[id];
   const merged={...fresh,pending:pendingNow,results:{...(fresh.results||{}),...promoted},failures:{...(fresh.failures||{}),...failures}};
   if(!Object.keys(merged.pending).length)delete merged.pending;
   if(!fresh.systemicStopReason){merged.formatFailureStreak=storm.streak;if(storm.at>=0)merged.systemicStopReason='format_error_storm';}
   if(Object.values(merged.failures).some(f=>f.healed!==true))merged.retryHeal='pending';
   try{latest=await persistRun(merged,{lease:held,gate,expectRevision:fresh.revision??null});tally.wrote=true;break;}
   catch(error){
    if(error instanceof Refusal&&error.refusal==='run_changed'&&attempt<3)continue;
    if(error instanceof Refusal){
     for(const entry of prepared)if(!results[entry.id])results[entry.id]={status:'refused',refusal:error.refusal,inputDigest:entry.item.inputDigest};
     for(const id of Object.keys(failures))results[id]={status:'refused',refusal:error.refusal};
     return {ok:false,refusal:error.refusal,detail:error.detail,results,wrote:tally.wrote};
    }
    throw error;
   }
  }
  if(!latest)return {ok:false,refusal:'run_changed',detail:'settlement_raced',results,wrote:tally.wrote};
  // ---- B: the Film commits (each in its own guarded batch, with the run-open and marker guards)
  const baseFence=()=>({control,lease:held,authority:{generation:authority.generation},gate:gateOf});
  // a direct submit settles the held row of its Film too: the commit and the delete of that exact row are one batch
  const heldRows=new Map(prepared.some(entry=>!entry.staged)?(await readFilmStage()).map(item=>[item.filmId,item]):[]);
  const receipts={},aborted=new Set();
  let fenceLost=null;
  for(const entry of prepared){
   const {item,staged,id,replayOf,built,kind}=entry;
   if(fenceLost){results[id]={status:'not_attempted',reason:fenceLost};aborted.add(id);continue;}
   if(replayOf){
    receipts[id]={kind,status:'created',versionId:replayOf.versionId,inputDigest:item.inputDigest,itemDigest:item.itemDigest,generatedAt:built.version.generatedAt};
    results[id]={status:'already_current',settledAs:kind,versionId:replayOf.versionId,inputDigest:item.inputDigest,replay:true};
    continue;
   }
   try{
    const fence={...baseFence(),runOpen:{runId,intent:{filmId:id,versionId:built.version.versionId}}};
    const row=staged?item:heldRows.get(id);
    const out=await onFreshFence(fence,at=>repository.commitVersion({filmId:id,expected:item.expected,version:built.version,generation:built.generation??undefined,generationRef:built.generation?undefined:item.reuse.eventId,
     basis:item.basis,generationBasis:built.generation?item.basis:null,assessment:built.assessment,fence:at,stage:row?{authority:at.authority,itemDigest:row.itemDigest,heldByRunId:row.origin?.runId??null}:null}));
    if(out.ok){
     tally.wrote=tally.wrote||out.wrote===true;
     const settled=out.wrote?kind:'already_current';
     receipts[id]={kind:out.wrote?kind:kind,status:'created',versionId:out.versionId,inputDigest:item.inputDigest,itemDigest:item.itemDigest,generatedAt:built.version.generatedAt};
     results[id]={status:out.wrote?'created':'already_current',settledAs:settled,versionId:out.versionId,inputDigest:item.inputDigest,...(!out.wrote?{replay:true}:{})};
     if(row&&!out.wrote&&!staged)await drop(row);
     if(staged&&!out.wrote)await drop(item);
    }else if(out.refusal==='fence_lost'||out.refusal==='fence_required'){
     const late=await leaseProblem(held),closed=late?null:await readRun(runId);
     fenceLost=late?late.refusal:(closed&&closed.status!=='running'?'run_finished':'lease_lost');
     results[id]={status:'refused',refusal:fenceLost,detail:late?late.detail:out.detail};aborted.add(id);
    }else{
     results[id]={status:'refused',refusal:out.refusal,detail:out.detail,inputDigest:item.inputDigest};
     if(out.refusal==='unavailable')results[id].outcome='unknown';else aborted.add(id);   // an unknown batch outcome keeps its durable intent: reconcile verifies the version row
     if(staged&&['pointer_moved','stale_owner'].includes(out.refusal))await drop(item);
    }
   }catch(error){
    if(error instanceof Refusal)throw error;
    results[id]={status:'refused',refusal:'unavailable',detail:String(error?.code||error?.message||error).slice(0,100),inputDigest:item.inputDigest,outcome:'unknown'};   // per-film exception isolation; the commit may have landed, so the intent stays
   }
  }
  // ---- C: the receipts replace the intents (a refused or aborted commit just drops its intent). A failed receipt write is not an error of the settlement: the intents stay and reconcile promotes them.
  const settledIds=new Set(Object.keys(receipts)),dropIds=new Set([...aborted]);
  let retryHeal;
  if(settledIds.size||dropIds.size||latest.retryHeal==='pending'){
   const pendingNext={...(latest.pending||{})};for(const id of [...settledIds,...dropIds])delete pendingNext[id];
   const next={...latest,results:{...(latest.results||{}),...receipts},pending:pendingNext};
   if(!Object.keys(next.pending).length)delete next.pending;
   // a commit that was refused issued nothing: it does not reset the streak
   if(next.systemicStopReason!=='format_error_storm'){const storm=formatStreak(streakStart,streakOrder,streakFailures,receipts);next.formatFailureStreak=storm.streak;if(storm.at>=0)next.systemicStopReason='format_error_storm';}
   try{latest=await persistRun(next,{lease:held,gate,expectRevision:latest.revision});tally.wrote=true;}
   catch(error){if(!(error instanceof Refusal))throw error;return {ok:!fenceLost,...(fenceLost?{refusal:fenceLost,detail:'lost_during_submit'}:{}),wrote:tally.wrote,results,receiptsDeferred:true,...(latest.retryHeal==='pending'?{retryHeal:'pending'}:{})};}
  }
  if(latest.retryHeal==='pending'){
   const healed=await healRetries(latest,{fence:baseFence()});
   if(healed.wrote)tally.wrote=true;
   const cleared={...latest,failures:healed.failures};
   if(healed.complete)delete cleared.retryHeal;
   try{await persistRun(cleared,{lease:held,gate,expectRevision:latest.revision});tally.wrote=true;retryHeal=healed.complete?undefined:'pending';}
   catch(error){if(!(error instanceof Refusal))throw error;retryHeal='pending';}
  }
  if(fenceLost&&!Object.values(results).some(r=>r.status==='created'||r.status==='already_current'))return {ok:false,refusal:fenceLost,detail:'lost_during_submit',results,wrote:tally.wrote};
  return {ok:!fenceLost,...(fenceLost?{refusal:fenceLost,detail:'lost_during_submit'}:{}),wrote:tally.wrote,results,...(retryHeal?{retryHeal}:{})};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ settle (complete)
 // One terminal transition: the run record and its Event outbox identity commit in the SAME batch (the existing run writer with the composed outbox row), under the lease, the revision compare-and-set and the guard that no
 // successor recovered the run. Every outstanding failure is confirmed first. A repeat answers the stored terminal state and writes nothing.

 async function complete(args){const tally={wrote:false};try{return await completeBody(args,tally);}catch(error){if(error instanceof Refusal)error.extra={...error.extra,wrote:tally.wrote};throw error;}}
 async function completeBody({runId,lease,reason=null},tally){
  const held=leaseOf(lease);
  if(!held||held.runId!==runId)return refuse('invalid_input','lease');
  const stored=await readRun(runId);
  if(!stored)return refuse('run_not_found');
  if(stored.recoveredByRunId)return refuse('run_recovered',stored.recoveredByRunId);
  if(TERMINAL.has(stored.status)){const row=await readOutboxRow(db,outboxKey('stop',runId));return {ok:true,replay:true,status:stored.status,event:row?.state??null,wrote:false};}
  const problem=await leaseProblem(held);if(problem)return problem;
  const {authority,control,gate}=await opened({pinned:stored.cutoverGeneration});
  const fence={control,lease:held,authority:{generation:authority.generation},gate:{condition:gate.condition,binds:gate.binds}};
  const manifest=await readManifest(db,runId);
  for(let attempt=0;attempt<3;attempt++){
   const run=await readRun(runId);
   if(!run||run.recoveredByRunId)return refuse(run?'run_recovered':'run_not_found',run?.recoveredByRunId);
   if(TERMINAL.has(run.status))return {ok:true,replay:true,status:run.status,wrote:tally.wrote};
   if(manifest&&manifestPinProblem(run,manifest))return refuse('manifest_conflict','run_pin',{wrote:tally.wrote});   // identity BEFORE any heal or run write, on each fresh revision
   if(Object.keys(run.pending||{}).length&&!manifest)return refuse('run_not_found','manifest',{wrote:tally.wrote});
   let current=run;
   if(run.retryHeal==='pending'||Object.values(run.failures||{}).some(f=>f.healed!==true)){
    const healed=await healRetries(run,{fence});
    if(healed.wrote)tally.wrote=true;
    if(!healed.complete)return refuse('retry_heal_pending','retries',{pendingRunId:runId,wrote:tally.wrote});
    const cleared={...run,failures:healed.failures};delete cleared.retryHeal;
    try{current=await persistRun(cleared,{lease:held,gate,expectRevision:run.revision??null});tally.wrote=true;}
    catch(error){if(error instanceof Refusal&&error.refusal==='run_changed')continue;throw error;}
   }
   const rec=await reconcile(current,manifest);               // a committed Film whose receipt was lost is counted before the terminal Event, and a commit that lands after this read fails the count guard below
   current={...current,results:rec.results};delete current.pending;
   // a held Film this run could not commit was never asked of the model: it leaves the run's selection (it stays held, and in `manifest.drain` for `reconcile`), so it neither counts as pending nor as checked
   const uncommitted=new Set((manifest?.drain??[]).map(f=>f.filmId).filter(id=>!current.results[id]&&!current.failures[id]));
   current={...current,selectedIds:current.selectedIds.filter(id=>!uncommitted.has(id))};
   const pending=current.selectedIds.filter(id=>!current.results[id]&&!current.failures[id]);
   const stop=reason||current.systemicStopReason||null;
   const status=stop||pending.length?'partial':'complete',stopReason=stop||(pending.length?'selected_not_settled':'batch_complete');
   const closed={...current,status,stopReason,completedAt:iso(now())};
   let terminal;
   try{await onFreshAux(authority,async at=>{
    terminal=await terminalExtra(closed,{status,stopReason,authority:at,pre:rec.guard?[rec.guard]:[]});
    await persistRun(closed,{lease:held,gate,expectRevision:current.revision??null,extra:terminal.extra});
   });}
   catch(error){if(error instanceof Refusal&&error.refusal==='run_changed')continue;throw error;}   // a submit raced the close: re-read and settle again
   return {ok:true,replay:false,status,stopReason,event:terminal.event?'pending':null,wrote:true};
  }
  return refuse('run_changed','complete_raced',{wrote:tally.wrote});
 }

 // A marker that is not open (the film_id marker, the auxiliary state closed or r2, a missing table) and every typed refusal raised inside are answered as typed refusals, never a half-served call.
 const typed=fn=>async(...args)=>{
  try{return await fn(...args);}
  catch(error){
   if(error instanceof Refusal)return refuse(error.refusal,error.detail,error.extra);
   if(error instanceof RunnerError||/^prediction_(aux|domain)_/.test(String(error?.code||'')))return refuse('unavailable',String(error.code||error.message).slice(0,100));
   throw error;
  }
 };
 return {start:typed(start),hold:typed(hold),submit:typed(submit),complete:typed(complete),pinProblem,leaseProblem,readRun};
}
