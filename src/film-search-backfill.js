// AIR-877 (ADR 0243 decision 3, slice S4 preparation). The minimal operator package for the historical backfill of the
// derived Film search index through the EXISTING bounded localization reconciler (AIR-663/AIR-876): no second queue, no
// second authority, no recurring process. This module is the body of the owner-only MCP tool `film_search_backfill`; it
// adds no route, binding, migration, table, Cron, Task or Workflow. The order it exists for is fixed by the runbook:
// writer maintenance enabled first (AIR-877 stage 1: the static AIR-808 gate was retired by a separately reviewed deploy, after the AIR-878 writer-readiness
// evidence), THEN bounded resumable apply pages, THEN a complete pin-stable parity walk — never a parity claim while
// index writes are still uncaptured, and never a reader in this card.
// - ONE MECHANISM: every Film write is the reconciler's own version 2 intent (index-only or combined), its own receipt
//   kind, its fenced batch and its readback. This module adds only what a whole-catalog backfill needs that the
//   16-Film AIR-664 repair does not have: a run-scoped durable checkpoint (the existing private R2 bucket, one isolated
//   prefix per run: immutable intent objects and immutable sequence-numbered outcome events, conditional create with
//   full readback, exactly the AIR-664 storage contract), page-sized invocations behind the enforcing D1 counting
//   meter, page-scoped approval pins asserted inside every batch, and read-only classification/recovery over the
//   recorded intents. The AIR-664 repair stays narrow (version 1, fixed cohort) and is not reused or broadened.
// - VERSION 2 ONLY: with the 0060 tables present the apply pass plans version 2 intents; a version 1 intent binds no
//   index image and is refused here (`film_search_backfill_v1_out_of_scope` at record/settle/read time), so this
//   operator can never become a bypass writer. With the tables absent a new effect is refused before any plan (`..._index_schema_absent`).
// - PINS ARE PAGE-SCOPED: an apply page is approved against the pins read at its start (Film/Person generation, schema
//   version, owner-review generation and writes) and asserts them inside every receipt reservation and domain batch
//   (`approvedPins` pass-through of `applyLocalizationReconcile`). A legitimate owner write between pages moves the
//   owner generation: the next page answers `pins_mismatch` with `writes: 0`, the controller refreshes the pins from a
//   parity/status answer and re-presents the SAME cursor. With pins supplied, a not-applied (moved) unit also stops
//   the page AT that Film — the cursor advances only over Films the page fully settled, never over a moved unit.
// - SAME-INTENT RESUME, NO FRESH INTENT OVER AN UNSETTLED ONE: `recover` settles only classifications that need no
//   replay (applied proof, or definite no effect with no live receipt or a terminally abandoned one). A due
//   pending/failed/unknown receipt behind a recorded intent is reported `resumable` and is retired or replayed
//   ONLY by `resume_intent`, which re-issues that exact intent through its existing receipt after the due check,
//   under fresh pins. The checkpoint `record` refuses a fresh intent for a Film with an unsettled prior intent
//   (`film_search_backfill_unsettled_intent`), so an apply page can never leave the prior receipt behind by
//   replanning around it. The settlement boundary itself is receipt-truthful: the checkpoint port re-reads the
//   actual receipt before appending any event, so a retryable refusal behind a live `failed` receipt is recorded
//   `unknown` (never a terminal `not_applied` a fresh intent could overtake), while terminal abandonment and
//   never-reserved intents are definite `not_applied` — a moved intent with no receipt settles without opening one.
// - SCHEMA CONTRACT FOR EVERY NEW EFFECT: apply_page, resume_intent and restore require both 0060 tables present before
//   any new D1 effect (`film_search_backfill_index_schema_absent` / `film_search_index_schema_inconsistent`, always
//   `writes: 0`). Read-only recovery of historical receipts and the idempotent already-restored replay write nothing
//   and stay available with the schema absent. (The static maintenance gate and its `..._maintenance_dark` refusal were retired by AIR-877 stage 1.)
// - BUDGET: one invocation counts its own D1 queries with the existing enforcing meter (1,000 per Worker invocation on
//   Paid, a batch counting once). The meter refuses locally before the binding, so an invocation never sends more; a
//   page the budget cuts stops at the last settled Film, and the budget code is preserved through the cause chain
//   (`d1_query_budget`, never a wrapper code): with no uncertain Film it is a normal continuation at `cursor`, with
//   an uncertain Film it is NOT — that intent is recovered/resumed first, never blindly retried.
// - RESPONSES carry counts, Film ids, request ids, digests and pins — never an intent body, a title value or an R2
//   key. `writes` is a number only when proved and attributed to this call (resume_intent/restore); apply_page
//   deliberately returns no numeric writes — its `written` briefs are the settled-applied intents of the page,
//   replays included, because the pass does not attribute per-intent commits. It is null while an effect is unproved.
// A merge of this module or the tool listing is NOT a production GO: `confirmGo` is a technical safeguard, the
// separate scoped owner GO on this package (runbook) is the authority. No production call is made by delivering it.
import {createGateReuse,failed,one,readAuthority} from './film-person-authority.js';
import {canonicalJson,readReceipt} from './canonical-receipts.js';
import {DIAGNOSE_D1_QUERY_LIMIT,RECONCILE_EXAMINE_DEFAULT,RECONCILE_EXAMINE_MAX,RECONCILE_OPERATION,RECONCILE_ORIGIN,RECONCILE_WRITE_DEFAULT,RECONCILE_WRITE_MAX,applyLocalizationReconcile,checkIntent,countedEnv,diagnoseFilmSearchParity,proveRecoveryNow,recoverLocalizationReconcile,recoverRestoreLocalization,restoreLocalizationReconcile,resumeLocalizationReconcile} from './film-localization-reconciler.js';
import {filmSearchIndexSchemaState} from './film-search-index-writer.js';

export const BACKFILL_MODES=Object.freeze(['parity','status','apply_page','recover','resume_intent','restore']);
export const BACKFILL_RESTORE_RUN_ID='air877-film-search-backfill-restore-1';
export const BACKFILL_PREFIX='film-search-backfill/air-877/';
export const BACKFILL_D1_QUERY_LIMIT=DIAGNOSE_D1_QUERY_LIMIT;
export const BACKFILL_STATUS_PAGE=25;
export const BACKFILL_V1_OUT_OF_SCOPE='film_search_backfill_v1_out_of_scope';
export const BACKFILL_UNSETTLED_INTENT='film_search_backfill_unsettled_intent';
export const BACKFILL_INDEX_SCHEMA_ABSENT='film_search_backfill_index_schema_absent';
const HEX64=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const KEY_PART=/^[A-Za-z0-9_.:-]{1,200}$/;
const WRITES=['open','held'];
const VIAS=['apply','recover','restore'];
const TRANSITIONS={recorded:['applied','not_applied','unknown'],not_applied:['applied','not_applied','unknown'],unknown:['applied','not_applied','unknown'],applied:['restored'],restored:[]};
const EVENT_KEYS=['digest','errorClass','receiptState','requestId','revision','seq','state','version','via'];
const NONTERMINAL=['pending','failed','unknown'];
const ENTRY_ESTIMATE=48;
const bump=(map,key)=>{map[key]=(map[key]||0)+1;};
const clockOf=now=>typeof now==='function'?now:()=>new Date().toISOString();
const budgetHitOf=error=>{for(let item=error;item;item=item.cause)if(item?.code==='d1_query_budget')return true;return false;};
const codeOf=error=>budgetHitOf(error)?'d1_query_budget':error?.code||'unclassified';
// A receipt of an attempt that may still be in flight: nonterminal and not yet due. Such an attempt may still land,
// so it is NEVER a definite no effect (the AIR-664 rule, reused).
const inFlightOf=(proof,nowIso)=>proof?.state==='not_applied'&&NONTERMINAL.includes(proof.receiptState)&&!(proof.nextAttemptAt&&proof.nextAttemptAt<=nowIso);
// ONE effective S4 disposition over the raw receipt/image classification (the raw classification stays on every
// answer as diagnostic only): status, recover and resume_intent all decide by this, so a terminally proven
// no-effect intent can never be reopened by a later raw `unknown/moved` reading. Terminal not_applied is exactly:
// a terminally abandoned receipt (any image), or a moved image with no receipt ever reserved, or the planned
// image with no receipt. A live pending/failed/unknown receipt is never terminal — in flight before its due
// time, resumable at/after it. Mismatches stay unknown for review, never inferred applied from content.
const effectiveDisposition=(classification,nowIso)=>{
 if(classification?.state==='applied')return 'applied';
 if(classification?.reason==='receipt_mismatch'||classification?.reason==='applied_revision_mismatch')return 'unknown';
 if(classification?.receiptState==='abandoned')return 'not_applied';
 if(classification?.state==='unknown'&&classification?.reason==='moved'){
  if(classification?.receiptState==null)return 'not_applied';
  return classification?.nextAttemptAt&&classification.nextAttemptAt>nowIso?'in_flight':'resumable';
 }
 if(classification?.state==='not_applied'){
  if(classification.receiptState==null)return 'not_applied';
  return inFlightOf(classification,nowIso)?'in_flight':'resumable';
 }
 return 'unknown';
};
// A definite no effect: no receipt was ever reserved, or the attempt ended (failed, abandoned) and the Film is unchanged.
const definiteNoEffect=proof=>(proof?.state==='not_applied'||proof?.state==='moved')&&(proof.receiptState===null||proof.receiptState===undefined||proof.receiptState==='failed'||proof.receiptState==='abandoned');
const validRunId=value=>typeof value==='string'&&KEY_PART.test(value);
const validRequestId=value=>typeof value==='string'&&KEY_PART.test(value);
const validCursor=value=>value===undefined||value===''||(typeof value==='string'&&value.length<=200&&value.startsWith('film:'));

// ---- the R2 checkpoint (existing private bucket, isolated per-run prefix, immutable objects) ----
const bucketOf=env=>{
 const bucket=env?.BUCKET;
 if(!bucket||typeof bucket.put!=='function'||typeof bucket.get!=='function'||typeof bucket.list!=='function')throw failed('checkpoint_unavailable');
 return bucket;
};
const safeId=requestId=>{if(!validRequestId(requestId))throw failed('film_person_invalid');return requestId;};
const prefixOf=runId=>BACKFILL_PREFIX+runId+'/';
const intentPrefix=runId=>prefixOf(runId)+'intents/';
const intentKey=(runId,requestId)=>intentPrefix(runId)+safeId(requestId)+'.json';
const eventPrefix=(runId,requestId)=>prefixOf(runId)+'events/'+safeId(requestId)+'/';
const eventKey=(runId,requestId,seq)=>eventPrefix(runId,requestId)+String(seq).padStart(4,'0')+'.json';
const filmIndexPrefix=(runId,filmId)=>prefixOf(runId)+'by-film/'+encodeURIComponent(filmId)+'/';
const filmMarkerKey=(runId,filmId,requestId)=>filmIndexPrefix(runId,filmId)+safeId(requestId)+'.json';
async function listKeysPage(bucket,prefix,{afterKey,limit}){
 let out;
 try{out=await bucket.list(afterKey?{prefix,startAfter:afterKey,limit:limit+1}:{prefix,limit:limit+1});}catch(error){throw failed('checkpoint_unavailable',error);}
 if(!out||!Array.isArray(out.objects))throw failed('checkpoint_unavailable');
 const keys=out.objects.map(item=>item.key).filter(key=>key.startsWith(prefix)&&(!afterKey||key>afterKey)).sort();
 return {keys:keys.slice(0,limit),more:out.truncated===true||keys.length>limit};
}
async function readJson(bucket,key){
 let got;
 try{got=await bucket.get(key);}catch(error){throw failed('checkpoint_unavailable',error);}
 if(!got)return null;
 try{return JSON.parse(await got.text());}catch(error){throw failed('checkpoint_corrupt',error);}
}
// Create-once. A conditional put never overwrites. Anything but a clean create is settled by reading the object back
// and comparing its FULL content (equal is idempotent, different is a conflict, absent is NOT recorded).
async function createOnce(bucket,key,value){
 const text=canonicalJson(value);
 let saved=null;
 try{saved=await bucket.put(key,text,{httpMetadata:{contentType:'application/json'},onlyIf:{etagDoesNotMatch:'*'}});}catch{saved=null;}
 if(saved)return 'created';
 const existing=await readJson(bucket,key);
 if(existing===null)throw failed('checkpoint_not_recorded');
 if(canonicalJson(existing)!==text)throw failed('checkpoint_conflict');
 return 'existing';
}
// One stored outcome event, validated against ITS intent and the transition table: nothing else in the object is trusted.
function checkEvent(event,intent,seq,previous){
 const shape=event&&typeof event==='object'&&!Array.isArray(event);
 if(!shape||canonicalJson(Object.keys(event).sort())!==canonicalJson(EVENT_KEYS))throw failed('checkpoint_corrupt');
 const typed=event.version===1&&event.requestId===intent.requestId&&event.digest===intent.digest&&event.seq===seq&&VIAS.includes(event.via)&&(event.errorClass===null||typeof event.errorClass==='string')&&(event.receiptState===null||typeof event.receiptState==='string')&&(event.revision===null||Number.isInteger(event.revision));
 if(!typed||event.state==='recorded'||!TRANSITIONS[event.state]||!TRANSITIONS[previous].includes(event.state))throw failed('checkpoint_corrupt');
 if(event.state==='applied'&&event.revision!==intent.postRevision)throw failed('checkpoint_corrupt');
 if(event.state==='restored'&&event.revision!==intent.postRevision+1)throw failed('checkpoint_corrupt');
 return event;
}
async function readEvents(bucket,intent,runId){
 const events=[];
 let afterKey;
 for(;;){
  const {keys,more}=await listKeysPage(bucket,eventPrefix(runId,intent.requestId),{afterKey,limit:100});
  for(const key of keys){
   const seq=events.length+1;
   if(key!==eventKey(runId,intent.requestId,seq))throw failed('checkpoint_corrupt');
   events.push(checkEvent(await readJson(bucket,key),intent,seq,events.at(-1)?.state||'recorded'));
  }
  if(!more||!keys.length)return events;
  afterKey=keys.at(-1);
 }
}
const stateOfEvents=events=>events.length?events.at(-1).state:'recorded';
const withoutSeq=event=>canonicalJson({...event,seq:undefined});
// Appends ONE outcome event. The same event again is an idempotent success; a forbidden transition is refused.
async function appendEvent(bucket,intent,runId,body){
 if(!VIAS.includes(body.via||'apply')||!TRANSITIONS[body.state]||body.state==='recorded')throw failed('checkpoint_scope');
 const event={version:1,requestId:intent.requestId,digest:intent.digest,state:body.state,errorClass:body.errorClass??null,receiptState:body.receiptState??null,revision:body.state==='applied'?intent.postRevision:body.state==='restored'?intent.postRevision+1:null,via:body.via||'apply'};
 const recorded=await readJson(bucket,intentKey(runId,intent.requestId));
 if(recorded===null||canonicalJson(recorded)!==canonicalJson(intent))throw failed('checkpoint_not_recorded');
 for(let attempt=0;attempt<2;attempt++){
  const events=await readEvents(bucket,intent,runId);
  const last=events.at(-1);
  if(last&&withoutSeq(last)===canonicalJson(event))return last.seq;
  if(!TRANSITIONS[stateOfEvents(events)]?.includes(event.state))throw failed('checkpoint_transition_refused');
  const seq=events.length+1;
  try{await createOnce(bucket,eventKey(runId,intent.requestId,seq),{...event,seq});return seq;}
  catch(error){if(error?.code==='checkpoint_conflict'&&attempt===0)continue;throw error;}
 }
 throw failed('checkpoint_conflict');
}
// The scope of this operator: one run's version 2 intents only. A version 1 intent is refused typed, never silently
// recorded, settled or read as evidence.
const assertScoped=intent=>{
 if(intent&&intent.version!==2)throw failed(BACKFILL_V1_OUT_OF_SCOPE);
 return intent;
};
const scopedTo=(intent,runId)=>intent.runId===runId&&ISO.test(intent.at);
// The per-Film index the record guard reads: one immutable marker per recorded intent, written by `record` itself
// (create-once, full readback like every object here). This package has never run in production, so every recorded
// intent of every real run carries its marker from its first record; there is no pre-marker checkpoint to migrate.
// The guard is cooperative under the runbook's single-controller contract (one caller drives a run at a time, as
// AIR-664 does): two truly concurrent invocations could both pass the check, and the receipt protocol's revision
// CAS still admits at most one effect per Film revision — the fence, never the checkpoint, is the safety proof.
async function priorIntents(bucket,runId,filmId){
 const out=[];
 let afterKey;
 for(;;){
  const {keys,more}=await listKeysPage(bucket,filmIndexPrefix(runId,filmId),{afterKey,limit:100});
  for(const key of keys){
   const requestId=key.slice(key.lastIndexOf('/')+1,-'.json'.length);
   const raw=await readJson(bucket,intentKey(runId,requestId));
   if(raw===null)throw failed('checkpoint_corrupt');
   const intent=assertScoped(await checkIntent(raw));
   if(!scopedTo(intent,runId)||intent.id!==filmId||intent.requestId!==requestId)throw failed('checkpoint_corrupt');
   out.push({intent,state:stateOfEvents(await readEvents(bucket,intent,runId))});
  }
  if(!more||!keys.length)return out;
  afterKey=keys.at(-1);
 }
}
// The `checkpoint` port the reconciler requires: record BEFORE the write is permitted, settle the outcome after.
export function backfillCheckpoint(env,{runId}={}){
 if(!validRunId(runId))throw failed('film_person_invalid');
 const bucket=bucketOf(env);
 return {
  record:async given=>{
   const intent=assertScoped(await checkIntent(given));
   if(!scopedTo(intent,runId))throw failed('checkpoint_scope');
   // Never issue a fresh intent for a Film whose prior intent is still unsettled (`recorded`/`unknown` outcome
   // events): that prior intent can still land through its existing receipt (in flight, backing off, or due for
   // the same-intent resume), and a second intent would leave its receipt behind. Settled states
   // (`applied`/`not_applied`/`restored`) are the only ones a fresh intent may follow. The intent being recorded
   // itself (a resume re-recording the same request id) is exempt by identity.
   for(const prior of await priorIntents(bucket,runId,intent.id)){
    if(prior.intent.requestId!==intent.requestId&&(prior.state==='recorded'||prior.state==='unknown'))throw failed(BACKFILL_UNSETTLED_INTENT);
   }
   await createOnce(bucket,intentKey(runId,intent.requestId),intent);
   await createOnce(bucket,filmMarkerKey(runId,intent.id,intent.requestId),{filmId:intent.id,requestId:intent.requestId,digest:intent.digest});
  },
  settle:async(given,result)=>{
   const intent=assertScoped(await checkIntent(given));
   if(!scopedTo(intent,runId)||!result||typeof result.state!=='string')throw failed('checkpoint_scope');
   // The S4 settlement boundary (AIR-877 residual P1.1): a checkpoint event is only as settled as the actual
   // receipt behind it. The reconciler's commit path proposes `applied`/`not_applied`/`unknown`, but a retryable
   // writer refusal lands in a NONTERMINAL `failed` receipt that can still be replayed — recording that as a
   // terminal `not_applied` event would let a fresh intent overtake it. So before appending, the actual receipt
   // is re-read and the event remapped to what is proven: applied proof → `applied`; live pending/failed/unknown
   // → `unknown` (unsettled, fresh intents refused, resume owed); terminally abandoned or no receipt ever
   // reserved → `not_applied` (definite no effect). Legacy callers keep their own settlement semantics: this
   // remap lives only in the S4 checkpoint port. A restore settlement (`restored`) is never remapped.
   let state=result.state,errorClass=result.errorClass??null,receiptState=result.receiptState??null;
   if(state!=='restored'){
    let actual;
    try{actual=await readReceipt(env,intent.requestId);}catch(error){throw failed(budgetHitOf(error)?'d1_query_budget':'checkpoint_unavailable',error);}
    // Fail closed on a mismatched binding (the canonical same-request check): a receipt row under this id that
    // is not this operation/origin/target/content is corruption, never a basis to retain a proposed settlement.
    if(actual&&!(actual.operation===RECONCILE_OPERATION&&actual.origin===RECONCILE_ORIGIN&&actual.target?.kind==='film'&&actual.target?.id===intent.id&&actual.contentDigest===intent.digest))throw failed('checkpoint_corrupt');
    if(actual?.state==='applied'&&actual.appliedRevision===intent.postRevision&&actual.contentDigest===intent.digest){state='applied';receiptState='applied';}
    else if(actual?.state==='applied')throw failed('checkpoint_corrupt');
    else if(actual&&NONTERMINAL.includes(actual.state)){if(state==='not_applied'||state==='applied')state='unknown';receiptState=actual.state;}
    else if(actual?.state==='abandoned'){if(state!=='applied')state='not_applied';receiptState='abandoned';errorClass=actual.errorClass||errorClass;}
    else if(!actual){if(state==='applied')state='unknown';receiptState=null;}
   }
   await appendEvent(bucket,intent,runId,{state,errorClass,receiptState,via:result.via||'apply'});
  },
 };
}
// One recorded intent by its request id, with its validated outcome history. Fails closed on any mismatch.
async function readBackfillIntent(env,{runId,requestId}){
 const bucket=bucketOf(env),key=intentKey(runId,requestId);
 const raw=await readJson(bucket,key);
 if(raw===null)throw failed('checkpoint_not_recorded');
 const intent=assertScoped(await checkIntent(raw));
 if(!scopedTo(intent,runId)||intent.requestId!==requestId||key!==intentKey(runId,intent.requestId))throw failed('checkpoint_corrupt');
 const events=await readEvents(bucket,intent,runId);
 return {intent,events,state:stateOfEvents(events)};
}

// ---- authority pins (the AIR-664 shape; read fresh at every page) ----
const requireDb=env=>{const db=env?.DB;if(!db)throw failed('film_person_unavailable');return db;};
async function readPins(env){
 const gate=await readAuthority(env);
 let owner;
 try{owner=await one(requireDb(env),'SELECT mode,generation,writes FROM owner_review_authority WHERE id=1');}
 catch(error){throw failed('localization_owner_unavailable',error);}
 if(!owner)throw failed('localization_owner_unavailable');
 const pins={filmPersonState:gate.state,filmPersonGeneration:Number(gate.generation),schemaVersion:Number(gate.version),ownerReviewMode:owner.mode,ownerReviewWrites:owner.writes,ownerReviewGeneration:Number(owner.generation)};
 pins.ready=pins.filmPersonState==='open'&&pins.ownerReviewMode==='d1'&&WRITES.includes(pins.ownerReviewWrites);
 return pins;
}
const approvedOf=pins=>({filmPersonGeneration:pins.filmPersonGeneration,schemaVersion:pins.schemaVersion,ownerReviewGeneration:pins.ownerReviewGeneration,ownerReviewWrites:pins.ownerReviewWrites});
const publicPins=pins=>({filmPersonState:pins.filmPersonState,filmPersonGeneration:pins.filmPersonGeneration,schemaVersion:pins.schemaVersion,ownerReviewMode:pins.ownerReviewMode,ownerReviewWrites:pins.ownerReviewWrites,ownerReviewGeneration:pins.ownerReviewGeneration});
const pinArgsError=args=>{
 const generation=value=>Number.isInteger(value)&&value>=0;
 if(!generation(args.expectedFilmPersonGeneration))return 'invalid_expected_film_person_generation';
 if(!Number.isInteger(args.expectedSchemaVersion)||args.expectedSchemaVersion<1)return 'invalid_expected_schema_version';
 if(!generation(args.expectedOwnerReviewGeneration))return 'invalid_expected_owner_review_generation';
 if(!WRITES.includes(args.expectedOwnerReviewWrites))return 'invalid_expected_owner_review_writes';
 return null;
};
const wantedPins=args=>({filmPersonGeneration:args.expectedFilmPersonGeneration,schemaVersion:args.expectedSchemaVersion,ownerReviewGeneration:args.expectedOwnerReviewGeneration,ownerReviewWrites:args.expectedOwnerReviewWrites});
const pinMismatch=(pins,args)=>{const wanted=wantedPins(args);return Object.keys(wanted).filter(name=>approvedOf(pins)[name]!==wanted[name]);};
// The schema contract for every NEW S4 D1 effect (apply_page, resume_intent, restore): both 0060 tables must be present
// (the static AIR-808 maintenance gate was retired by AIR-877 stage 1), reusing the reconciler's own schema check. Read-only recovery
// of historical receipts and the idempotent already-restored replay never pass through here — they write nothing.
async function assertEffectGate(env){
 const state=await filmSearchIndexSchemaState(requireDb(env));
 if(state==='absent')throw failed(BACKFILL_INDEX_SCHEMA_ABSENT);
 if(state==='inconsistent')throw failed('film_search_index_schema_inconsistent');
}
const gateErrorReply=(error,mode,meter)=>{const reason=codeOf(error);const status=reason==='d1_query_budget'||reason==='film_search_index_schema_inconsistent'?503:409;return {status,body:{ok:false,mode,reason,writes:0,...meter()}};};

// ---- status / recover over the recorded intents (one bounded listing page per call) ----
async function walkIntents(env,{runId,after,mode,clock,counter,limit}){
 const bucket=bucketOf(env);
 const startKey=after?intentKey(runId,after):'';
 const {keys,more}=await listKeysPage(bucket,intentPrefix(runId),{afterKey:startKey||undefined,limit:BACKFILL_STATUS_PAGE});
 const out={items:[],examined:0,nextCursor:after||'',hasMore:more,stopped:null,failure:null,counts:{applied:0,notApplied:0,unknown:0,inFlight:0,resumable:0,unavailable:0}};
 const settle=async(intent,body)=>{try{await appendEvent(bucket,intent,runId,body);return null;}catch(error){return codeOf(error);}};
 for(const key of keys){
  if(counter&&counter.n+ENTRY_ESTIMATE>limit){out.stopped='d1_query_budget';out.hasMore=true;break;}
  const requestId=key.slice(intentPrefix(runId).length,-'.json'.length);
  let intent,recordedState;
  try{
   intent=assertScoped(await checkIntent(await readJson(bucket,key)));
   if(!scopedTo(intent,runId)||intent.requestId!==requestId)throw failed('checkpoint_corrupt');
   recordedState=stateOfEvents(await readEvents(bucket,intent,runId));
  }catch(error){
   const code=codeOf(error);
   if(code===BACKFILL_V1_OUT_OF_SCOPE){out.counts.unavailable++;out.items.push({requestId,state:'unavailable',code});out.examined++;out.nextCursor=requestId;continue;}
   out.failure=code;out.stopped=code;break;
  }
  let classification;
  try{classification=await recoverLocalizationReconcile(env,{intent});}
  catch(error){
   if(budgetHitOf(error)){out.stopped='d1_query_budget';out.hasMore=true;break;}
   out.counts.unavailable++;out.items.push({filmId:intent.id,requestId,digest:intent.digest,version:intent.version,recordedState,state:'unavailable',code:codeOf(error)});out.examined++;out.nextCursor=requestId;continue;
  }
  const disposition=effectiveDisposition(classification,clock());
  const item={filmId:intent.id,requestId,digest:intent.digest,version:intent.version,recordedState,disposition,classification:{state:classification.state,reason:classification.reason||null,receiptState:classification.receiptState??null,nextAttemptAt:classification.nextAttemptAt??null,revision:classification.revision??null}};
  if(mode==='recover'&&recordedState!=='applied'&&recordedState!=='restored'){
   if(disposition==='applied'){
    const settleError=await settle(intent,{state:'applied',receiptState:'applied',via:'recover'});
    item.settled=settleError?null:'applied';if(settleError)item.settleError=settleError;
   }else if(disposition==='not_applied'){
    // Terminal definite no effect (abandoned receipt, or no receipt ever reserved): settle once. An intent
    // already recorded not_applied stays exactly as it is — repeated recover never appends or reopens it, even
    // when the raw image classification has since moved on (it remains diagnostic only, below).
    if(recordedState!=='not_applied'){
     const settleError=await settle(intent,{state:'not_applied',errorClass:classification.receiptState==='abandoned'?'abandoned':classification.reason||null,receiptState:classification.receiptState??null,via:'recover'});
     item.settled=settleError?null:'not_applied';if(settleError)item.settleError=settleError;
    }
   }else if(disposition==='in_flight'){
    item.state='in_flight';
   }else if(disposition==='resumable'){
    // A due pending/failed/unknown receipt: the same intent must be resumed through its existing receipt
    // (`resume_intent`), never settled around and never replaced by a fresh intent. Reported, not settled.
    item.state='resumable';
   }else{
    const settleError=await settle(intent,{state:'unknown',errorClass:classification.reason||null,receiptState:classification.receiptState??null,via:'recover'});
    item.settled=settleError?null:'unknown';if(settleError)item.settleError=settleError;
   }
  }
  if(disposition==='applied')out.counts.applied++;
  else if(disposition==='not_applied')out.counts.notApplied++;
  else if(disposition==='unknown')out.counts.unknown++;
  else if(disposition==='in_flight')out.counts.inFlight++;
  else if(disposition==='resumable')out.counts.resumable++;
  out.items.push(item);out.examined++;out.nextCursor=requestId;
 }
 return out;
}

// args: {mode?:'parity'|'status'|'apply_page'|'recover'|'resume_intent'|'restore' (omitted means the read-only parity), confirmGo?,
// runId?, after?, requestCursor?, sortAfter?, termAfter?, limit?, writeCap?, requestId? (restore),
// expectedFilmPersonGeneration?, expectedSchemaVersion?, expectedOwnerReviewGeneration?, expectedOwnerReviewWrites?
// (apply_page and restore)}. options: {now?, queryLimit? (tests)}. Returns {status, body}.
export async function handleFilmSearchBackfillTool(env,args={},{now,queryLimit,titlePolicy}={}){
 if(!args||typeof args!=='object'||Array.isArray(args))return {status:400,body:{ok:false,reason:'invalid'}};
 const mode=args.mode===undefined?'parity':args.mode;
 if(!BACKFILL_MODES.includes(mode))return {status:400,body:{ok:false,reason:'invalid_mode'}};
 if(args.confirmGo!==undefined&&typeof args.confirmGo!=='boolean')return {status:400,body:{ok:false,reason:'invalid_confirm'}};
 const clock=clockOf(now);
 const limit=Number.isInteger(queryLimit)&&queryLimit>0?queryLimit:BACKFILL_D1_QUERY_LIMIT;
 const invalidReadOnly=()=>{return {status:400,body:{ok:false,reason:'invalid_arguments_for_read_only_mode'}};};
 // parity: the read-only full-catalog comparison of AIR-876, metered by the diagnosis itself.
 if(mode==='parity'){
  if(args.confirmGo!==undefined||args.runId!==undefined||args.requestId!==undefined||args.requestCursor!==undefined||args.limit!==undefined||args.writeCap!==undefined||Object.keys(args).some(name=>name.startsWith('expected')))return invalidReadOnly();
  if(!validCursor(args.after)||!validCursor(args.sortAfter)||!validCursor(args.termAfter))return {status:400,body:{ok:false,reason:'invalid_cursor'}};
  try{
   const report=await diagnoseFilmSearchParity(env,{after:args.after,sortAfter:args.sortAfter,termAfter:args.termAfter,now:clock,titlePolicy});
   return {status:200,body:{ok:true,mode,sideEffects:'none',...report}};
  }catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error)}};}
 }
 // status: read-only bounded classification of the recorded intents of one run.
 if(mode==='status'){
  if(args.confirmGo!==undefined||args.requestId!==undefined||args.limit!==undefined||args.writeCap!==undefined||args.sortAfter!==undefined||args.termAfter!==undefined||args.after!==undefined||Object.keys(args).some(name=>name.startsWith('expected')))return invalidReadOnly();
  if(!validRunId(args.runId))return {status:400,body:{ok:false,reason:'invalid_run_id'}};
  const cursor=args.requestCursor;
  if(cursor!==undefined&&!validRequestId(cursor))return {status:400,body:{ok:false,reason:'invalid_request_cursor'}};
  let metered;
  try{metered=countedEnv(env,{limit});}catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error)}};}
  const meter=()=>({d1Queries:metered.counter.n,d1QueryLimit:limit});
  try{
   const pins=await readPins(metered.env);
   const walk=await walkIntents(metered.env,{runId:args.runId,after:cursor||'',mode,clock,counter:metered.counter,limit});
   return {status:walk.failure?503:200,body:{ok:!walk.failure&&walk.counts.resumable===0,mode,runId:args.runId,failure:walk.failure,pins:publicPins(pins),...walk,...meter()}};
  }catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),...meter()}};}
 }
 // Every remaining mode writes (D1 effects, or checkpoint settlements in recover) and needs confirmGo.
 if(args.confirmGo!==true)return {status:400,body:{ok:false,reason:'confirm_required',writes:mode==='recover'?null:0}};
 if(!validRunId(args.runId))return {status:400,body:{ok:false,reason:'invalid_run_id',writes:0}};
 // apply_page: ONE bounded replanning pass of the existing reconciler over the page after `after`.
 if(mode==='apply_page'){
  if(args.requestId!==undefined||args.requestCursor!==undefined||args.sortAfter!==undefined||args.termAfter!==undefined)return {status:400,body:{ok:false,reason:'invalid_arguments_for_apply_page',writes:0}};
  if(!validCursor(args.after))return {status:400,body:{ok:false,reason:'invalid_cursor',writes:0}};
  const invalid=pinArgsError(args);
  if(invalid)return {status:400,body:{ok:false,reason:invalid,writes:0}};
  const pageLimit=args.limit===undefined?RECONCILE_EXAMINE_DEFAULT:args.limit;
  const pageWriteCap=args.writeCap===undefined?RECONCILE_WRITE_DEFAULT:args.writeCap;
  if(!Number.isInteger(pageLimit)||pageLimit<1||pageLimit>RECONCILE_EXAMINE_MAX||!Number.isInteger(pageWriteCap)||pageWriteCap<1||pageWriteCap>RECONCILE_WRITE_MAX)return {status:400,body:{ok:false,reason:'invalid_page_size',writes:0}};
  let metered;
  try{metered=countedEnv(env,{limit});}catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:0}};}
  const meter=()=>({d1Queries:metered.counter.n,d1QueryLimit:limit});
  const meteredEnv={...metered.env,gateReuse:createGateReuse()};
  let pins;
  try{pins=await readPins(meteredEnv);}catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:0,...meter()}};}
  if(!pins.ready)return {status:409,body:{ok:false,mode,reason:'authority_not_ready',writes:0,pins:publicPins(pins),...meter()}};
  const mismatched=pinMismatch(pins,args);
  if(mismatched.length)return {status:409,body:{ok:false,mode,reason:'pins_mismatch',writes:0,mismatched,pins:publicPins(pins),...meter()}};
  try{await assertEffectGate(meteredEnv);}catch(error){return gateErrorReply(error,mode,meter);}
  let port;
  try{port=backfillCheckpoint(meteredEnv,{runId:args.runId});}catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:0,...meter()}};}
  let run;
  try{run=await applyLocalizationReconcile(meteredEnv,{runId:args.runId,checkpoint:port,after:args.after,limit:pageLimit,writeCap:pageWriteCap,now:clock,approvedPins:approvedOf(pins),titlePolicy});}
  catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:null,...meter()}};}
  const brief=intent=>({filmId:intent.id,requestId:intent.requestId,digest:intent.digest,version:intent.version});
  return {status:200,body:{ok:run.stopped===null,mode,runId:args.runId,examined:run.examined,cursor:run.cursor,hasMore:run.hasMore,stopped:run.stopped,error:run.error||null,failedId:run.failedId||null,written:run.written.map(brief),uncertain:run.uncertain.map(brief),moved:run.moved,held:run.held,noop:run.noop,indexStale:run.indexStale,absent:run.absent,pins:publicPins(pins),...meter()}};
 }
 // recover: durably settle the classification of one bounded page of recorded intents; writes no D1 row.
 if(mode==='recover'){
  if(args.requestId!==undefined||args.limit!==undefined||args.writeCap!==undefined||args.sortAfter!==undefined||args.termAfter!==undefined||args.after!==undefined||Object.keys(args).some(name=>name.startsWith('expected')))return {status:400,body:{ok:false,reason:'invalid_arguments_for_recover',writes:null}};
  const cursor=args.requestCursor;
  if(cursor!==undefined&&!validRequestId(cursor))return {status:400,body:{ok:false,reason:'invalid_request_cursor',writes:null}};
  let metered;
  try{metered=countedEnv(env,{limit});}catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:null}};}
  const meter=()=>({d1Queries:metered.counter.n,d1QueryLimit:limit});
  try{
   const pins=await readPins(metered.env);
   const walk=await walkIntents(metered.env,{runId:args.runId,after:cursor||'',mode,clock,counter:metered.counter,limit});
   return {status:walk.failure?503:200,body:{ok:!walk.failure&&walk.counts.resumable===0,mode,runId:args.runId,failure:walk.failure,pins:publicPins(pins),...walk,...meter()}};
  }catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:null,...meter()}};}
 }
 // resume_intent: ONE already-recorded intent resumed through its OWN existing receipt (the reconciler's resume
 // path under fresh pins). This is the only way a due pending/failed/unknown receipt behind a recorded intent is
 // retired or replayed; a fresh intent for that Film is refused at record time while this one is unsettled.
 if(mode==='resume_intent'){
  if(args.requestId===undefined||!validRequestId(args.requestId))return {status:400,body:{ok:false,reason:'invalid_request_id',writes:0}};
  if(args.after!==undefined||args.requestCursor!==undefined||args.sortAfter!==undefined||args.termAfter!==undefined||args.limit!==undefined||args.writeCap!==undefined)return {status:400,body:{ok:false,reason:'invalid_arguments_for_resume_intent',writes:0}};
  const invalid=pinArgsError(args);
  if(invalid)return {status:400,body:{ok:false,reason:invalid,writes:0}};
  let metered;
  try{metered=countedEnv(env,{limit});}catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:0}};}
  const meter=()=>({d1Queries:metered.counter.n,d1QueryLimit:limit});
  const meteredEnv={...metered.env,gateReuse:createGateReuse()};
  let pins,entry;
  try{pins=await readPins(meteredEnv);entry=await readBackfillIntent(meteredEnv,{runId:args.runId,requestId:args.requestId});}
  catch(error){return {status:409,body:{ok:false,mode,reason:codeOf(error),writes:0,...meter()}};}
  if(!pins.ready)return {status:409,body:{ok:false,mode,reason:'authority_not_ready',writes:0,pins:publicPins(pins),...meter()}};
  const mismatched=pinMismatch(pins,args);
  if(mismatched.length)return {status:409,body:{ok:false,mode,reason:'pins_mismatch',writes:0,mismatched,pins:publicPins(pins),...meter()}};
  const intent=entry.intent;
  const brief={filmId:intent.id,requestId:intent.requestId,digest:intent.digest,recordedState:entry.state};
  const port=backfillCheckpoint(meteredEnv,{runId:args.runId});
  const settleVia=async body=>{try{await port.settle(intent,body);return null;}catch(error){return codeOf(error);}};
  if(entry.state==='restored')return {status:200,body:{ok:true,mode,...brief,state:'restored',alreadyApplied:true,writes:0,pins:publicPins(pins),...meter()}};
  let proof;
  try{proof=await proveRecoveryNow(meteredEnv,{intent,runId:BACKFILL_RESTORE_RUN_ID});}
  catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:null,...brief,...meter()}};}
  const {apply,restore}=proof;
  if(restore.state==='applied'){
   const settleError=entry.state==='restored'?null:await settleVia({state:'restored',via:'restore'});
   return {status:200,body:{ok:settleError===null,mode,...brief,state:'restored',alreadyApplied:true,writes:0,settleError,pins:publicPins(pins),...meter()}};
  }
  if(apply.state==='applied'){
   const settleError=entry.state==='applied'?null:await settleVia({state:'applied',receiptState:'applied',via:'recover'});
   return {status:200,body:{ok:settleError===null,mode,...brief,state:'applied',alreadyApplied:true,writes:0,settleError,pins:publicPins(pins),...meter()}};
  }
  const disposition=effectiveDisposition(apply,clock());
  // Terminal dispositions owe no attempt (checkpoint-only settlements): a terminally
  // abandoned receipt, and a moved intent that never reserved a receipt, are definite no effect — settled here
  // without opening or replaying anything, under the same ONE disposition status/recover use.
  if(disposition==='not_applied'){
   const settleError=entry.state==='not_applied'?null:await settleVia({state:'not_applied',errorClass:apply.receiptState==='abandoned'?'abandoned':apply.reason||null,receiptState:apply.receiptState??null,via:'recover'});
   return {status:200,body:{ok:settleError===null,mode,...brief,state:'not_applied',writes:0,settleError,recordedState:settleError?entry.state:'not_applied',pins:publicPins(pins),...meter()}};
  }
  // From here a NEW D1 effect would be required: the dark contract applies exactly as for apply_page/restore.
  try{await assertEffectGate(meteredEnv);}catch(error){return {...gateErrorReply(error,mode,meter),body:{...gateErrorReply(error,mode,meter).body,...brief,pins:publicPins(pins)}};}
  if(disposition==='in_flight')return {status:409,body:{ok:false,mode,reason:'intent_in_flight',writes:null,...brief,nextAttemptAt:apply.nextAttemptAt??null,pins:publicPins(pins),...meter()}};
  if(disposition!=='resumable')return {status:409,body:{ok:false,mode,reason:'intent_unknown',writes:null,...brief,applyState:apply.state,applyReason:apply.reason||null,pins:publicPins(pins),...meter()}};
  let result;
  try{result=await resumeLocalizationReconcile(meteredEnv,{intent,checkpoint:port,now:clock,approvedPins:approvedOf(pins),titlePolicy});}
  catch(error){
   const reason=codeOf(error);
   // A checkpoint record failure permits no write at all (proven no effect); anything else is unproved.
   return {status:503,body:{ok:false,mode,reason,writes:reason==='localization_checkpoint_failed'?0:null,...brief,pins:publicPins(pins),...meter()}};
  }
  if(result.state==='applied'){
   const fresh=result.ran===true&&result.already!==true;
   return {status:200,body:{ok:!result.settleError,mode,...brief,state:'applied',...(fresh?{writes:1}:{alreadyApplied:true,writes:0}),settleError:result.settleError||null,pins:publicPins(pins),...meter()}};
  }
  // Report the durable checkpoint state the attempt actually reached (a retryable refusal behind a live failed
  // receipt is settled `unknown` by the port boundary, never a terminal not_applied): an abandoned outcome that
  // the port recorded as definite not_applied is a completed disposition, not an in-flight wait.
  const finalEntry=await readBackfillIntent(meteredEnv,{runId:args.runId,requestId:args.requestId}).catch(()=>entry);
  if(finalEntry.state==='not_applied')return {status:200,body:{ok:true,mode,...brief,state:'not_applied',writes:0,reason:result.errorClass||null,recordedState:'not_applied',pins:publicPins(pins),...meter()}};
  if(result.waiting)return {status:409,body:{ok:false,mode,reason:'intent_in_flight',writes:null,...brief,recordedState:finalEntry.state,receiptState:result.receiptState||null,pins:publicPins(pins),...meter()}};
  return {status:409,body:{ok:false,mode,reason:result.errorClass||'intent_not_applied',writes:result.state==='not_applied'?0:null,...brief,state:finalEntry.state,recordedState:finalEntry.state,settleError:result.settleError||null,pins:publicPins(pins),...meter()}};
 }
 // restore: ONE Film back to its recorded index pre-image, from its applied version 2 intent, under fresh pins.
 if(args.requestId===undefined||!validRequestId(args.requestId))return {status:400,body:{ok:false,reason:'invalid_request_id',writes:0}};
 if(args.after!==undefined||args.requestCursor!==undefined||args.sortAfter!==undefined||args.termAfter!==undefined||args.limit!==undefined||args.writeCap!==undefined)return {status:400,body:{ok:false,reason:'invalid_arguments_for_restore',writes:0}};
 const invalid=pinArgsError(args);
 if(invalid)return {status:400,body:{ok:false,reason:invalid,writes:0}};
 let metered;
 try{metered=countedEnv(env,{limit});}catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:0}};}
 const meter=()=>({d1Queries:metered.counter.n,d1QueryLimit:limit});
 const meteredEnv={...metered.env,gateReuse:createGateReuse()};
 let pins,entry;
 try{pins=await readPins(meteredEnv);entry=await readBackfillIntent(meteredEnv,{runId:args.runId,requestId:args.requestId});}
 catch(error){return {status:409,body:{ok:false,mode,reason:codeOf(error),writes:0,...meter()}};}
 if(!pins.ready)return {status:409,body:{ok:false,mode,reason:'authority_not_ready',writes:0,pins:publicPins(pins),...meter()}};
 const mismatched=pinMismatch(pins,args);
 if(mismatched.length)return {status:409,body:{ok:false,mode,reason:'pins_mismatch',writes:0,mismatched,pins:publicPins(pins),...meter()}};
 const intent=entry.intent;
 const brief={filmId:intent.id,requestId:intent.requestId,digest:intent.digest,recordedState:entry.state};
 if(entry.state!=='applied'&&entry.state!=='restored')return {status:409,body:{ok:false,mode,reason:'intent_not_applied',writes:0,...brief,pins:publicPins(pins),...meter()}};
 let proof;
 try{proof=await proveRecoveryNow(meteredEnv,{intent,runId:BACKFILL_RESTORE_RUN_ID});}
 catch(error){return {status:503,body:{ok:false,mode,reason:codeOf(error),writes:null,...brief,...meter()}};}
 const {apply,restore}=proof;
 const settleRestored=async()=>{try{await backfillCheckpoint(meteredEnv,{runId:args.runId}).settle(intent,{state:'restored',via:'restore'});return null;}catch(error){return codeOf(error);}};
 if(restore.state==='applied'){
  const settleError=entry.state==='restored'?null:await settleRestored();
  return {status:200,body:{ok:settleError===null,mode,...brief,state:'restored',alreadyApplied:true,writes:0,settleError,pins:publicPins(pins),...meter()}};
 }
 // `restore` proves the recovery state first (`proveRecoveryNow` reads the index image of a version 2 intent), so with the 0060 tables missing it refuses typed BEFORE the receipt is classified and before the effect gate:
 // an already-restored receipt is NOT replayed without the tables here. Only `resume_intent` has an image-independent short circuit (the checkpoint already records the intent `restored`). A NEW restore effect then needs the
 // present schema, exactly as apply_page does.
 try{await assertEffectGate(meteredEnv);}catch(error){return gateErrorReply(error,mode,meter);}
 if(inFlightOf(restore,clock()))return {status:409,body:{ok:false,mode,reason:'restore_in_flight',writes:null,...brief,pins:publicPins(pins),...meter()}};
 const eligible=apply.state==='applied'&&apply.revision===intent.postRevision&&apply.rowIsPostImage===true&&apply.indexIsPostImage===true&&restore.state==='not_applied';
 if(!eligible)return {status:409,body:{ok:false,mode,reason:restore.state==='unknown'?'restore_unknown':'localization_restore_moved',writes:0,...brief,applyState:apply.state,restoreState:restore.state,pins:publicPins(pins),...meter()}};
 let outcome=null,errorCode=null;
 try{outcome=await restoreLocalizationReconcile(meteredEnv,{runId:BACKFILL_RESTORE_RUN_ID,token:intent,now:clock,approvedPins:approvedOf(pins),titlePolicy});}
 catch(error){errorCode=codeOf(error);}
 if(outcome?.state==='applied'){
  const settleError=await settleRestored();
  const fresh=outcome.ran===true&&outcome.already!==true;
  return {status:200,body:{ok:settleError===null,mode,...brief,state:'restored',...(fresh?{writes:1}:{alreadyApplied:true,writes:0}),settleError,pins:publicPins(pins),...meter()}};
 }
 if(outcome&&outcome.ran===false)return {status:409,body:{ok:false,mode,reason:'restore_in_flight',writes:null,...brief,pins:publicPins(pins),...meter()}};
 if(!errorCode)errorCode=outcome?.errorClass||outcome?.reason||outcome?.state||'unclassified';
 let after;
 try{after=await recoverRestoreLocalization(meteredEnv,{intent,runId:BACKFILL_RESTORE_RUN_ID});}catch{after={state:'unknown'};}
 if(after.state==='applied'){
  const settleError=await settleRestored();
  return {status:200,body:{ok:settleError===null,mode,...brief,state:'restored',recoveredAfterError:true,effectProved:true,writes:null,settleError,pins:publicPins(pins),...meter()}};
 }
 if(inFlightOf(after,clock()))return {status:409,body:{ok:false,mode,reason:'restore_in_flight',writes:null,...brief,pins:publicPins(pins),...meter()}};
 if(definiteNoEffect(after))return {status:409,body:{ok:false,mode,reason:errorCode||'restore_not_applied',writes:0,...brief,pins:publicPins(pins),...meter()}};
 return {status:409,body:{ok:false,mode,reason:'restore_unknown',writes:null,...brief,error:errorCode,pins:publicPins(pins),...meter()}};
}
