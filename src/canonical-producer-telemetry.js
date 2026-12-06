// ADR 0238 decision 9 (AIR-772 stage 2, telemetry slice): bounded, typed, privacy-safe events that MEASURE the Producer recovery latency and deduplicate its notices.
//
// Pure functions only: no D1 read, no write, no clock of their own. Every event is built from facts the caller ALREADY holds at a CONFIRMED durable transition (the chain row before and after it), so the
// telemetry adds no statement, no subrequest and no lease time to any path, and never changes a recovery decision, cap, cadence or batch. It is emitted after the transition committed, never from an attempt or
// from a lost acknowledgement. A fact that is not known is `null` (never zero, never a guess): a latency is reported only when both of its ends are real timestamps.
//
// Fields (all optional facts are null when unknown):
//   onsetAt              the first observable signal: the stop's `at` (`updated_at` of the stopped row), `lease_expires_at` + the boundary margin for a dead owner, or the release/complete `updated_at`; NEVER the attempt start
//   onsetSource          'stop' | 'lease_expiry' | 'release' | 'complete' | null (which signal onsetAt is)
//   attemptStartedAt     the durable transition that started the attempt (a restart/takeover/relaunch/reopen `at`)
//   platformTimeoutMs    the Workflow step timeout, a platform constant reported apart; platformRetryMs its first retry delay (the retry policy of the workflow entry)
//   notBefore            the stored `next_attempt_at` of the stopped row, dueDelayMs how long after it the restart happened (null when no gate was stored)
//   onsetToAttemptMs     attemptStartedAt - onsetAt
//   claimedAt            the claim's `at`, claimDelayMs claimedAt - attemptStartedAt
//   firstDurableProgressAt  always null in stage 2: no cheap durable source exists without a new read (see the runbook); `progressAdvanced` is the honest upper bound at the epoch end
//   recoveryAttempts, identityRestarts, class, transition, progressGeneration/progressPass/progressMark (baseline of 3.1; null unless the schema is proven new)
// No Film, id list, programme run id, SQL or payload is ever included: the join key is `corr`, a short hash of (P, epoch), and `epoch`.
import {ledgerStateOf} from './canonical-producer-fence.js';

export const TELEMETRY_SCHEMA_VERSION=1;
// The Workflow entry runs the `work` step with `timeout: 600000` and `retries: {limit: 5, delay: '10 seconds', backoff: 'exponential'}` (build.mjs); tests/canonical-producer-telemetry.mjs asserts both constants against it.
export const PLATFORM_TIMEOUT_MS=600000;
export const PLATFORM_RETRY_MS=10000;
export const TELEMETRY_TRANSITIONS=Object.freeze(['takeover','relaunch','recover','reopen','identity_restart']);
export const EPOCH_END_RESULTS=Object.freeze(['handoff','complete','stopped']);
const CLASSES=new Set(['transient','authority','terminal','receipt','fail_closed','exhausted']);
const CODE=/^[a-z][a-z_0-9]{0,59}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

const stamp=value=>{
 if(typeof value!=='string'||!ISO.test(value))return null;
 const ms=Date.parse(value);
 return Number.isFinite(ms)?ms:null;
};
const iso=value=>{const ms=stamp(value);return ms===null?null:new Date(ms).toISOString();};
const count=value=>Number.isInteger(value)&&value>=0?value:null;
const delta=(later,earlier)=>{
 const a=stamp(later),b=stamp(earlier);
 return a===null||b===null?null:a-b;
};
const code=value=>typeof value==='string'&&CODE.test(value)?value:null;
const klass=value=>CLASSES.has(value)?value:null;

// A short, non-reversible join key of (P, epoch): FNV-1a 32 bit of the programme run id, in hex, then the epoch. It correlates the events of one epoch without carrying the raw id.
export function correlationKey(programmeRunId,epoch){
 let hash=0x811c9dc5;
 const text=String(programmeRunId??'');
 for(let i=0;i<text.length;i++){hash^=text.charCodeAt(i);hash=Math.imul(hash,0x01000193)>>>0;}
 const e=Number.isInteger(Number(epoch))&&Number(epoch)>=0?Number(epoch):0;
 return 'p'+hash.toString(16).padStart(8,'0')+'e'+e;
}

// The baseline of 3.1 and the ledger count exist only under a PROVEN new schema; under old or invalid they are null, never zero.
function ledgerFacts(chain){
 const ledger=ledgerStateOf(chain);
 if(ledger!=='new')return {ledger,identityRestarts:null,progressGeneration:null,progressPass:null,progressMark:null};
 return {ledger,identityRestarts:count(chain.identity_restarts),progressGeneration:count(chain.progress_generation),progressPass:count(chain.progress_pass),progressMark:count(chain.progress_mark)};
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

// The confirmed restart/takeover/relaunch/reopen: `before` is the chain row the reconcile read, `after` the pending chain the transition returned, `at` the transition's own timestamp.
export function recoveryTransitionEvent({transition,before,after,at,marginMs}={}){
 if(!TELEMETRY_TRANSITIONS.includes(transition)||!after||after.owner_state!=='pending')return null;
 const {onsetAt,onsetSource}=onsetOf(before,marginMs);
 const attemptStartedAt=iso(at);
 const notBefore=iso(before?.next_attempt_at);
 return {event:'canonical_producer_recovery_transition',v:TELEMETRY_SCHEMA_VERSION,corr:correlationKey(after.programme_run_id,after.owner_epoch),epoch:count(Number(after.owner_epoch)),transition,
  class:klass(before?.recovery_class??after.recovery_class),stoppedBy:before?.owner_state==='stopped'?code(before.stopped_by):null,
  onsetAt,onsetSource,attemptStartedAt,platformTimeoutMs:PLATFORM_TIMEOUT_MS,platformRetryMs:PLATFORM_RETRY_MS,notBefore,dueDelayMs:notBefore===null?null:delta(attemptStartedAt,notBefore),
  onsetToAttemptMs:delta(attemptStartedAt,onsetAt),recoveryAttempts:count(after.recovery_attempts),...ledgerFacts(after)};
}

// The confirmed claim: `pending` is the row the claim started from (its `updated_at` is the durable start of the attempt), `claimed` the row it returned.
export function claimEvent({pending,claimed,at}={}){
 if(!claimed||claimed.owner_state!=='active')return null;
 const attemptStartedAt=iso(pending?.updated_at);
 const claimedAt=iso(at);
 return {event:'canonical_producer_claimed',v:TELEMETRY_SCHEMA_VERSION,corr:correlationKey(claimed.programme_run_id,claimed.owner_epoch),epoch:count(Number(claimed.owner_epoch)),
  class:klass(pending?.recovery_class),attemptStartedAt,claimedAt,claimDelayMs:delta(claimedAt,attemptStartedAt),recoveryAttempts:count(claimed.recovery_attempts),...ledgerFacts(claimed)};
}

// The streak of ADR 0208 (`streak_started_at`, kept by `COALESCE` at every stop and never cleared by a completion) gives exactly one notice at the ONSET of a streak and one on RECOVERY:
// onset = this epoch's confirmed stop is the first of the streak (the row held no streak at the claim); recovery = this epoch completed a chain that carried a streak. A retry inside a streak
// (stop with a streak already stored, handoff, takeover) is neither. Stage 3 accounting (a streak that restarts after a completion) is NOT claimed here: the stored value is not cleared today.
export function streakNotice({result,claimed}={}){
 if(!EPOCH_END_RESULTS.includes(result))return null;
 const hadStreak=iso(claimed?.streak_started_at)!==null;
 if(result==='stopped'&&!hadStreak)return 'onset';
 if(result==='complete'&&hadStreak)return 'recovery';
 return null;
}

// The end of one epoch (handoff, complete or a certified stop), from the row at the claim and the clock at the end. `progressAdvanced` is an upper bound of "some durable progress happened in this epoch":
// the baseline mark/pass seeded at the end (handoff/restart under the proven new schema) against the one the claim saw. Null when either is unknown or the schema is not proven new.
export function epochEndEvent({result,claimed,ended,at}={}){
 if(!EPOCH_END_RESULTS.includes(result)||!claimed)return null;
 const start=ledgerFacts(claimed);
 const end=ended?ledgerFacts(ended):null;
 let progressAdvanced=null;
 if(start.ledger==='new'&&end&&end.ledger==='new'&&start.progressMark!==null&&end.progressMark!==null){
  progressAdvanced=end.progressMark>start.progressMark||(end.progressPass!==null&&start.progressPass!==null&&end.progressPass>start.progressPass);
 }
 const event={event:'canonical_producer_epoch_end',v:TELEMETRY_SCHEMA_VERSION,corr:correlationKey(claimed.programme_run_id,claimed.owner_epoch),epoch:count(Number(claimed.owner_epoch)),
  transition:result,at:iso(at),class:klass(ended?.recovery_class??claimed.recovery_class),recoveryAttempts:count((ended??claimed).recovery_attempts),
  platformTimeoutMs:PLATFORM_TIMEOUT_MS,platformRetryMs:PLATFORM_RETRY_MS,firstDurableProgressAt:null,progressAdvanced,baselineGeneration:start.progressGeneration,baselinePass:start.progressPass,baselineMark:start.progressMark,
  ...(end?{endPass:end.progressPass,endMark:end.progressMark}:{}),ledger:start.ledger,notice:streakNotice({result,claimed})};
 return event;
}

// The one emitter: a structured console line. A telemetry failure is never part of a transition.
export function emitTelemetry(event,write=line=>console.log(line)){
 if(!event)return false;
 try{write(JSON.stringify(event));return true;}catch{return false;}
}
