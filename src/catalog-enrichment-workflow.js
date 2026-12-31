// AIR-605 (card C1; ADR 0219 decisions 2 and 6). The WORKFLOW SHELL of the Catalog Enrichment drainer: the instance body, the kick that wakes it, the parked wait and the reconcile that is the safety net. DORMANT: with no control row in
// `active` every entry point answers "not active" before it creates an instance, sends an event or makes a request; the dedicated reconcile cron is declared in `wrangler.jsonc` by the AIR-607 delivery and is inert while the control is
// not active (it reads the control first and returns `not_active`), and the binding does nothing while the control is inactive.
//   - ONE owner at a time: the run record (one `projection_run` row named `catalog_enrichment_run`, its `summary_json`) names the live instance and its phase, `running`, `parked` or `retired`, and moves by compare-and-swap.
//     The `projection_run` lease of the drainer stays the authority for writing; the run record only says whom to wake.
//   - NO LOST WAKEUP. Parking and retiring make their INTENT DURABLE on the run record first and only then re-check for RUNNABLE work; if any exists the intent is cancelled. `kick` commits after the causal change: `parked` sends the
//     instance a `kick` event (an event sent before the wait is buffered by the platform), `running` needs none (that instance re-checks after making its intent durable), `retired` or no live owner creates the instance,
//     and a send that throws (the instance is not running) is read as "no live owner" and creates one. A lost kick is recovered by the reconcile.
//   - A `waitForEvent` that times out THROWS and would fail the instance, so it is wrapped and the timeout is the due-time wake.
//   - HANDOVER: at the statement budget the predecessor records the successor by compare-and-swap, creates it (idempotent by id) and stops; the successor writes only after it acquires its own lease.
import {backgroundHeld,backgroundPaused,ownerRunEnv} from './background-pause.js';
import {drain,hasRunnableWork,idleProof,BUDGET,DEFER_MINUTES,countingEnv} from './catalog-enrichment-drain.js';
import {readControl,readUniversal} from './catalog-enrichment-store.js';
import {raisedPace,timerSleep} from './d1-pacing.js';
import {closeHourlyEpisodeProgress,deliverEpisodes,sealEpisode,readAttemptGenChecked} from './catalog-enrichment-episode-d1.js';

// Delivery is separate from sealing (ADR 0247 D4 / ADR 0268): owed episode Events (warning and error transitions, hourly progress of completed hours, finals once sealed) reach the Events Log best effort; none of it blocks a run.
// AIR-927: there is NO per-tick delivery any more. A technical tick is diagnostics only; the episode report is the only `catalog_enrichment` Event.
async function deliverOwed(env,nowMs,{frequent=false}={}){
 try{await closeHourlyEpisodeProgress(env,{nowMs,frequent});}catch{/* hourly progress is retried */}
 try{await deliverEpisodes(env,{nowMs});}catch{/* delivery is retried */}
}
// A seal is attempted only at an actual idle recheck or a confirmed stopped control. It carries its own guards (observed generation, no live lease, and for a stopped control the control itself); inert without the schema.
// A seal that closed an episode makes its final owed at once, so it is delivered in the same breath; a refused seal delivers nothing more.
async function sealAt(env,{now,requireStopped,observedGen}){
 try{
  // a confirmed paused or inactive control closes as `stopped` (the successor is kept: this is an ordinary pause, distinct from stopAdmission); an idle verdict closes as `quiescence`
  const out=await sealEpisode(env,{now,reason:requireStopped?'stopped':'quiescence',requireStopped,observedGen});
  if(out?.sealed)await deliverOwed(env,Date.parse(now));
 }catch{/* retried by the next idle recheck or reconcile */}
}
// One fresh runnable check for BOTH scheduling and a possible seal. Observe the generation FIRST,
// so a successor that takes and releases a lease during the check is never folded into the verdict.
// -> 'runnable' | 'held' | 'idle' | 'unknown' (AIR-814: an unreadable capability or a failed strict read is UNKNOWN, never idle: it is not evidence to answer idle, to seal or to park on).
export async function recheckVerdict(env,{clock,requireRetired}){
 const {gen:observedGen,failed}=await readAttemptGenChecked(env);
 const now=nowIso(clock);
 if(observedGen===null){
  // an ABSENT generation (the legacy schema) schedules as before; a FAILED read is not evidence of an absent one: runnable work is still runnable, anything else is unknown, never a proven idle
  const v=await runnableVerdict(env,{now});
  return failed&&v!=='runnable'?'unknown':v;
 }
 const verdict=await idleProof(env,{now,scheduling:true});
 if(verdict!=='idle')return verdict;
 try{
  if(requireRetired){const {record}=await readRunRecord(env);if(record.phase!=='retired'||record.successor)return 'held';}
  await sealAt(env,{now,requireStopped:false,observedGen});
 }catch{/* an unconfirmed retirement never seals */}
 return 'idle';
}
// The boolean form the reconcile and the offline callers use: only 'runnable' is runnable.
async function recheckRunnable(env,opts){return await recheckVerdict(env,opts)==='runnable';}
// Runnable work with the capability distinguished: an unreadable or malformed capability is 'unknown' (`hasRunnableWork` answers false for it, which a park or an idle answer must not take for "nothing runnable").
async function runnableVerdict(env,{now}){
 const state=await readUniversal(env);
 if(state.schema==='malformed'||state.schema==='unavailable')return 'unknown';
 return await hasRunnableWork(env,{now,state})?'runnable':'idle';
}

export const RUN_PROJECTION='catalog_enrichment_run';
// The safety-net cron expression. `wrangler.jsonc` declares exactly this string (AIR-607, a reviewed, versioned configuration change delivered BEFORE the activation); the Worker dispatches it first and it is inert while the control is not active.
export const CRON='11-59/15 * * * *';
const WAIT_EVENT='kick';
const MAX_ROUNDS=64;
// One Workflow STEP is a bounded slice of the instance budget, not a whole drain: a step whose callback fails is retried by the platform from its start, so the work a failure can waste is one slice, and a slice ends at the platform's
// own checkpoint. The instance still hands over at its own budget (BUDGET); a step that ends at its slice only continues in the next step of the same instance.
// AIR-1013: the slice holds the name link of one long cast (about 100 statements a linked pair), so a Film does not refetch both lists and reload for each ~7 pairs. It stays below the instance budget: a failed attempt is charged
// as a whole slice and the instance can still go on. The Person floor (AIR-1003, per step) doubles with the slice, so Persons keep their share. A statement is at most one D1 query (a batch is one), far under the platform's 10,000 subrequests per instance.
export const STEP_BUDGET=Object.freeze({statements:4000,handoverAt:3000});
const MAX_WAIT_MS=24*3600000;
const ID=/^ce-[a-z0-9-]{1,60}$/;

const nowIso=clock=>typeof clock==='function'?clock():new Date().toISOString();
const text=value=>JSON.stringify(value);

// ---- the orchestration failure boundary (AIR-814; ADR 0219 decision 2, ADR 0244 decision 3, ADR 0247 D2) ----
// A storage error thrown by an ORCHESTRATION call of the instance body (the control and run-record reads, the park, retire and resume moves, the handover compare-and-swap, the runnable re-checks, the yield/error_backoff hold park and resume) used to escape `run`: the platform
// ended the instance as `errored` 100-240 ms after its last successful step (D1 "overloaded", six of six instances inspected), leaving the tick it had just worked unfinished. These calls are now guarded: the failure is logged
// by PHASE (a fixed vocabulary and a failure class, never the message) and the instance ENDS with a typed phase error. It adds no wait, no branch and no step after a failure; no replay equivalence of the non-step body is claimed, only that a failure leaves no later branch of this body to diverge on. The ending writes nothing. The standing recovery (reconcileFast on the two-minute tick for a dead `running` or dead `parked` owner, and the reconcile cron and `kick`) yields to a fresh instance; the drain step's own failures keep their `error_backoff` tiers. The handover swap is made only over a record naming this instance, and an unknown swap outcome never creates a
// successor on a guess. An UNKNOWN runnable verdict never answers idle, seals or parks. No tick is closed or rewritten here: an unfinished tick stays `started` and its totals stay UNKNOWN (ADR 0247).
export const ORCHESTRATION_PHASES=Object.freeze(['run_record_read','control','retire','park','park_recheck','hold_park','hold_resume','handover_read','handover_cas','handover_readback','idle_retire','idle_recheck','idle_resume','park_resume']);const failureClass=error=>{let message='';try{message=String(error&&typeof error==='object'?error.message??'':'')+' '+String(error&&typeof error==='object'&&error.cause&&typeof error.cause==='object'?error.cause.message??'':'');}catch{message='';}return /overloaded/i.test(message)?'d1_overloaded':/D1_|\bD1\b|SQLITE|database/i.test(message)?'d1_error':'other';};
function logOrchestrationFailure(phase,instance,round,error){
 try{console.warn(JSON.stringify({event:'catalog_enrichment_orchestration_failed',phase:ORCHESTRATION_PHASES.includes(phase)?phase:'unknown',instance:ID.test(String(instance))?instance:null,round:Number.isInteger(round)?round:null,class:failureClass(error)}));}catch{/* logging never changes the outcome */}
}

// ---- the runtime version witness (AIR-729 D4) ----
// The Worker version (`CF_VERSION_METADATA.id`) of the code that is ACTUALLY executing this instance, read by the instance body itself (never by the kick/create caller, never from a cached step result) and recorded in the run record
// BEFORE the first effect of each writing step it executes (inside its callback). It names the Worker version, the namespace of the deployments list, so it needs no timestamp or UUID-equality inference. A record without it is unknown and blocks only the D4 GO.
const VERSION=/^[0-9A-Za-z-]{1,64}$/;
const workerVersion=env=>{try{const id=env?.CF_VERSION_METADATA?.id;return typeof id==='string'&&VERSION.test(id)?id:null;}catch{return null;}};
const witnessOf=value=>value&&typeof value==='object'&&ID.test(String(value.instance))&&(value.versionId===null||(typeof value.versionId==='string'&&VERSION.test(value.versionId)))&&Number.isSafeInteger(value.round)&&value.round>=0&&typeof value.at==='string'?{versionId:value.versionId,instance:value.instance,round:value.round,at:value.at}:null;
// ---- the run record ----
export async function readRunRecord(env){
 const row=await env.DB.prepare('SELECT summary_json FROM projection_run WHERE projection=?').bind(RUN_PROJECTION).first();
 if(!row)return {exists:false,text:null,record:{phase:'retired',instance:null,seq:0,wakeAt:null,successor:null,at:null}};
 let record=null;
 try{record=JSON.parse(row.summary_json||'null');}catch{record=null;}
 return {exists:true,text:row.summary_json??null,record:record&&typeof record==='object'?{phase:record.phase||'retired',instance:record.instance||null,seq:Number(record.seq)||0,wakeAt:record.wakeAt||null,successor:record.successor||null,at:record.at||null,occAfter:record.occAfter??null,...(witnessOf(record.witness)?{witness:witnessOf(record.witness)}:{})}:{phase:'retired',instance:null,seq:0,wakeAt:null,successor:null,at:null,occAfter:null}};
}
// Compare-and-swap on the stored text; an absent row is inserted. -> boolean (this caller moved it).
// `claim` ({generation, now}) makes the swap an atomic RECOVERY CLAIM (ADR 0259 decision 3): the one statement also asserts that no drainer lease is live at `now` and that the control is `active` at `generation`. The ordinary handover, park and wake swaps pass no claim and
// are unchanged.
const CLAIM_GUARD=" AND NOT EXISTS (SELECT 1 FROM projection_run l WHERE l.projection='catalog_enrichment' AND l.lease_id IS NOT NULL AND NOT COALESCE((typeof(l.lease_until)='text' AND strftime('%Y-%m-%dT%H:%M:%fZ',l.lease_until)=l.lease_until AND l.lease_until<=?),0)) AND EXISTS (SELECT 1 FROM catalog_enrichment_control c WHERE c.id=1 AND c.state='active' AND c.generation=?)";
// A GUARDED claim (recovery) needs POSITIVE mutation evidence: its own RETURNING row. Reading the body back is not enough, because two claimants that compute the same body (same millisecond, same cursor) would both read the winner's row and both
// believe they won. A known no-op (a successful reply with no returned row) loses; a reply that carries no readable rows is unknown and throws, so the caller treats it as uncertain and never retries the claim on a guess.
// The next instance is the successor; this claim never rewrites a leftover `started` tick (ADR 0247).
async function claimRunRecord(env,before,next,claim){
 const body=text(next);
 const stmt=before.exists
  ?env.DB.prepare('UPDATE projection_run SET summary_json=? WHERE projection=? AND summary_json IS ?'+CLAIM_GUARD+' RETURNING summary_json').bind(body,RUN_PROJECTION,before.text,claim.now,claim.generation)
  :env.DB.prepare("INSERT INTO projection_run (projection,summary_json) SELECT ?,? WHERE 1=1"+CLAIM_GUARD+" ON CONFLICT(projection) DO NOTHING RETURNING summary_json").bind(RUN_PROJECTION,body,claim.now,claim.generation);
 const reply=await stmt.all();
 if(!reply||reply.success===false||!Array.isArray(reply.results))throw new Error('catalog_enrichment_claim_reply_unknown');
 return reply.results.length===1&&reply.results[0]?.summary_json===body;
}
export async function casRunRecord(env,before,next,claim=null){
 if(claim)return claimRunRecord(env,before,next,claim);
 const body=text(next);
 if(!before.exists){
  await env.DB.prepare('INSERT INTO projection_run (projection,summary_json) VALUES (?,?) ON CONFLICT(projection) DO NOTHING').bind(RUN_PROJECTION,body).run();
 }else{
  await env.DB.prepare('UPDATE projection_run SET summary_json=? WHERE projection=? AND summary_json IS ?').bind(body,RUN_PROJECTION,before.text).run();
 }
 const after=await env.DB.prepare('SELECT summary_json FROM projection_run WHERE projection=?').bind(RUN_PROJECTION).first();
 return after?.summary_json===body;
}
const instanceId=seq=>'ce-'+String(seq).padStart(8,'0');
// AIR-816: the drain issues its D1 statements one after another (about 1,500 per step), so its speed is the round trip from the place the instance runs to the D1 primary (WEUR). The platform places an instance by itself unless asked:
// on 22 Dec 2026 the same step took about 33 s from LHR/AMS, 85 s from US East and 170-220 s from ICN. Every create asks for a place next to the database. The hint is best effort, not a jurisdiction.
export const INSTANCE_LOCATION='weur';
const createOptions=id=>({id,params:{instance:id},locationHint:INSTANCE_LOCATION});

// ---- instances ----
async function createInstance(env,id){
 const binding=env.CATALOG_ENRICHMENT_WORKFLOW;
 if(!binding||typeof binding.create!=='function')return {ok:false,reason:'workflow_unavailable'};
 if(!ID.test(id))return {ok:false,reason:'invalid_id'};
 try{await binding.create(createOptions(id));return {ok:true,reason:'started'};}
 catch(error){return /already.*(exist|running)|exists/i.test(String(error?.message||error))?{ok:true,reason:'attached'}:{ok:false,reason:'create_uncertain'};}
}
async function sendKick(env,id,now){
 const binding=env.CATALOG_ENRICHMENT_WORKFLOW;
 if(!binding||typeof binding.get!=='function')return false;
 try{const instance=await binding.get(id);await instance.sendEvent({type:WAIT_EVENT,payload:{at:now}});return true;}
 catch{return false;} // the instance is not running: no live owner
}

// Is there RUNNABLE work now? ONE definition shared with the drain pick (`hasRunnableWork`): a runnable signal, a merged-away `present` row, a due catch-up page, a due Film (the universal predicate while the flag is on), an addressed
// obligation or a code-version repair wake. Held, unresolved, backed-off and deferred items are not runnable, so they can neither keep a run spinning nor cancel a park. A stream that stopped at its page budget is "maybe runnable":
// the run it starts laps the range. `reader` overrides the registered occurrence reader (offline tests only).
export async function hasRunnable(env,{now,reader}){
 return hasRunnableWork(env,{now,reader});
}

export const OWNER_GRACE_MS=120000;
async function ownerLive(env,record,now){
 const lease=await env.DB.prepare("SELECT lease_until FROM projection_run WHERE projection='catalog_enrichment' AND lease_id IS NOT NULL").first();
 if(lease?.lease_until&&lease.lease_until>now)return true;
 return !!record.at&&Date.parse(now)-Date.parse(record.at)<OWNER_GRACE_MS;
}

// ---- kick: called by a causal writer after its commit, best effort (ctx.waitUntil) ----
export async function kick(env,{clock,ownerAt=null}={}){
 const now=nowIso(clock);
 const control=await readControl(env);
 if(control.state!=='active')return {kicked:false,reason:'not_active'};
 if(await backgroundHeld(env,'enrichment',{ownerAt}))return {kicked:false,reason:'background_paused'};
 for(let round=0;round<4;round++){
  const run=await readRunRecord(env);
  const {record}=run;
  // A `running` record is believed only while its owner is alive: a live drainer lease, or a record moved within the grace window. A crashed instance never strands the work.
  if(record.phase==='running'&&!record.successor&&await ownerLive(env,record,now)){
   // ADR 0307: the owner's press looks up the live instance, which permits it; without that it would stop at its next round.
   if(ownerAt&&record.instance)await env.CATALOG_ENRICHMENT_WORKFLOW?.get?.(record.instance)?.catch?.(()=>{});
   return {kicked:true,mode:'running'}; // that instance re-checks after it makes its intent durable
  }
  const target=record.successor||record.instance;
  if(record.phase==='parked'||record.successor){
   if(target&&await sendKick(env,target,now))return {kicked:true,mode:'event',instance:target};
  }
  // retired, or no live owner: claim the next instance id by compare-and-swap, then create it (idempotent by id)
  const seq=record.seq+1;
  const next={phase:'running',instance:instanceId(seq),seq,wakeAt:null,successor:null,at:now};
  if(!await casRunRecord(env,run,next,{now,generation:control.generation}))continue; // atomic recovery claim: exact record, no live lease, active control at the generation read above
  const created=await createInstance(env,next.instance);
  if(!created.ok){await casRunRecord(env,{exists:true,text:text(next)},{...next,phase:'retired',instance:null,at:now}).catch(()=>{});return {kicked:false,reason:created.reason};}
  return {kicked:true,mode:'created',instance:next.instance};
 }
 return {kicked:false,reason:'contended'};
}
// The safety net (the dedicated cron): a lost kick, an old Worker version or a crash after a commit never strands runnable work. Cheap and idle when nothing is runnable.
export async function reconcile(env,{clock,ownerAt=null}={}){
 const now=nowIso(clock);
 const control=await readControl(env);
 // the safety net also delivers any terminal outbox entry that a crashed instance left undelivered, ALSO while the control is paused or not active (an owed event is a past fact, not new work). It starts no producer.
 await deliverOwed(env,Date.parse(now));
 // ADR 0247: an interrupted invocation never seals itself. The safety net seals at a CONFIRMED stopped control (paused or inactive), before the not-active return; the seal asserts the control itself.
 if(control.state!=='active'){await sealAt(env,{now,requireStopped:true});}
 if(control.state!=='active')return {reconciled:false,reason:'not_active'};
 if(!await recheckRunnable(env,{clock,requireRetired:true}))return {reconciled:true,created:false,reason:'nothing_runnable'};
 return {reconciled:true,...await kick(env,{clock,ownerAt})};
}

// ---- reconcileFast (ADR 0259): the domain-owned recovery path on the shared two-minute firing ----
// Cheap, addressed and typed. It runs no runnable check, no outbox delivery, no sealing and no scan, and writes nothing unless it claims. Every outcome is typed (idle | held | refused | recovered | uncertain); an outage or an unreadable
// authority is `refused`, never a healthy idle. The decision clock is the real execution time taken after the reads.
// Eligible owner: a validated `running` OR `parked` record past grace whose lease is gone and whose platform status is terminal.
// A live parked wait (`waiting` / `paused` / …) stays held. `retired` stays held (no idle spin). No leftover `started` tick is closed (ADR 0247).
const LIVE_STATUSES=new Set(['queued','running','paused','waiting','waitingForPause']);
const TERMINAL_STATUSES=new Set(['complete','errored','terminated']);
const CANONICAL_INSTANT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const canonicalMs=value=>{if(typeof value!=='string'||!CANONICAL_INSTANT.test(value))return null;const ms=Date.parse(value);return Number.isFinite(ms)&&new Date(ms).toISOString()===value?ms:null;};
// Positive classification only. The Workflows binding documents that `get(id)` throws when the id does not exist OR is invalid, without a contractual error shape, and no authoritative evidence of the exact not-found response is
// recorded here, so EVERY exception of `get` or `status()` is unknown (refused, never eligible): an unreadable authority is never a dead owner. A record whose instance was never created keeps the periodic reconcile / `kick` fallback.
export async function platformClass(env,id){
 const binding=env.CATALOG_ENRICHMENT_WORKFLOW;
 if(!binding||typeof binding.get!=='function')return 'unknown';
 try{
  const instance=await binding.get(id);
  const status=typeof instance?.status==='function'?await instance.status():instance?.status;
  const name=typeof status==='string'?status:status?.status;
  if(TERMINAL_STATUSES.has(name))return 'terminal';
  if(LIVE_STATUSES.has(name))return 'live';
  return 'unknown';
 }catch{return 'unknown';}
}
// A strict reading of the stored record text (readRunRecord normalises; this validates).
// -> {kind:'owner',record,raw} | {kind:'held',reason} | {kind:'refused',reason}
// `running` and `parked` are named-owner records. A live parked wait is held later by platform_live;
// a dead parked owner (hold_park committed, then the instance ended) is eligible the same as a dead running owner.
// `retired` stays held: recovering it every two minutes would spin idle instances; the periodic reconcile and `kick` keep that case.
function strictRecord(raw){
 let record;
 try{record=JSON.parse(raw);}catch{return {kind:'refused',reason:'record_malformed'};}
 if(!record||typeof record!=='object'||Array.isArray(record))return {kind:'refused',reason:'record_malformed'};
 if(record.phase==='retired')return {kind:'held',reason:'retired'};
 if(record.phase!=='running'&&record.phase!=='parked')return {kind:'refused',reason:'record_phase_unsupported'};
 if(record.successor!=null)return {kind:'refused',reason:'record_successor_set'};
 if(!Number.isSafeInteger(record.seq)||record.seq<1||!Number.isSafeInteger(record.seq+1)||record.instance!==instanceId(record.seq))return {kind:'refused',reason:'record_identity_invalid'};
 if(typeof record.at!=='string'||!Number.isFinite(Date.parse(record.at)))return {kind:'refused',reason:'record_time_invalid'};
 return {kind:'owner',record,raw};
}
export async function reconcileFast(env,{clock=Date.now}={}){
 const out=(result,reason,extra={})=>{
  const answer={result,reason,...extra};
  try{console.warn(JSON.stringify({event:'catalog_enrichment_fast_tick',...answer}));}catch{/* logging never changes the outcome */}
  return answer;
 };
 let control;
 try{control=await readControl(env);}catch{return out('refused','control_unreadable');}
 if(control.state!=='active')return out('held','control_not_active');
 let row;
 try{row=await env.DB.prepare('SELECT summary_json FROM projection_run WHERE projection=?').bind(RUN_PROJECTION).first();}catch{return out('refused','record_unreadable');}
 if(!row)return out('held','no_record');
 const strict=strictRecord(row.summary_json);
 if(strict.kind!=='owner')return out(strict.kind,strict.reason);
 const {record}=strict;
 // the decision clock is the real time AFTER the reads that precede it; the lease is read only for a record already past its grace
 const graceUntil=Date.parse(record.at)+OWNER_GRACE_MS;
 if(clock()<graceUntil)return out('held','grace');
 let lease;
 try{lease=await env.DB.prepare("SELECT lease_id,lease_until FROM projection_run WHERE projection='catalog_enrichment'").first();}catch{return out('refused','lease_unreadable');}
 let leaseUntilMs=null;
 if(lease&&lease.lease_id!=null){
  leaseUntilMs=canonicalMs(lease.lease_until);
  if(leaseUntilMs===null)return out('refused','lease_unknown');
 }
 const decidedAt=clock();
 if(leaseUntilMs!==null&&leaseUntilMs>decidedAt)return out('held','lease_live');
 const graceAgeMs=decidedAt-graceUntil;
 // `eligibleToCreateMs` is ALWAYS null: the instant the owner became terminal is never recorded (an expired lease does not say when the status changed) and a create may complete later; no timing is manufactured. The explicitly named ages below are
 // relative to the grace expiry and to the recorded lease expiry only, and are not eligibility latency.
 const timing={graceAgeMs,eligibleToCreateMs:null,leaseExpiredAgeMs:leaseUntilMs===null?null:decidedAt-leaseUntilMs};
 const platform=await platformClass(env,record.instance);
 if(platform==='live')return out('held','platform_live',timing);
 if(platform==='unknown')return out('refused','platform_unknown',timing);
 // eligible (not found or terminal): the one guarded claim every successor path uses, carrying the occurrence cursor, then the deterministic create
 const seq=record.seq+1;
 const claimAt=clock();
 const next={phase:'running',instance:instanceId(seq),seq,wakeAt:null,successor:null,at:new Date(claimAt).toISOString(),occAfter:record.occAfter??null};
 let claimed;
 try{claimed=await casRunRecord(env,{exists:true,text:strict.raw},next,{now:new Date(claimAt).toISOString(),generation:control.generation});}
 catch{return out('uncertain','claim_unknown',{...timing,platform});}
 if(!claimed)return out('held','claim_lost',{...timing,platform}); // another writer moved the record or a lease/control changed: nothing to do
 // The fast path creates with the binding directly: success is `recovered`; ANY exception (including an already-exists answer, whose shape is not pinned here) is `uncertain`, because the record already names the instance and the next tick
 // reads its status again by the same rules. The legacy `createInstance` helper (broad exists matching) is not used here.
 const binding=env.CATALOG_ENRICHMENT_WORKFLOW;
 try{
  if(!binding||typeof binding.create!=='function')return out('uncertain','create_workflow_unavailable',{...timing,platform,instance:next.instance});
  await binding.create(createOptions(next.instance));
 }catch{return out('uncertain','create_failed',{...timing,platform,instance:next.instance});}
 return out('recovered','started',{...timing,platform,instance:next.instance});
}

// ---- the instance body ----
// payload: {instance}. deps: {tools, fetchImpl, coordinator?:()=>coordinator, clock?, budget?}. step: the Workflow step (without one, an offline run executes the callbacks inline).
export async function run(rawEnv,payload,step,deps={}){
 // Every orchestration call of the instance (control and run-record reads, compare-and-swaps, runnable checks, outbox delivery) is counted into the instance's statement accounting with the steps' own statements.
 const id=typeof payload?.instance==='string'&&ID.test(payload.instance)?payload.instance:null;
 if(id)rawEnv=ownerRunEnv(rawEnv,'CATALOG_ENRICHMENT_WORKFLOW','enrichment',{parent:id});
 const {env,counter:orchestration}=countingEnv(rawEnv);
 if(!id)return {stop:'invalid_instance'};
 const clock=deps.clock||(()=>new Date().toISOString());
 const doStep=(name,fn)=>step&&step.do?step.do(name,fn):fn();
 const sleepFor=async(name,ms,wakeAt)=>{
  // the platform buffers an event sent before the wait starts; a timeout THROWS, so it is wrapped and means "due"
  if(step&&typeof step.waitForEvent==='function'){try{await step.waitForEvent(name,{type:WAIT_EVENT,timeout:Math.max(1000,Math.min(ms,MAX_WAIT_MS))});}catch{/* the due-time wake */}}
  else if(step&&typeof step.sleep==='function')await step.sleep(name,Math.max(1000,Math.min(ms,MAX_WAIT_MS)));
  void wakeAt;
 };
 let last='none';
 // the occurrence cursor of the run: carried across the steps of this instance and, through the run record, across a handover (read once, in the first round that can read it)
 let occAfter=null,occLoaded=false;
 // INSTANCE-level accounting: the statements every executed step issued (failed calls included) accumulate across the steps of this instance, so the instance hands over at its own budget instead of every step starting
 // from zero; a replayed (cached) step issues nothing and adds nothing.
 let stepSpent=0,errorRounds=0,paceMs=0; // `paceMs`: the D1 pacing delay the last step ended with (`d1-pacing.js`), carried inside the instance only
 const spentNow=()=>stepSpent+orchestration.statements;
 const stepBase=deps.stepBudget||STEP_BUDGET;
 const base=deps.budget||BUDGET;
 // One orchestration call under the failure boundary: -> {ok:true,value} | {ok:false,error}. It never throws and issues nothing of its own.
 const guarded=async(phase,round,call)=>{try{return {ok:true,value:await call()};}catch(error){logOrchestrationFailure(phase,id,round,error);return {ok:false,error};}};
 // A failed orchestration call ENDS the instance (logged by phase): no wait, no branch and no step is added after a failure (no replay equivalence of the non-step body is claimed), and the standing recovery
 // (reconcileFast for a dead running or dead parked owner; the reconcile cron and `kick`) yields to a fresh instance. Nothing is written by the ending itself.
 const ended=(round,phase)=>{const error=new Error('catalog_enrichment_orchestration_failed:'+phase);error.phase=phase;error.round=round;throw error;};
 // A REQUIRED orchestration write (a retire or a resume of the durable intent): a failure ends the instance with the typed phase error, and `false` (the record names another owner) is `superseded`, never permission to continue.
 const required=async(phase,round,call)=>{const out=await guarded(phase,round,call);if(!out.ok)ended(round,phase);return out.value;};
 const namesOther=({exists,record})=>!!exists&&!!record.instance&&record.instance!==id&&record.successor!==id;
 for(let round=0;round<MAX_ROUNDS;round++){
  if(!occLoaded){
   const record=await guarded('run_record_read',round,()=>readRunRecord(env));
   if(!record.ok)ended(round,'run_record_read');
   occAfter=record.value.record.occAfter??null;occLoaded=true;
  }
  const controlRead=await guarded('control',round,()=>readControl(env));
  if(!controlRead.ok)ended(round,'control');
  const control=controlRead.value;
  // AIR-1157 (ADR 0303): «stop all» ends the instance by the same path as the control pause; the reconcile cron starts a new one after the resume.
  const held=await backgroundPaused(rawEnv,'enrichment',{instanceId:id});
  if(held||control.state!=='active'){if(await required('retire',round,()=>settle(env,id,'retired'))===false)return {stop:'superseded',rounds:round};return {stop:held||control.state==='paused'?'paused':'not_active',rounds:round};}
  // the remaining instance budget bounds this step; with less left than one step needs, the instance hands over without starting it
  const spent=spentNow();
  const remaining={...base,statements:base.statements-spent,handoverAt:base.handoverAt-spent};
  const slice={...remaining,statements:Math.min(remaining.statements,stepBase.statements),handoverAt:Math.min(remaining.handoverAt,stepBase.handoverAt)};
  // the round cap is a handover too: an instance that used all its rounds with work left hands it to a successor instead of retiring
  const exhausted=remaining.handoverAt<=0||remaining.statements-remaining.reserve<(base.stepEstimate||150)||round===MAX_ROUNDS-1;
  const result=exhausted?{stop:'handover',wakeAt:null,counts:{statements:0},instance:true}:await doStep('drain-'+round,async()=>{
   // a callback that throws is a failed ATTEMPT: its statements are unknown, so the whole slice is charged (pessimistic) and the instance backs off instead of replaying the slice
   // The version witness is made durable INSIDE the writing step's callback, before its first effect: a replayed (cached) step never runs the callback, so a cached result never asserts a past writer ran on the current version, and the
   // version is re-read for every step actually executed (a resumed instance can run on another Worker version). A witness that could not be confirmed while a previous one stands would be a stale affirmative: the step does not write.
   try{if(await recordVersionWitness(rawEnv,env,id,round,clock)==='unconfirmed')return {stop:'error_backoff',wakeAt:null,counts:{statements:slice.statements},failedAttempt:true};}catch{return {stop:'error_backoff',wakeAt:null,counts:{statements:slice.statements},failedAttempt:true};}
   try{
    const out=await drain(rawEnv,{runId:id+'-'+round,clock,tools:deps.tools,fetchImpl:deps.fetchImpl,coordinator:deps.coordinator?deps.coordinator():null,budget:slice,...(deps.shouldYield?{shouldYield:deps.shouldYield}:{}),...(deps.handoff?{handoff:deps.handoff}:{}),occurrenceAfter:occAfter,ownerInstance:id,paceMs,paceSleep:deps.paceSleep||timerSleep});
    return {stop:out.stop,wakeAt:out.wakeAt||null,counts:out.counts,occurrenceAfter:out.occurrenceAfter??null,...(out.paceMs?{paceMs:out.paceMs}:{})};
   }catch(error){const next=failureClass(error)==='d1_overloaded'?raisedPace(paceMs):paceMs;return {stop:'error_backoff',wakeAt:null,counts:{statements:slice.statements},failedAttempt:true,...(next?{paceMs:next}:{})};}
  });
  stepSpent+=Number(result.counts?.statements)||0;
  if(!result.instance)paceMs=result.paceMs||0; // part of the cached step result, so a replay carries the same delay
  if(result.occurrenceAfter!==undefined)occAfter=result.occurrenceAfter;
  // the terminal outbox entry and the owed episode transitions of this step reach the Events Log at EVERY terminal tick boundary, including a step continuation and an error or backoff stop
  await deliverOwed(env,Date.parse(nowIso(clock)),{frequent:true});
  // a step that ended only at its own slice is NOT a handover of the instance: the next step continues here while the instance budget lasts
  if(result.stop==='handover'&&!result.instance&&spentNow()<base.handoverAt&&base.statements-spentNow()-base.reserve>=(base.stepEstimate||150)){last='step';continue;}
  last=result.stop;
  if(result.stop==='handover'){
   // the predecessor records the successor by compare-and-swap, creates it (idempotent by id) and stops; the successor re-checks the runnable work in full.
   // The swap is made only over a record that names this instance (or none): a record that names another instance belongs to a newer owner and is never overwritten.
   const read0=await guarded('handover_read',round,()=>readRunRecord(env));
   if(!read0.ok)ended(round,'handover_read'); // nothing was written
   const run0=read0.value;
   if(namesOther(run0))return {stop:'superseded',rounds:round+1};
   // the successor is strictly newer than this instance and than the record: it can never be this instance's own id
   const seq=Math.max(run0.record.seq,Number(id.slice(3))||0)+1,successor=instanceId(seq);
   const swapped=await guarded('handover_cas',round,()=>casRunRecord(env,run0,{phase:'running',instance:successor,seq,wakeAt:null,successor:null,at:nowIso(clock),occAfter}));
   // UNKNOWN outcome (the swap may have committed and only its reply or readback been lost): never swap again and never create on a guess. The instance ends; if the swap landed, the record names a successor that nobody created,
   // and the reconcile / kick (a `running` record whose grace and lease have passed) creates the next instance. No successor is ever created here without a confirmed swap.
   if(!swapped.ok)ended(round,'handover_cas');
   if(swapped.value!==true)continue; // another writer moved the record: re-read and decide again
   const created=await createInstance(env,successor); // idempotent by id: an instance that already exists is attached
   if(!created.ok){await required('retire',round,()=>settle(env,id,'retired'));return {stop:'handover_failed',reason:created.reason};}
   return {stop:'handover',successor};
  }
  if(result.stop==='parked'){
   // intent first, then the re-check: runnable work cancels the park. A park that cannot be written is not an intent, and an unknown verdict (an unreadable capability) is not "nothing runnable": the instance ends and the standing recovery decides.
   const parked=await guarded('park',round,()=>settle(env,id,'parked',{wakeAt:result.wakeAt}));
   if(!parked.ok)ended(round,'park');
   if(parked.value===false)return {stop:'superseded',rounds:round+1}; // the record names another owner: nothing more is moved here
   const verdict=await guarded('park_recheck',round,()=>runnableVerdict(env,{now:nowIso(clock)}));
   if(!verdict.ok||verdict.value==='unknown'){await guarded('retire',round,()=>settle(env,id,'retired'));ended(round,'park_recheck');}
   // ADR 0307: the owner's run under a pause ends here; waiting for later work would be automatic work again.
   if(verdict.value!=='runnable'&&await backgroundPaused(rawEnv,'enrichment')){await required('retire',round,()=>settle(env,id,'retired'));return {stop:'paused',rounds:round+1};}
   if(verdict.value==='runnable'){if(await required('park_resume',round,()=>settle(env,id,'running'))===false)return {stop:'superseded',rounds:round+1};continue;}
   const ms=result.wakeAt?Math.max(0,Date.parse(result.wakeAt)-Date.parse(nowIso(clock))):MAX_WAIT_MS;
   await sleepFor('park-'+round,ms,result.wakeAt);
   if(await required('park_resume',round,()=>settle(env,id,'running'))===false)return {stop:'superseded',rounds:round+1};
   continue;
  }
  if(result.stop==='idle'){
   const retired=await guarded('idle_retire',round,()=>settle(env,id,'retired'));
   if(!retired.ok)ended(round,'idle_retire');
   if(retired.value===false)return {stop:'superseded',rounds:round+1};
   // the terminal empty-queue exit uses the same protocol: intent durable, then the re-check. The generation is captured BEFORE the re-check and bound to the seal.
   // An UNKNOWN re-check (an unreadable capability, a failed read) never seals and never answers idle: the instance ends as such and the reconcile re-checks.
   const verdict=await guarded('idle_recheck',round,()=>recheckVerdict(env,{clock,requireRetired:false}));
   if(!verdict.ok||verdict.value==='unknown')ended(round,'idle_recheck');
   if(verdict.value==='runnable'){if(await required('idle_resume',round,()=>settle(env,id,'running'))===false)return {stop:'superseded',rounds:round+1};continue;}
   return {stop:'idle',rounds:round+1};
  }
  // YIELD (the narrow EPG hold) and ERROR BACKOFF are deliberate holds, not an absence of work: the instance parks until the holder's lease expiry, or by the ADR 0098 tiers (1, 5, 15 minutes, then hourly) after repeated
  // storage or authority failures, and a kick wakes it earlier. The hold is NOT cancelled by the runnable-work re-check (that work is exactly what is held), so a repeated yield is one parked wait, never a loop.
  if(result.stop==='yield'||result.stop==='error_backoff'){
   errorRounds=result.stop==='error_backoff'?errorRounds+1:0;
   const now=Date.parse(nowIso(clock));
   const until=result.stop==='yield'&&result.wakeAt?Date.parse(result.wakeAt):now+DEFER_MINUTES[Math.min(errorRounds-1,DEFER_MINUTES.length-1)]*60000;
   // The park is the announced intent for a kick. A park that cannot be written is not an intent: the instance ENDS
   // (honest `errored`) without waiting. A leftover `started` tick stays `started` (ADR 0247: unknown totals, never a guessed close).
   // If the park did not commit, the record stays `running` and reconcileFast recovers the dead owner after grace and lease.
   // If it committed (lost reply), the record is `parked` and the same path recovers a dead parked owner; a live wait stays held by platform_live.
   const parked=await guarded('hold_park',round,()=>settle(env,id,'parked',{wakeAt:new Date(until).toISOString()}));
   if(!parked.ok)ended(round,'hold_park');
   if(parked.value===false)return {stop:'superseded',rounds:round+1};
   await sleepFor('hold-'+round,Math.max(1000,until-now),null);
   if(await required('hold_resume',round,()=>settle(env,id,'running'))===false)return {stop:'superseded',rounds:round+1};
   continue;
  }
  errorRounds=0;
  if(result.stop==='superseded')return {stop:'superseded',rounds:round+1}; // the lease statement refused: the run record names another instance
  if(result.stop==='generation_moved'){continue;}
  if(await required('retire',round,()=>settle(env,id,'retired'))===false)return {stop:'superseded',rounds:round+1};
  return {stop:result.stop,rounds:round+1};
 }
 if(await required('retire',MAX_ROUNDS,()=>settle(env,id,'retired'))===false)return {stop:'superseded',rounds:MAX_ROUNDS};
 return {stop:last==='none'?'rounds':last,rounds:MAX_ROUNDS};
}
// Records the version of the code executing THIS instance in the run record, by the same compare-and-swap as every other move of it. Never for a record that names another instance (a stale owner cannot overwrite a newer one), never
// inherited by a handover or a new instance, and a previous witness is never kept when the metadata is absent or malformed: it is replaced by an explicit unknown. Nothing is written when the record already says the same, so this adds no heartbeat.
async function recordVersionWitness(rawEnv,env,id,round,clock){
 const versionId=workerVersion(rawEnv);
 for(let attempt=0;attempt<4;attempt++){
  const current=await readRunRecord(env);
  const {record}=current;
  if(!current.exists||record.instance!==id)return 'not_owner'; // the lease is acquired independently; D4 reads the lease instance against the witness instance, so no affirmative witness exists for this writer
  const known=record.witness&&record.witness.instance===id?record.witness:null;
  if(versionId===null&&!known)return 'none'; // nothing to retract: absent already means unknown
  if(known&&known.versionId===versionId)return 'confirmed';
  const {witness,...rest}=record;void witness;
  if(await casRunRecord(env,current,{...rest,witness:{versionId,instance:id,round,at:nowIso(clock)}}))return versionId===null?'none':'confirmed';
 }
 return 'unconfirmed';
}
// Moves the run record for THIS instance only: a record that already names another instance (a handover, a newer owner) is never overwritten. -> boolean
async function settle(env,id,phase,extra={}){
 for(let attempt=0;attempt<4;attempt++){
  const current=await readRunRecord(env);
  const {record}=current;
  if(record.instance&&record.instance!==id&&record.successor!==id)return false;
  if(record.phase===phase&&record.instance===id&&(extra.wakeAt??null)===(record.wakeAt??null))return true;
  if(await casRunRecord(env,current,{phase,instance:id,seq:record.seq,wakeAt:extra.wakeAt??null,successor:null,at:new Date().toISOString(),...(record.instance===id&&record.witness?{witness:record.witness}:{})}))return true;
 }
 return false;
}
