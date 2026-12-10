// AIR-886 (ADR 0245 node P6): the DORMANT runner and submit contract on canonical film.id (decisions 7, 8, 10, 14, 15, 16).
//
// It composes what exists and owns no new authority: the relational repository of P2 (every Film write is ONE guarded batch with the lease, epoch, gate, owner, redirect and pointer compare-and-set), the computed
// selection planner of P5 (injected: it selects, it never writes), the canonical material-input adapter of P3, the existing aux builders (held stage, persisted manifest, Event outbox) and the lease, migration-control
// and marker guards of the legacy writers. It adds no queue, no second fence, no second control system and no lane. Nothing in the Worker or the scripts imports it (asserted); the legacy runner keeps serving.
//
// What it does: `start` (previous-run recovery, computed selection, canonical input pin, pinned manifest), `hold` (digest-fenced transferable stage), `submit` (per-film isolation, commit-time re-pin and compare-and-set,
// idempotent replay, durable failure before retry), `complete` (single terminal Event). A late call after the lease, the epoch, the gate or the run itself was lost answers a typed refusal and writes nothing.
// Not here: the lease acquisition (the existing lease writer issues the lease the caller passes in), the model, the profile authority, the legacy reader/writers' retirement (P12), the marker and cutover (P11).
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {assertBatchInput,compareBasis,persistedBasisOf} from './prediction-model-input.js';
import {expectedFromOutcome,fingerprintIdentityOf,versionIdOf} from './film-prediction-repository.js';
import {leaseGuardStatement} from './prediction-d1.js';
import {writerGuardStatement} from './prediction-migration-control.js';
import {dropStageRows,mergeStage,outboxAdmission,outboxKey,readManifest,readStage,requireAuxD1,writeManifest} from './prediction-aux-d1.js';

export const RUNNER_CONTRACT=1;
export const RUN_PROTOCOL='batch_v2';          // the existing run protocol the aux builders' run guard names; the key scheme below is what distinguishes the film.id runner
export const KEY_SCHEME='film_id';
export const RETRY_BUDGET=10;                   // ADR 0152, unchanged (the planner holds the same value; asserted equal by the test)
export const RETRY_BASE_MS=3600000;             // retry growth of the legacy `mergeRetryRecord`: failedAt + min(6 h, 1 h * 2^(attempts-1))
export const RETRY_CAP_MS=6*3600000;
export const RETRYABLE_KINDS=Object.freeze(['parse_error','validation_error','validation_failure']);
export const RUN_ID=/^[A-Za-z0-9_-]{1,100}$/;
export const REFUSALS=Object.freeze(['invalid_input','lease_lost','gate_lost','run_not_found','run_finished','run_recovered','run_exists_without_manifest','retry_heal_pending','selection_unknown','not_in_manifest',
 'input_digest_mismatch','idempotency_collision','stale_input','input_unavailable','stale_owner','pointer_moved','validation_failure','stage_full','stage_changed','payload_too_large','unavailable']);

const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONFIDENCE=['low','medium','high'];
const encoder=new TextEncoder();
const text=value=>typeof value==='string'&&value.length>0;
const integer=(value,min=0)=>Number.isInteger(value)&&value>=min;
const iso=ms=>new Date(ms).toISOString();
const digestOf=value=>sha256Hex(canonicalJson(value));
const bytesOf=value=>encoder.encode(value).length;
const refuse=(refusal,detail,extra)=>({ok:false,refusal,detail:detail??null,wrote:false,...(extra||{})});
const TERMINAL=new Set(['complete','partial','stopped']);
const journalKeyOf=event=>'events/items/'+String(9999999999999-Date.parse(event.at)).padStart(13,'0')+'-'+event.id+'.json';   // the shape `removalEventKey` gives an Event of the legacy runner

export class RunnerError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='RunnerError';this.code=code;}}

// The backoff of one failed attempt (legacy `mergeRetryRecord`): never earlier than the stored `retryAt`.
export const retryAtOf=({failedAtMs,attempts,previousRetryAtMs=0})=>Math.max(previousRetryAtMs||0,failedAtMs+Math.min(RETRY_CAP_MS,RETRY_BASE_MS*2**(attempts-1)));

// ---- validation of one submitted film (decision 8: "prepare"). The model supplies the model fields; the Worker stamps the rest from the PINNED manifest, never from the caller. -------------------------------------------
// Returns {ok:true,item} (the held/commit form) or {ok:false,failure:{kind:'validation_failure',reasons}} (a per-film retryable failure) or a caller error refusal.
export function prepareItem(submitted,entry,{profile,context,generatedAt}){
 if(!submitted||typeof submitted!=='object'||Array.isArray(submitted))return refuse('invalid_input','item');
 if(submitted.filmId!==entry.filmId)return refuse('not_in_manifest',String(submitted.filmId));
 if(submitted.inputDigest!==entry.inputDigest)return refuse('input_digest_mismatch',entry.filmId);
 const reasons=[],p=submitted.prediction;
 if(!p||typeof p!=='object'||Array.isArray(p))reasons.push('prediction');
 else{
  if(!(typeof p.predictedRating==='number'&&p.predictedRating>=0.5&&p.predictedRating<=5&&p.predictedRating*2===Math.round(p.predictedRating*2)))reasons.push('predictedRating');
  if(!(typeof p.probability4Plus==='number'&&p.probability4Plus>=0&&p.probability4Plus<=1))reasons.push('probability4Plus');
  if(!CONFIDENCE.includes(p.confidence))reasons.push('confidence');
  if(p.matchSignals!==undefined&&!Array.isArray(p.matchSignals))reasons.push('matchSignals');
  if(p.mainRisk!==undefined&&typeof p.mainRisk!=='string')reasons.push('mainRisk');
  if(p.moodLabels!==undefined&&!Array.isArray(p.moodLabels))reasons.push('moodLabels');
 }
 let fingerprint=null;
 if(entry.fingerprintMode==='generate'){
  const body=submitted.fingerprint;
  if(!body||typeof body!=='object'||Array.isArray(body))reasons.push('fingerprint');
  else{
   try{
    const identity=fingerprintIdentityOf(body);
    if(identity.featuresJson.length>12000)reasons.push('fingerprint_size');
    else if(body.fingerprintSchemaVersion!==context.fingerprintSchemaVersion)reasons.push('fingerprint_schema');
    else fingerprint={...identity,schemaVersion:body.fingerprintSchemaVersion};
   }catch{reasons.push('fingerprint');}
  }
 }else if(submitted.fingerprint!==undefined&&submitted.fingerprint!==null)reasons.push('fingerprint_not_expected');
 let assessment=null;
 if(submitted.assessment!=null){
  try{assessment=typeof submitted.assessment==='string'?submitted.assessment:JSON.stringify(submitted.assessment);JSON.parse(assessment);if(bytesOf(assessment)<2||bytesOf(assessment)>3000)throw new Error('size');}
  catch{reasons.push('assessment');assessment=null;}
 }
 if(reasons.length)return {ok:false,failure:{kind:'validation_failure',reasons}};
 const prediction={predictedRating:p.predictedRating,probability4Plus:p.probability4Plus,confidence:p.confidence,
  ...(p.matchSignals!==undefined?{matchSignals:p.matchSignals}:{}),...(p.mainRisk!==undefined?{mainRisk:p.mainRisk}:{}),...(p.moodLabels!==undefined?{moodLabels:p.moodLabels}:{})};
 const body={prediction,fingerprint:fingerprint?{featuresJson:fingerprint.featuresJson,fingerprintHash:fingerprint.fingerprintHash,contentSha256:fingerprint.contentSha256,schemaVersion:fingerprint.schemaVersion}:null,assessment};
 return {ok:true,item:{filmId:entry.filmId,itemDigest:digestOf({filmId:entry.filmId,inputDigest:entry.inputDigest,body}),inputDigest:entry.inputDigest,expected:entry.expected,basis:entry.basis,fingerprintMode:entry.fingerprintMode,
  reuse:entry.fingerprintMode==='reuse'?entry.reuse:null,generatedAt,profile,context:{fingerprintSchemaVersion:context.fingerprintSchemaVersion,fingerprintPromptVersion:context.fingerprintPromptVersion,predictionPromptVersion:context.predictionPromptVersion},body}};
}

// The version and generation rows one prepared item commits. Worker-generated fields come from the item's pins (what the model actually saw), the run and the pinned binding; the payload is canonical, so the version id is deterministic
// and a replay after a lost response rebuilds exactly the same rows (generatedAt is part of the pinned item, never the clock of the retry).
function buildCommit(item,{runId,trigger}){
 const {prediction,fingerprint,assessment}=item.body,boundHash=item.reuse?item.reuse.hash:fingerprint.fingerprintHash,boundSchema=item.reuse?item.reuse.schema:fingerprint.schemaVersion,payload={filmId:item.filmId,...prediction,tasteProfileVersion:item.profile.version,tasteProfileHash:item.profile.hash,fingerprintHash:boundHash,fingerprintSchemaVersion:boundSchema,
  fingerprintPromptVersion:item.context.fingerprintPromptVersion,predictionPromptVersion:item.context.predictionPromptVersion,runId,trigger,generatedAt:item.generatedAt};
 const version={versionId:versionIdOf(payload),payloadJson:canonicalJson(payload),predictedRating:prediction.predictedRating,probability4Plus:prediction.probability4Plus,confidence:prediction.confidence,profileVersion:item.profile.version,profileHash:item.profile.hash,
  predictionPromptVersion:item.context.predictionPromptVersion,runId,generatedAt:item.generatedAt};
 const generation=fingerprint?{runId,inputDigest:item.inputDigest,discriminator:0,fingerprintHash:fingerprint.fingerprintHash,featuresJson:fingerprint.featuresJson,contentSha256:fingerprint.contentSha256,schemaVersion:fingerprint.schemaVersion,promptVersion:item.context.fingerprintPromptVersion,produced:'generated',generatedAt:item.generatedAt}:null;
 return {version,generation,assessment};
}

// ---- the runner ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
export function createFilmPredictionRunner({db,repository,planner,readInputs,observe=null,now=()=>Date.now(),fingerprintModeOf=()=>'generate'}){
 if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw new RunnerError('d1_binding_required');
 if(!repository||typeof repository.commitVersion!=='function'||typeof repository.saveRetry!=='function'||typeof repository.readCurrent!=='function')throw new RunnerError('repository_required');
 if(!planner||typeof planner.select!=='function')throw new RunnerError('planner_required');
 if(typeof readInputs!=='function')throw new RunnerError('input_reader_required');
 const env={DB:db,PREDICTION_DB_REQUIRED:'on'};
 const seen=observe||(async()=>{const authority=await requireAuxD1(db,env);return {authority,control:{journalActive:authority.journalActive===true}};});
 const one=async(sql,params=[])=>(await db.prepare(sql).bind(...params).first())??null;
 const leaseOf=lease=>lease&&text(lease.runId)&&integer(lease.epoch)&&text(lease.token)?{runId:lease.runId,epoch:lease.epoch,token:lease.token}:null;

 // The lease the caller holds is compared with the stored runner lease BEFORE any write: a late call answers lease_lost (run, epoch or expiry) or gate_lost (the submit gate moved) and writes nothing. The
 // repository and every aux write then carry the same compare-and-set inside their own batch, which is what makes the check unbypassable; this read only gives the typed answer.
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
 // ---- the run record (the existing `prediction_run` family, film-id scheme). A write is one batch: the control row open, the lease fence, the CAS on the record's revision, the record.
 async function readRun(runId){
  const row=await one('SELECT document_json AS doc FROM prediction_run WHERE run_id=?',[runId]);
  return row?JSON.parse(row.doc):null;
 }
 const UPSERT='INSERT INTO prediction_run (run_id,latest,updated_at,document_json) VALUES (?,0,?,?) ON CONFLICT(run_id) DO UPDATE SET updated_at=excluded.updated_at, document_json=excluded.document_json';
 function runStatements(run,{control,lease=null,expectRevision=null,pre=[],extra=[]}){
  const next={...run,revision:(run.revision||0)+1,updatedAt:iso(now())};
  const cas=expectRevision===null?['UPDATE prediction_domain_cas SET ok=(SELECT count(*)=0 FROM prediction_run WHERE run_id=?) WHERE id=1',[run.runId]]:['UPDATE prediction_domain_cas SET ok=(SELECT count(*) FROM prediction_run WHERE run_id=? AND json_extract(document_json,\'$.revision\')=?) WHERE id=1',[run.runId,expectRevision]];
  return {next,statements:[writerGuardStatement(control.journalActive),...(lease?[leaseGuardStatement(lease)]:[]),cas,...pre,[UPSERT,[run.runId,next.updatedAt,JSON.stringify(next)]],...extra]};
 }
 async function batch(statements){
  try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));return null;}
  catch(error){const message=String(error?.message||error);return /CHECK constraint failed: ok = 1|prediction_aux_cas|prediction_domain_cas/.test(message)?refuse('fence_lost','compare_and_set'):refuse('unavailable',message.slice(0,160));}
 }
 async function saveRun(run,options){
  const {next,statements}=runStatements(run,options);
  const refusal=await batch(statements);
  if(refusal)return refusal.refusal==='fence_lost'?refuse('lease_lost','run_write_fenced'):refusal;
  return {ok:true,run:next};
 }

 // ---- retry state (ADR 0152): the only per-film settle state. The failure is durable on the run (retryHeal pending) BEFORE the retry row is written; the mark is cleared only when every failure is confirmed.
 async function healRetries(run,{fence,runId}){
  const failures=Object.entries(run.failures||{});
  if(!failures.length)return true;
  const existing=await repository.readRetry(failures.map(([id])=>id));
  for(const [filmId,failure] of failures){
   const stored=existing[filmId];
   if(stored.state==='unknown')return false;
   if(stored.state==='present'&&stored.row.last_run_id===run.runId)continue;             // already written once for this run (unknown outcome of an earlier attempt)
   if(!RETRYABLE_KINDS.includes(failure.kind))continue;                                      // a systemic or run-scoped failure does not grow the per-film budget
   const previous=stored.state==='present'?stored.row:null,attempts=(previous?.attempts||0)+1,failedMs=Date.parse(failure.failedAt)||now();
   const out=await repository.saveRetry({filmId,attempts,retryAt:iso(retryAtOf({failedAtMs:failedMs,attempts,previousRetryAtMs:previous?.retry_at?Date.parse(previous.retry_at):0})),failedAt:iso(failedMs),kind:failure.kind,lastRunId:run.runId,validationSummary:failure.validation??null,fence});
   if(!out.ok&&out.refusal!=='stale_owner')return false;                                     // a retired or redirected id has no retry state of its own: nothing to heal
  }
  return true;
 }

 // ---- the held stage (decision 8): digest-fenced and transferable. A row names its film, its digest and its holder; only that exact triple is ever dropped.
 const tripleOf=item=>({filmId:item.filmId,itemDigest:item.itemDigest,heldByRunId:item.origin?.runId??null});

 // The terminal Event of a run (one outbox identity per run; the insert-or-nothing makes a repeat a no-op).
 const eventOf=(run,{status,stopReason,at})=>({id:'enrichment-'+run.runId,type:'enrichment',runId:run.runId,at,stage:status,trigger:run.trigger||'manual',protocol:RUN_PROTOCOL,keyScheme:KEY_SCHEME,manifestHash:run.manifestHash??null,
  added:Object.values(run.results||{}).filter(r=>r.status==='created').length,updated:0,alreadyCurrent:Object.values(run.results||{}).filter(r=>r.status==='already_current').length,
  failed:Object.keys(run.failures||{}).length,stopReason:stopReason??null});
 async function terminalStatements(run,{status,stopReason,authority}){
  const event=eventOf(run,{status,stopReason,at:iso(now())});
  const admission=await outboxAdmission(authority,{kind:'stop',identity:run.runId,event,journalKey:journalKeyOf(event),runId:run.runId,now},{});
  return {event,statements:admission.statements};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ recovery of the previous run
 // A previous run that did not end cleanly is settled before anything is selected: its stranded retries are written (idempotent on `lastRunId`), its held stage rows are re-pinned (a stale one is dropped by its exact triple so the film is a
 // candidate again, a still-valid one stays transferable) and the run itself is closed `partial` with one terminal Event. Selection is computed, so there is no queue to restore. When the retries cannot be confirmed the start
 // selects nothing and answers retry_heal_pending.
 async function recoverPrevious({previousRunId,fence,control,authority,lease}){
  if(!previousRunId||previousRunId===lease.runId)return {ok:true,recovered:null};
  const run=await readRun(previousRunId);
  if(!run)return {ok:true,recovered:null};
  if(run.retryHeal==='pending'){
   if(!await healRetries(run,{fence,runId:previousRunId}))return refuse('retry_heal_pending','retries',{pendingRunId:previousRunId});
  }
  if(TERMINAL.has(run.status)&&run.retryHeal!=='pending')return {ok:true,recovered:null};
  const healed={...run};delete healed.retryHeal;
  let out;
  if(TERMINAL.has(run.status))out=await saveRun(healed,{control,expectRevision:run.revision||0});
  else{
   const closed={...healed,status:'partial',stopReason:'lease_lost_recovered',recoveredByRunId:lease.runId,completedAt:iso(now())};
   const terminal=await terminalStatements(closed,{status:'partial',stopReason:'lease_lost_recovered',authority});
   const built=runStatements(closed,{control,expectRevision:run.revision||0,extra:terminal.statements});
   const refusal=await batch(built.statements);
   out=refusal?refuse('retry_heal_pending','recovery_close',{pendingRunId:previousRunId}):{ok:true};
  }
  return out.ok?{ok:true,recovered:previousRunId}:refuse('retry_heal_pending','recovery_close',{pendingRunId:previousRunId});
 }
 // The held stage at start: every row is re-pinned against the film's current canonical input and pointer; a row whose pin moved is dropped by its exact triple, a valid one is reported transferable.
 async function reviewStage({authority,guard,fence}){
  const stage=await readStage(db);
  if(!stage.items.length)return {transferable:[],dropped:[]};
  const ids=stage.items.map(item=>item.filmId),inputs=await readInputs(ids),current=await repository.readCurrent(ids);
  const keep=[],drop=[];
  for(const item of stage.items){
   const record=inputs.get(item.filmId),pointer=current[item.filmId],problem=pinProblem(item,record,pointer);
   (problem?drop:keep).push(problem?{item,problem}:item);
  }
  if(drop.length)await dropStageRows(db,authority,drop.map(({item})=>tripleOf(item)),{guard});
  return {transferable:keep.map(item=>item.filmId),dropped:drop.map(({item,problem})=>({filmId:item.filmId,reason:problem}))};
 }
 // The commit-time pin of one item: the canonical input is re-read and compared with the pinned digest AND basis (decision 7), and the owner and pointer must still be what the pin saw.
 function pinProblem(item,record,pointer){
  if(!record||record.state!=='ready'||record.stable!==true||record.inputCoherent!==true)return 'input_unavailable';
  let digest;try{digest=assertBatchInput(record);}catch{return 'input_unavailable';}
  if(digest!==item.inputDigest)return 'stale_input';
  if(compareBasis(item.basis,record).status!=='same')return 'stale_input';
  if(!pointer||pointer.state==='redirected'||pointer.state==='unknown_film')return 'stale_owner';
  if(pointer.state==='unknown')return 'unavailable';
  const expected=expectedFromOutcome(pointer);
  return canonicalJson(expected)===canonicalJson(item.expected)?null:'pointer_moved';
 }

 // ------------------------------------------------------------------------------------------------------------------------------ start
 async function start({runId,size,context,profile=null,lease,previousRunId=null,dryRun=false,trigger='manual'}){
  if(!RUN_ID.test(runId||'')||!integer(size,1)||!context||typeof context!=='object')return refuse('invalid_input','start');
  if(!dryRun&&!(profile&&/^[0-9a-f]{64}$/.test(profile.hash||'')&&integer(profile.version,1)))return refuse('invalid_input','profile');
  const held=leaseOf(lease);
  if(!dryRun&&(!held||held.runId!==runId))return refuse('invalid_input','lease');
  const startedAtMs=now();
  if(!dryRun){const problem=await leaseProblem(held);if(problem)return problem;}
  const {authority,control}=await seen(),fence=held?{control,lease:held}:null;
  if(!dryRun){
   const existing=await readRun(runId);
   if(existing){
    if(TERMINAL.has(existing.status))return refuse('run_finished',existing.status);
    const manifest=await readManifest(db,runId);
    return manifest?{ok:true,status:'started',replay:true,manifest}:refuse('run_exists_without_manifest',runId);
   }
   const recovery=await recoverPrevious({previousRunId,fence,control,authority,lease:held});
   if(!recovery.ok)return {...recovery,status:'blocked',selected:0,wrote:false};
  }
  const stage=dryRun?{transferable:[],dropped:[]}:await reviewStage({authority,guard:held,fence});
  const selection=await planner.select({size,context});
  if(!selection||selection.outcome==='unknown'||!Array.isArray(selection.ids))return refuse('selection_unknown',selection?.outcome??'no_answer',{status:'blocked'});
  const ids=selection.ids,inputs=ids.length?await readInputs(ids):new Map(),pointers=ids.length?await repository.readCurrent(ids):{};
  const films=[],skipped=[];
  for(const filmId of ids){
   const record=inputs.get(filmId),pointer=pointers[filmId];
   if(!record||record.state!=='ready'||record.stable!==true||record.inputCoherent!==true){skipped.push({filmId,reason:'input_unavailable',state:record?.state??'missing'});continue;}   // not ready: no retry attempt, no failure, no write
   if(!pointer||pointer.state==='redirected'||pointer.state==='unknown_film'){skipped.push({filmId,reason:'stale_owner',state:pointer?.state??'missing'});continue;}
   if(pointer.state==='unknown'){skipped.push({filmId,reason:'unavailable',state:'unknown'});continue;}
   const expected=expectedFromOutcome(pointer),choice=fingerprintModeOf({filmId,pointer,record}),reuse=choice&&typeof choice==='object'&&choice.reuse&&expected.state==='present'&&text(choice.reuse.eventId)&&/^[0-9a-f]{64}$/.test(choice.reuse.hash||'')&&integer(choice.reuse.schema,1)?{eventId:choice.reuse.eventId,hash:choice.reuse.hash,schema:choice.reuse.schema}:null;
   films.push({filmId,inputDigest:assertBatchInput(record),basis:persistedBasisOf(record),expected,fingerprintMode:reuse?'reuse':'generate',reuse,modelMetadata:record.modelMetadata});
  }
  const pins={profile:profile?{hash:profile.hash,version:profile.version}:{hash:context.profileHash??null,version:context.profileVersion??null},
   context:{fingerprintSchemaVersion:context.fingerprintSchemaVersion,fingerprintPromptVersion:context.fingerprintPromptVersion,predictionPromptVersion:context.predictionPromptVersion}};
  const manifestHash=digestOf({runId,...pins,films:films.map(f=>[f.filmId,f.inputDigest,f.expected,f.fingerprintMode,digestOf(f.basis)])});
  const manifest={runId,protocol:RUN_PROTOCOL,keyScheme:KEY_SCHEME,contractVersion:RUNNER_CONTRACT,manifestHash,startedAt:iso(startedAtMs),lease:{epoch:held?held.epoch:null},ending:selection.outcome,drained:selection.outcome==='exhausted'&&films.length===0&&!skipped.length,
   selectedIds:films.map(f=>f.filmId),skipped,transferable:stage.transferable,droppedStage:stage.dropped,films,profile:pins.profile,contract:{...pins.context,retryBudget:RETRY_BUDGET,keyScheme:KEY_SCHEME}};
  if(dryRun)return {ok:true,status:'dry_run',manifest,wrote:false};
  if(!films.length)return {ok:true,status:'idle',reason:selection.outcome==='exhausted'?'no_ready_work':'nothing_selectable',ending:selection.outcome,skipped,transferable:stage.transferable,wrote:false};
  const run={runId,protocol:RUN_PROTOCOL,keyScheme:KEY_SCHEME,status:'running',trigger,createdAt:manifest.startedAt,manifestHash,selectedIds:manifest.selectedIds,results:{},failures:{},epoch:held.epoch};
  const created=await saveRun(run,{control,lease:held,expectRevision:null});
  if(!created.ok)return created;
  try{await writeManifest(db,authority,runId,manifest,{guard:held});}
  catch(error){return refuse(error?.code==='prediction_aux_budget'?'payload_too_large':'lease_lost',String(error?.detail||error?.code||error?.message).slice(0,120));}
  return {ok:true,status:'started',replay:false,manifest,wrote:true};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ hold
 async function hold({runId,lease,items}){
  const held=leaseOf(lease);
  if(!held||held.runId!==runId||!Array.isArray(items)||!items.length)return refuse('invalid_input','hold');
  const problem=await leaseProblem(held);if(problem)return problem;
  const run=await readRun(runId);
  if(!run)return refuse('run_not_found');
  if(TERMINAL.has(run.status))return refuse('run_finished',run.status);
  if(run.recoveredByRunId)return refuse('run_recovered',run.recoveredByRunId);
  const manifest=await readManifest(db,runId),{authority}=await seen();
  if(!manifest)return refuse('run_not_found','manifest');
  const results=[],stageItems=[];
  for(const submitted of items){
   const entry=manifest.films.find(f=>f.filmId===submitted?.filmId);
   if(!entry){results.push({filmId:submitted?.filmId??null,status:'refused',refusal:'not_in_manifest'});continue;}
   const prepared=prepareItem(submitted,entry,{profile:manifest.profile,context:manifest.contract,generatedAt:manifest.startedAt});
   if(prepared.ok===false&&prepared.refusal){results.push({filmId:entry.filmId,status:'refused',refusal:prepared.refusal});continue;}
   if(prepared.ok===false){results.push({filmId:entry.filmId,status:'validation_failure',reasons:prepared.failure.reasons});continue;}
   stageItems.push({...prepared.item,origin:{runId},stagedAt:iso(now())});
   results.push({filmId:entry.filmId,status:'held',itemDigest:prepared.item.itemDigest});
  }
  if(stageItems.length){
   try{
    await mergeStage(db,authority,({items:current})=>{
     const merged=current.filter(item=>!stageItems.some(next=>next.filmId===item.filmId));
     return {items:[...merged,...stageItems]};
    },{measure:item=>bytesOf(JSON.stringify(item)),guard:held});
   }catch(error){
    const code=error?.detail||error?.code||error?.message;
    return refuse(/prediction_aux_budget|stage_items|stage_bytes/.test(String(code)+String(error?.code))?'stage_full':'stage_changed',String(code).slice(0,100),{results});
   }
  }
  return {ok:true,wrote:stageItems.length>0,results};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ submit
 // Per-film isolation: one film's refusal or failure never changes another's. `useHeld` drains the stage (this run's rows and the transferable rows of a dead run) instead of taking bodies from the caller.
 async function submit({runId,lease,items=[],useHeld=false}){
  const held=leaseOf(lease);
  if(!held||held.runId!==runId)return refuse('invalid_input','lease');
  const problem=await leaseProblem(held);if(problem)return problem;                 // late submit: typed refusal, zero writes
  const run=await readRun(runId);
  if(!run)return refuse('run_not_found');
  if(TERMINAL.has(run.status))return refuse('run_finished',run.status);
  if(run.recoveredByRunId)return refuse('run_recovered',run.recoveredByRunId);
  const manifest=await readManifest(db,runId);
  if(!manifest)return refuse('run_not_found','manifest');
  const {authority,control}=await seen(),fence={control,lease:held};
  // 1. the work list: prepared items (caller bodies, validated against the pinned manifest) or held rows
  const results={},work=[],failures={};
  if(useHeld){
   const stage=await readStage(db);
   for(const item of stage.items)work.push({item,staged:true});
  }else{
   for(const submitted of items){
    const entry=manifest.films.find(f=>f.filmId===submitted?.filmId);
    if(!entry){results[submitted?.filmId??'?']={status:'refused',refusal:'not_in_manifest'};continue;}
    if(results[entry.filmId]||work.some(w=>w.item.filmId===entry.filmId)){results[entry.filmId]={status:'refused',refusal:'duplicate_in_request'};continue;}
    const prior=run.results?.[entry.filmId];
    if(prior&&prior.inputDigest!==submitted.inputDigest){results[entry.filmId]={status:'refused',refusal:'idempotency_collision',detail:'conflicting_digest'};continue;}
    if(prior){results[entry.filmId]={status:'already_current',versionId:prior.versionId,inputDigest:prior.inputDigest,replay:true};continue;}   // the run already committed this film with this digest
    const prepared=prepareItem(submitted,entry,{profile:manifest.profile,context:manifest.contract,generatedAt:manifest.startedAt});
    if(prepared.ok===false&&prepared.refusal){results[entry.filmId]={status:'refused',refusal:prepared.refusal,detail:prepared.detail};continue;}
    if(prepared.ok===false){failures[entry.filmId]={kind:prepared.failure.kind,failedAt:iso(now()),validation:{reasons:prepared.failure.reasons}};results[entry.filmId]={status:'validation_failure',reasons:prepared.failure.reasons};continue;}
    work.push({item:prepared.item,staged:false});
   }
  }
  // 2. one batched read of the canonical inputs and pointers of the whole request (bounded by the request, not the catalog)
  const ids=work.map(w=>w.item.filmId),inputs=ids.length?await readInputs(ids):new Map(),pointers=ids.length?await repository.readCurrent(ids):{};
  let fenceLost=false;
  for(const {item,staged} of work){
   if(fenceLost){results[item.filmId]={status:'not_attempted',reason:'lease_lost'};continue;}
   const id=item.filmId,pinned=pinProblem(item,inputs.get(id),pointers[id]);
   const built=buildCommit(item,{runId,trigger:run.trigger||'manual'});
   const current=pointers[id];
   // a replay after a lost response: the pointer already names exactly this version, so the commit is observed against the pointer it finds (the repository answers an exact replay, not a collision)
   const replay=current?.state==='present'&&current.versionId===built.version.versionId;
   if(pinned&&!replay){
    results[id]={status:pinned==='unavailable'?'refused':pinned,...(pinned==='unavailable'?{refusal:'unavailable'}:{}),inputDigest:item.inputDigest};
    if(staged&&['stale_input','stale_owner','pointer_moved'].includes(pinned))await dropStageRows(db,authority,[tripleOf(item)],{guard:held});
    continue;
   }
   const stageRef=staged?{authority:{generation:authority.generation},itemDigest:item.itemDigest,heldByRunId:item.origin?.runId??null}:null;
   const out=await repository.commitVersion({filmId:id,expected:replay?expectedFromOutcome(current):item.expected,version:built.version,generation:built.generation??undefined,generationRef:built.generation?undefined:item.reuse.eventId,
    basis:item.basis,generationBasis:built.generation?item.basis:null,assessment:built.assessment,fence,stage:replay?null:stageRef});
   if(out.ok){
    results[id]={status:out.wrote?'created':'already_current',versionId:out.versionId,inputDigest:item.inputDigest};
    if(staged&&!out.wrote)await dropStageRows(db,authority,[tripleOf(item)],{guard:held});
   }else if(out.refusal==='fence_lost'||out.refusal==='fence_required'){fenceLost=true;results[id]={status:'refused',refusal:'lease_lost',detail:out.detail};}
   else{
    results[id]={status:'refused',refusal:out.refusal,detail:out.detail,inputDigest:item.inputDigest};
    if(staged&&['pointer_moved','stale_owner'].includes(out.refusal))await dropStageRows(db,authority,[tripleOf(item)],{guard:held});
   }
  }
  if(fenceLost)return {ok:false,refusal:'lease_lost',detail:'lost_during_submit',results,wrote:Object.values(results).some(r=>r.status==='created')};
  // 3. the run record: the failures first (durable, retryHeal pending), then the retries, then the confirmation
  let latest=run;
  const merged={...run,results:{...run.results,...Object.fromEntries(Object.entries(results).filter(([,r])=>['created','already_current'].includes(r.status)).map(([id,r])=>[id,{status:r.status,versionId:r.versionId,inputDigest:r.inputDigest}]))},failures:{...run.failures,...failures}};
  if(Object.keys(failures).length)merged.retryHeal='pending';
  const fresh=Object.keys(merged.results).some(id=>!run.results?.[id])||Object.keys(failures).some(id=>JSON.stringify(run.failures?.[id])!==JSON.stringify(failures[id]));
  if(!fresh)return {ok:true,wrote:false,results};                                           // an exact replay of what the run already recorded writes nothing
  const first=await saveRun(merged,{control,lease:held,expectRevision:run.revision||0});
  if(!first.ok)return {...first,results,wrote:Object.values(results).some(r=>r.status==='created')};
  latest=first.run;
  let healed=null;
  if(Object.keys(failures).length){
   healed=await healRetries({...latest,failures},{fence,runId});
   if(healed){const cleared={...latest};delete cleared.retryHeal;const second=await saveRun(cleared,{control,lease:held,expectRevision:latest.revision});if(second.ok)latest=second.run;else healed=false;}
  }
  return {ok:true,wrote:Object.values(results).some(r=>r.status==='created'),results,retryHeal:healed===false?'pending':undefined};
 }

 // ------------------------------------------------------------------------------------------------------------------------------ settle (complete)
 // One terminal transition: the run record and its Event outbox identity commit in the SAME batch, under the lease and the compare-and-set that no successor recovered the run. A repeat answers the stored terminal state and
 // writes nothing (the outbox insert is insert-or-nothing on the run's identity).
 async function complete({runId,lease,reason=null}){
  const held=leaseOf(lease);
  if(!held||held.runId!==runId)return refuse('invalid_input','lease');
  const run=await readRun(runId);
  if(!run)return refuse('run_not_found');
  if(run.recoveredByRunId)return refuse('run_recovered',run.recoveredByRunId);
  if(TERMINAL.has(run.status)){const row=await one('SELECT state FROM prediction_event_outbox WHERE event_key=?',[outboxKey('stop',runId)]);return {ok:true,replay:true,status:run.status,event:row?.state??null,wrote:false};}
  const problem=await leaseProblem(held);if(problem)return problem;
  const {authority,control}=await seen(),fence={control,lease:held};
  let current=run;
  if(run.retryHeal==='pending'){
   if(!await healRetries(run,{fence,runId}))return refuse('retry_heal_pending','retries',{pendingRunId:runId});
   const cleared={...run};delete cleared.retryHeal;
   const saved=await saveRun(cleared,{control,lease:held,expectRevision:run.revision||0});
   if(!saved.ok)return saved;
   current=saved.run;
  }
  const pending=current.selectedIds.filter(id=>!current.results[id]&&!current.failures[id]);
  const status=reason||pending.length?'partial':'complete',stopReason=reason||(pending.length?'selected_not_settled':'batch_complete');
  const closed={...current,status,stopReason,completedAt:iso(now())};
  const terminal=await terminalStatements(closed,{status,stopReason,authority});
  const built=runStatements(closed,{control,lease:held,expectRevision:current.revision||0,pre:[["UPDATE prediction_domain_cas SET ok=(SELECT count(*)=0 FROM prediction_run WHERE run_id=? AND json_extract(document_json,'$.recoveredByRunId') IS NOT NULL) WHERE id=1",[runId]]],extra:terminal.statements});
  const refusal=await batch(built.statements);
  if(refusal)return refusal.refusal==='fence_lost'?refuse('lease_lost','terminal_write_fenced'):refusal;
  return {ok:true,replay:false,status,stopReason,event:'pending',wrote:true};
 }

 // A marker that is not open (the auxiliary state is closed or r2, the domain is not d1, a table is missing) is a typed refusal, never a half-served call: nothing is written before the marker is observed.
 const typed=fn=>async(...args)=>{
  try{return await fn(...args);}
  catch(error){
   if(error instanceof RunnerError||/^prediction_(aux|domain)_/.test(String(error?.code||'')))return refuse('unavailable',String(error.code||error.message).slice(0,100));
   throw error;
  }
 };
 return {start:typed(start),hold:typed(hold),submit:typed(submit),complete:typed(complete),recoverPrevious,prepareItem,pinProblem,leaseProblem,readRun};
}
