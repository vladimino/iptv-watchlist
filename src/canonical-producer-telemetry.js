// ADR 0238 decision 9 (AIR-772 stage 2, telemetry slice): bounded, typed, privacy-safe events that MEASURE the Producer recovery latency.
//
// Pure functions only: no D1 read, no write, no clock of their own. Every event is built from facts the caller ALREADY holds at a CONFIRMED durable transition (a chain row read after a committed
// batch, the acknowledged run row of a committed slice), so the telemetry adds no statement, no subrequest and no lease time to any path, and never changes a recovery decision, cap, cadence or batch.
// A fact that is not known is `null` (never zero, never a guess): a latency exists only when both ends are real durable timestamps and it is not negative.
//
// OBSERVATION CONTRACT (at-least-once, not exactly-once). Logs are not an outbox. A Workflow replay re-runs the instance body, so an event may be emitted again; every event therefore carries a stable `eid`
// (the correlation key plus the event kind) and ONLY durable facts or facts captured in a cached step result, never a fresh wall-clock `now`, so a repeated emission is byte-identical and a reader
// de-duplicates on `eid`. A transition that this execution did not itself commit (an existing claim, an existing successor, a row read back after an uncertain write) is reported with `observed: true`
// and the stored timestamp, or null; it is never presented as a fresh transition.
//
// Fields (all optional facts are null when unknown):
//   eid / corr / epoch      stable event identity, the wide pseudonymous join key of (P, epoch), and the epoch (a positive integer; anything else yields NO event)
//   onsetAt / onsetSource   the first observable signal of a recovery: a stop's `updated_at`, `lease_expires_at` + the boundary margin for a dead owner, or the release/complete `updated_at`; NEVER an attempt start
//   transitionAt            the durable admission time (`updated_at` of the pending row our CAS wrote; null unless the row proves exactly one revision past the row read)
//   notBefore / dueDelayMs  the due time of the transition (stage 3: the due function's `notBefore`; before it the stored `next_attempt_at`) and how long after it the transition committed
//   admittedAt / claimedAt  the durable pending-row time and the committed claim time (null when the claim was OBSERVED, not committed by this execution)
//   attemptStartedAt        the ACTUAL start of the work callback (wall clock of the callback, cached with the step result); null when never observed (a replay in fresh memory)
//   firstDurableProgressAt  the `updated_at` of the first ACKNOWLEDGED run row whose useful progress U grew inside one (run, pass_no); null when none was observed
//   platformTimeoutMs/RetryMs  platform constants, reported apart and never added to a latency
// No Film, id list, raw programme run id, SQL or payload is ever included.
import {ledgerStateOf} from './canonical-producer-fence.js';

export const TELEMETRY_SCHEMA_VERSION=2;
// The Workflow entry runs the `work` step with `timeout: 600000` and `retries: {limit: 5, delay: '10 seconds', backoff: 'exponential'}` (build.mjs); tests/canonical-producer-telemetry.mjs asserts both constants against it.
export const PLATFORM_TIMEOUT_MS=600000;
export const PLATFORM_RETRY_MS=10000;
export const TELEMETRY_TRANSITIONS=Object.freeze(['takeover','relaunch','recover','reopen','identity_restart']);
export const EPOCH_END_RESULTS=Object.freeze(['handoff','handoff_unverified','complete','stopped']);
const CLASSES=new Set(['transient','authority','terminal','receipt','fail_closed','exhausted']);
// A stop cause is emitted only when it is a code the Producer itself can store: the classified codes of the run layer plus the chain's own stop codes. A well-formed but unknown value is dropped to null.
export const CHAIN_STOP_CODES=Object.freeze(['producer_budget_infeasible','producer_cas_lost','producer_chain_epoch_cap','producer_fence_missing','producer_generation_superseded','producer_identity_ambiguous','producer_identity_bounded',
 'producer_identity_ledger_refused','producer_identity_redirect_chain','producer_identity_unreadable','producer_identity_unresolved','producer_input_superseded','producer_input_unstable','producer_marker_unreadable',
 'producer_membership_marker_unreadable','producer_membership_unreadable','producer_no_progress','producer_not_held','producer_not_owner','producer_outcome_schema_invalid','producer_outcome_schema_unreadable','producer_outcome_unreadable',
 'producer_replan_unavailable','producer_run_unreadable','producer_slice_commit_failed','producer_source_generation_mismatch','producer_stop_unverified','producer_storage','producer_store_missing','producer_strike_commit_failed',
 'producer_timeout','producer_transport','producer_work_replayed']);
// The classified run codes (the keys of the run layer classification table, whose module only the store and the driver may import). A drift guard in
// tests/canonical-producer-telemetry.mjs asserts this list equals the module's keys.
export const RUN_STOP_CODES=Object.freeze([
 'absent','baseline_over_capacity','canonical_producer_invalid','credit_ordinal_conflict','credits_absent_from_source','dictionary_identity_ambiguous','dictionary_source_ambiguous',
 'film_metadata_attributed','film_metadata_hold','film_metadata_locked','film_metadata_rejected','film_person_baseline_not_verified','film_person_bounded','film_person_data_conflict',
 'film_person_fence','film_person_held','film_person_identity_conflict','film_person_invalid','film_person_membership_closed','film_person_membership_owned','film_person_metadata_locked',
 'film_person_not_open','film_person_not_projector','film_person_precondition','film_person_redirect','film_person_redirect_conflict','film_person_reference','film_person_removed',
 'film_person_retirement_history','film_person_revision_conflict','film_person_run_mismatch','film_person_transition','film_person_unavailable','identity_collision','identity_mismatch',
 'letterboxd_epoch_fence','localization_inputs_moved','localization_invalid','localization_owner_moved','localization_owner_unavailable','localization_replay_mismatch',
 'localization_source_unavailable','needs_trusted_tmdb_id','no_identity_row','operation_key_history_exhausted','operation_key_history_oversized','operation_key_in_flight',
 'operation_key_moved','operation_key_validation_required','owner_kept','owner_review_check_failed','owner_review_inconsistent','person_credit_conflict','person_key_claim_conflict','person_role_collision','producer_cas_lost',
 'producer_identity_ambiguous','producer_identity_redirect_chain','producer_identity_unresolved','producer_marker_unreadable','producer_replan_unavailable','producer_run_unreadable','producer_slice_commit_failed','producer_source_generation_mismatch','producer_storage',
 'producer_store_missing','producer_strike_commit_failed','producer_timeout','producer_transport','receipt_atomic_required','receipt_baseline_exists','receipt_baseline_missing',
 'receipt_conflict','receipt_exists','receipt_operation_key_invalid','receipt_operation_key_missing','receipt_prior_attempt','receipt_readback_required','receipt_schema_missing',
 'receipt_state_conflict','reviewed_kept','snapshot_already_applied','unclassified','unranked_kept'
]);
const STOP_CODES=new Set([...CHAIN_STOP_CODES,...RUN_STOP_CODES]);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

const stamp=value=>{
 if(typeof value!=='string'||!ISO.test(value))return null;
 const ms=Date.parse(value);
 return Number.isFinite(ms)?ms:null;
};
const iso=value=>{const ms=stamp(value);return ms===null?null:new Date(ms).toISOString();};
const count=value=>Number.isInteger(value)&&value>=0?value:null;
const whole=value=>{const n=typeof value==='string'&&/^\d{1,9}$/.test(value)?Number(value):value;return Number.isInteger(n)&&n>=0?n:null;};
// Never negative: a clock skew or an unordered pair is unknown, not a fabricated latency.
const delta=(later,earlier)=>{
 const a=stamp(later),b=stamp(earlier);
 return a===null||b===null||a<b?null:a-b;
};
const code=value=>typeof value==='string'&&STOP_CODES.has(value)?value:null;
const klass=value=>CLASSES.has(value)?value:null;

// SHA-256, synchronous and dependency free, so the pure builders stay synchronous (no Web Crypto promise on the transition path).
const K=new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
function sha256Hex(text){
 const bytes=[];
 for(const char of String(text)){let c=char.codePointAt(0);if(c<0x80)bytes.push(c);else if(c<0x800)bytes.push(0xc0|c>>6,0x80|c&63);else if(c<0x10000)bytes.push(0xe0|c>>12,0x80|c>>6&63,0x80|c&63);else bytes.push(0xf0|c>>18,0x80|c>>12&63,0x80|c>>6&63,0x80|c&63);}
 const bits=bytes.length*8;
 bytes.push(0x80);
 while(bytes.length%64!==56)bytes.push(0);
 for(let i=7;i>=0;i--)bytes.push(i>=4?0:bits/2**(8*i)&255);
 const h=new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
 const w=new Uint32Array(64);
 const rotr=(x,n)=>x>>>n|x<<32-n;
 for(let off=0;off<bytes.length;off+=64){
  for(let i=0;i<16;i++)w[i]=(bytes[off+4*i]<<24|bytes[off+4*i+1]<<16|bytes[off+4*i+2]<<8|bytes[off+4*i+3])>>>0;
  for(let i=16;i<64;i++){const s0=rotr(w[i-15],7)^rotr(w[i-15],18)^w[i-15]>>>3;const s1=rotr(w[i-2],17)^rotr(w[i-2],19)^w[i-2]>>>10;w[i]=w[i-16]+s0+w[i-7]+s1>>>0;}
  let [a,b,c,d,e,f,g,hh]=h;
  for(let i=0;i<64;i++){
   const t1=hh+(rotr(e,6)^rotr(e,11)^rotr(e,25))+(e&f^~e&g)+K[i]+w[i]>>>0;
   const t2=(rotr(a,2)^rotr(a,13)^rotr(a,22))+(a&b^a&c^b&c)>>>0;
   hh=g;g=f;f=e;e=d+t1>>>0;d=c;c=b;b=a;a=t1+t2>>>0;
  }
  h[0]+=a;h[1]+=b;h[2]+=c;h[3]+=d;h[4]+=e;h[5]+=f;h[6]+=g;h[7]+=hh;
 }
 return [...h].map(x=>x.toString(16).padStart(8,'0')).join('');
}

// A wide pseudonymous join key of (P, epoch): the first 96 bits of SHA-256 of the programme run id, then the epoch. Assumptions, stated: it correlates the events of one epoch and nothing else; it is NOT anonymous
// (a programme run id is low entropy and guessable, so a reader who can guess candidate ids can test them) and it is NOT a secret-keyed MAC. Collision odds at 96 bits are negligible for the number of chains ever kept.
// A missing id or an epoch that is not a positive integer gives null (Number(null) is not epoch 0) and the caller emits no event.
export function correlationKey(programmeRunId,epoch){
 if(typeof programmeRunId!=='string'||programmeRunId==='')return null;
 const e=whole(epoch);
 if(e===null||e<1)return null;
 return 'p'+sha256Hex(programmeRunId).slice(0,24)+'e'+e;
}
const eventId=(corr,kind)=>corr===null?null:corr+':'+kind;

// The baseline of 3.1 exists only under a PROVEN new schema; under old or invalid it is null, never zero.
function ledgerFacts(chain){
 const ledger=ledgerStateOf(chain);
 if(ledger!=='new')return {ledger,identityRestarts:null,progressGeneration:null,progressPass:null,progressMark:null};
 return {ledger,identityRestarts:whole(chain.identity_restarts),progressGeneration:whole(chain.progress_generation),progressPass:whole(chain.progress_pass),progressMark:whole(chain.progress_mark)};
}

// Raw observational streak facts of ADR 0208 (`streak_started_at` is set by `COALESCE` at every stop and never cleared by a completion). They are NOT a notice: onset/recovery notices and per-streak accounting are
// Stage 3 state. `streakKey` is a wide pseudonymous key of (P, streak start) so a reader can group epochs of one stored streak; `streakOpenAtClaim` says whether the claimed row carried one.
function streakFacts(row){
 const startedAt=iso(row?.streak_started_at);
 if(startedAt===null||typeof row?.programme_run_id!=='string')return {streakOpenAtClaim:false,streakStartedAt:null,streakKey:null};
 return {streakOpenAtClaim:true,streakStartedAt:startedAt,streakKey:'s'+sha256Hex(row.programme_run_id+'|'+startedAt).slice(0,24)};
}

// Which signal starts the clock of a recovery: decided by the state of the row BEFORE the transition, never by the attempt.
function onsetOf(before,marginMs){
 switch(before?.owner_state){
  case 'stopped':return {onsetAt:iso(before.updated_at),onsetSource:iso(before.updated_at)?'stop':null};
  case 'pending':
  case 'active':{
   const lease=stamp(before.lease_expires_at);
   const margin=Number.isFinite(marginMs)&&marginMs>=0?marginMs:null;
   return lease===null||margin===null?{onsetAt:null,onsetSource:null}:{onsetAt:new Date(lease+margin).toISOString(),onsetSource:'lease_expiry'};
  }
  case 'released':return {onsetAt:iso(before.updated_at),onsetSource:iso(before.updated_at)?'release':null};
  case 'complete':return {onsetAt:iso(before.updated_at),onsetSource:iso(before.updated_at)?'complete':null};
  default:return {onsetAt:null,onsetSource:null};
 }
}

// The confirmed restart/takeover/relaunch/reopen. The transition is attributed only when the row read back shows EXACTLY the expected one: the same programme run, a pending chain at the next epoch and exactly one revision past
// the row the reconcile read (our CAS). Anything else (another writer moved the row) yields no event.
export function recoveryTransitionEvent({transition,before,after,marginMs,notBeforeMs}={}){
 if(!TELEMETRY_TRANSITIONS.includes(transition)||!before||!after||after.owner_state!=='pending')return null;
 if(after.programme_run_id!==before.programme_run_id)return null;
 const beforeEpoch=whole(before.owner_epoch),afterEpoch=whole(after.owner_epoch);
 if(beforeEpoch===null||afterEpoch!==beforeEpoch+1)return null;
 const corr=correlationKey(after.programme_run_id,afterEpoch);
 if(corr===null)return null;
 const exact=whole(after.revision)===(whole(before.revision)===null?-1:whole(before.revision)+1);
 const {onsetAt,onsetSource}=onsetOf(before,marginMs);
 const transitionAt=exact?iso(after.updated_at):null;
 // Stage 3: under the proven new schema the reconcile passes the DUE FUNCTION's notBefore (lease, ladder and retry floors); otherwise the stored hour-scale `next_attempt_at` as before. Unknown stays null.
 const notBefore=Number.isFinite(notBeforeMs)?new Date(notBeforeMs).toISOString():iso(before.next_attempt_at);
 return {event:'canonical_producer_recovery_transition',v:TELEMETRY_SCHEMA_VERSION,eid:eventId(corr,'transition'),corr,epoch:afterEpoch,transition,
  class:klass(before.recovery_class),stoppedBy:before.owner_state==='stopped'?code(before.stopped_by):null,
  onsetAt,onsetSource,transitionAt,transitionObserved:!exact,platformTimeoutMs:PLATFORM_TIMEOUT_MS,platformRetryMs:PLATFORM_RETRY_MS,notBefore,dueDelayMs:notBefore===null?null:delta(transitionAt,notBefore),
  onsetToTransitionMs:delta(transitionAt,onsetAt),recoveryAttempts:whole(after.recovery_attempts),...ledgerFacts(after)};
}

const IDENTITY_STOP_CODE='producer_identity_unresolved';
// ADR 0238 decision 9 (stage 3): the degradation and recovery NOTICES, derived from the DURABLE state of the streak at a confirmed transition, under a proven new schema only. The streak's `recovery_attempts` and
// `streak_started_at` change only in an epoch-creating CAS, so the row an epoch claimed carries the streak facts for that whole epoch (`before` may be that row; the epoch-creating cases additionally need the exact
// revision step). Cases:
//   degraded  (a) a recover from a durable recoverable stop (transient or receipt) whose CAS crosses the threshold upward; a takeover of a dead owner, an authority, proof-gated or relaunch restart never does by itself;
//             (b) a durable RECOVERABLE stop (transient or receipt) of the same epoch whose streak is at or above the threshold (a streak that crossed on an active takeover is represented by the durable stop that follows).
//   recovered (c) an epoch-creating CAS (restart or healthy hand-off) that resets a streak that had reached the threshold; (d) the completion of a chain whose streak had reached it.
// The key is the streak (`streak_started_at`), never a retry: the same streak gives the same `eid`, so a reader de-duplicates at-least-once logs; no outbox and no exactly-once claim. A lost observation (the
// process dies between the commit and the log) is not recoverable from here: the durable state itself stays the source of truth for the Monitor. The threshold is an observability parameter, not a gate.
export const STREAK_NOTICE_THRESHOLD=4;
export function streakNoticeEvent({before,after,threshold=STREAK_NOTICE_THRESHOLD}={}){
 if(!before||!after||after.programme_run_id!==before.programme_run_id)return null;
 if(ledgerStateOf(after)!=='new'||ledgerStateOf(before)!=='new')return null;
 const bEpoch=whole(before.owner_epoch),aEpoch=whole(after.owner_epoch);
 if(bEpoch===null||aEpoch===null)return null;
 const corr=correlationKey(after.programme_run_id,aEpoch);
 if(corr===null)return null;
 const was=whole(before.recovery_attempts),now=whole(after.recovery_attempts);
 if(was===null||now===null)return null;
 const recoverable=row=>row.owner_state==='stopped'&&(row.recovery_class==='transient'||row.recovery_class==='receipt')&&row.stopped_by!==IDENTITY_STOP_CODE;
 let kind=null,started=null;
 if(aEpoch===bEpoch+1){
  const bRev=whole(before.revision),aRev=whole(after.revision);
  if(bRev===null||aRev!==bRev+1||after.owner_state!=='pending')return null;
  if(was<threshold&&now>=threshold&&recoverable(before)){kind='degraded';started=iso(after.streak_started_at);}
  else if(was>=threshold&&now===0){kind='recovered';started=iso(before.streak_started_at);}
 }else if(aEpoch===bEpoch){
  if(recoverable(after)&&now>=threshold){kind='degraded';started=iso(after.streak_started_at);}
  else if(after.owner_state==='complete'&&was>=threshold){kind='recovered';started=iso(before.streak_started_at);}
 }
 if(kind===null||started===null)return null;
 const key='s'+sha256Hex(after.programme_run_id+'|'+started).slice(0,24);
 return {event:'canonical_producer_streak_notice',v:TELEMETRY_SCHEMA_VERSION,eid:key+':'+kind,corr,epoch:aEpoch,notice:kind,streakKey:key,streakStartedAt:started,threshold,recoveryAttempts:now,
  class:klass(after.owner_state==='stopped'?after.recovery_class:before.recovery_class),stoppedBy:code(after.owner_state==='stopped'?after.stopped_by:before.owner_state==='stopped'?before.stopped_by:null)};
}

// The facts of the claim of THIS execution. `pending` is the row the instance read before the claim; `claimed` the row the claim returned. A claim is FRESH (committed by this execution) only when the claimed row is
// exactly one revision past a PENDING row read; an existing claim observed after a replay or a lost reply is `claimObserved: true` with a null `claimedAt` (the stored `updated_at` may be a later renewal).
export function claimFacts({pending,claimed}={}){
 const wasPending=pending?.owner_state==='pending';
 const fresh=Boolean(claimed&&claimed.owner_state==='active'&&wasPending&&whole(claimed.revision)!==null&&whole(claimed.revision)===whole(pending.revision)+1);
 const admittedAt=wasPending?iso(pending.updated_at):null;
 return {admittedAt,claimedAt:fresh?iso(claimed.updated_at):null,claimObserved:!fresh};
}

export function claimEvent({pending,claimed}={}){
 if(!claimed||claimed.owner_state!=='active')return null;
 const corr=correlationKey(claimed.programme_run_id,claimed.owner_epoch);
 if(corr===null)return null;
 const facts=claimFacts({pending,claimed});
 return {event:'canonical_producer_claimed',v:TELEMETRY_SCHEMA_VERSION,eid:eventId(corr,'claimed'),corr,epoch:whole(claimed.owner_epoch),class:klass(pending?.recovery_class),...facts,
  claimDelayMs:delta(facts.claimedAt,facts.admittedAt),recoveryAttempts:whole(claimed.recovery_attempts),...streakFacts(claimed),...ledgerFacts(claimed)};
}

// The observation of one execution's progress, captured from the ACKNOWLEDGED slice commits the driver already makes (`commitSlice` returns the stored run row). Plain, bounded, JSON-serialisable (it is cached with the
// step result). U = n_applied + n_noop + n_kept of the run row (ADR 0238 3.2); n_failed, receipts, sweep settlements and the pass number are never useful progress. U is compared ONLY inside one known (run_key, pass_no).
export function newProgress(){
 return {workObserved:false,attemptStartedAt:null,slices:0,uncertainSlices:0,firstUnknown:false,sameRun:true,runKey:null,passNo:null,uStart:null,uEnd:null,firstDurableProgressAt:null,failedOnlySlices:0,durableAcks:0};
}
const usefulOf=run=>{
 const a=whole(run?.n_applied),b=whole(run?.n_noop),c=whole(run?.n_kept);
 return a===null||b===null||c===null?null:a+b+c;
};
// An UNCERTAIN slice (its reply was lost or its readback failed after a possible commit) and a readback that is not provably the intended slice (not exactly one revision past the row it started from, in the same run and
// pass) are never attributed: progress becomes unknown, and no first-progress time is claimed if an uncertain slice came before the first known growth.
function noteUncertain(progress){
 progress.uncertainSlices=Math.min(progress.uncertainSlices+1,1000);
 if(progress.firstDurableProgressAt===null)progress.firstUnknown=true;
}
export function noteSlice(progress,{before,after,uncertain}={}){
 if(!progress)return;
 if(uncertain===true||!after||!before){noteUncertain(progress);return;}
 if(whole(after.revision)===null||whole(before.revision)===null||whole(after.revision)!==whole(before.revision)+1){noteUncertain(progress);return;}
 progress.slices=Math.min(progress.slices+1,1000);
 const uBefore=usefulOf(before),uAfter=usefulOf(after);
 const runKey=typeof after?.run_key==='string'?after.run_key:null,passNo=whole(after?.pass_no);
 const consistent=runKey!==null&&passNo!==null&&before?.run_key===after.run_key&&whole(before?.pass_no)===passNo;
 if(progress.runKey===null&&progress.passNo===null&&progress.slices===1){progress.runKey=runKey;progress.passNo=passNo;progress.uStart=consistent?uBefore:null;}
 else if(progress.runKey!==runKey||progress.passNo!==passNo)progress.sameRun=false;
 if(!consistent||uBefore===null||uAfter===null){progress.sameRun=false;return;}
 progress.uEnd=uAfter;
 if(uAfter>uBefore){if(progress.firstDurableProgressAt===null&&progress.firstUnknown!==true)progress.firstDurableProgressAt=iso(after.updated_at);}
 else if(whole(after.n_failed)!==null&&whole(before.n_failed)!==null&&whole(after.n_failed)>whole(before.n_failed))progress.failedOnlySlices=Math.min(progress.failedOnlySlices+1,1000);
}
export function progressFacts(progress){
 if(!progress||progress.workObserved!==true)return {progressObserved:false,usefulProgress:null,firstDurableProgressAt:null,progressPassNo:null,usefulStart:null,usefulEnd:null,failedOnlySlices:null,sliceAcks:null,uncertainSlices:null,otherDurableAcks:null};
 const slices=count(progress.slices)??0;
 const uncertain=count(progress.uncertainSlices)??0;
 const known=progress.sameRun===true&&progress.uStart!==null&&progress.uEnd!==null&&uncertain===0;
 const firstKnown=progress.sameRun===true&&progress.firstUnknown!==true?iso(progress.firstDurableProgressAt):null;
 // No acknowledged slice in an execution that ran the work from its start AND with no uncertain slice is an observed absence of useful progress. With an uncertain slice the end value is unknown: a growth that was
 // acknowledged before it stays true, everything else is unknown. Slices that cannot be compared inside one (run, pass) are unknown.
 const usefulProgress=uncertain>0?(firstKnown!==null?true:null):slices===0?false:known?progress.uEnd>progress.uStart:null;
 return {progressObserved:true,usefulProgress,firstDurableProgressAt:firstKnown,progressPassNo:progress.sameRun===true?whole(progress.passNo):null,
  usefulStart:known?progress.uStart:null,usefulEnd:known?progress.uEnd:null,failedOnlySlices:count(progress.failedOnlySlices),sliceAcks:slices,uncertainSlices:uncertain,otherDurableAcks:Math.max(0,(count(progress.durableAcks)??0)-slices)};
}

// The end of one epoch, from the chain row at the claim and the observation cached with the work step. `end` is `{result, at, class, stoppedBy, observed}` with `at` the DURABLE timestamp of the terminal row
// (stop, hand-off, completion) or null, and class/stoppedBy those of the row that certified a stop; a result that was not a confirmed durable transition has no `end` and no event.
export function epochEndEvent({claimed,obs}={}){
 const end=obs?.end;
 if(!claimed||!end||!EPOCH_END_RESULTS.includes(end.result))return null;
 const corr=correlationKey(claimed.programme_run_id,claimed.owner_epoch);
 if(corr===null)return null;
 const start=ledgerFacts(claimed);
 const progress=progressFacts(obs?.progress);
 const attemptStartedAt=iso(obs?.progress?.attemptStartedAt);
 const claimedAt=iso(obs?.claimedAt);
 const at=iso(end.at);
 return {event:'canonical_producer_epoch_end',v:TELEMETRY_SCHEMA_VERSION,eid:eventId(corr,'epoch_end'),corr,epoch:whole(claimed.owner_epoch),transition:end.result,at,endObserved:end.observed===true,
  class:end.result==='stopped'?klass(end.class):null,stoppedBy:end.result==='stopped'?code(end.stoppedBy):null,recoveryAttempts:whole(claimed.recovery_attempts),
  platformTimeoutMs:PLATFORM_TIMEOUT_MS,platformRetryMs:PLATFORM_RETRY_MS,claimedAt,attemptStartedAt,workStartDelayMs:delta(attemptStartedAt,claimedAt),
  ...progress,baselineGeneration:start.progressGeneration,baselinePass:start.progressPass,baselineMark:start.progressMark,ledger:start.ledger,...streakFacts(claimed)};
}

// The one emitter: a structured console line. A telemetry failure is never part of a transition.
export function emitTelemetry(event,write=line=>console.log(line)){
 if(!event)return false;
 try{write(JSON.stringify(event));return true;}catch{return false;}
}
