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
import {drain,hasRunnableWork,idleProof,BUDGET,DEFER_MINUTES,countingEnv} from './catalog-enrichment-drain.js';
import {readControl,readUniversal} from './catalog-enrichment-store.js';
import {deliverEpisodes,sealEpisode,readAttemptGen} from './catalog-enrichment-episode-d1.js';

// Delivery is separate from sealing (ADR 0247 D4): owed episode Events (warning and error transitions at every terminal tick boundary, finals once sealed) reach the Events Log best effort; none of it blocks a run.
// AIR-927: there is NO per-tick delivery any more. A technical tick is diagnostics only; the episode report is the only `catalog_enrichment` Event.
async function deliverOwed(env,nowMs){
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
 const observedGen=await readAttemptGen(env);
 const now=nowIso(clock);
 if(observedGen===null)return runnableVerdict(env,{now});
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
export const STEP_BUDGET=Object.freeze({statements:2500,handoverAt:1500});
const MAX_WAIT_MS=24*3600000;
const ID=/^ce-[a-z0-9-]{1,60}$/;

const nowIso=clock=>typeof clock==='function'?clock():new Date().toISOString();
const text=value=>JSON.stringify(value);

// ---- the orchestration failure boundary (AIR-814; ADR 0219 decision 2, ADR 0244 decision 3, ADR 0247 D2) ----
// A storage error thrown by an ORCHESTRATION call of the instance body (the control and run-record reads, the park, retire and resume moves, the handover compare-and-swap and its readback, the runnable re-checks) used to escape `run`:
// the platform ended the instance as `errored` 100-240 ms after its last successful step (D1 "overloaded", six of six instances inspected), leaving the tick it had just worked unfinished and the work unowned until the lease and the
// reconcile recovered it. The drain callback already turns the same failure into `error_backoff`; these calls now follow the SAME semantics instead of a second, fatal one: the failure is logged by PHASE (a fixed vocabulary and a
// failure class, never the message), the instance HOLDS on the existing ADR 0098 tiers (the `hold-N` event wait is a platform step and writes nothing, so the hold never depends on a successful park write) and the next round starts
// from a FRESH control and run-record read. Nothing is retried blindly (no compare-and-swap, create or drain step is repeated), nothing already committed is replayed, no successor, owner or version witness is overwritten, and an
// unknown outcome never seals. A handover whose compare-and-swap has an unknown outcome is decided by a fresh readback of the run record; when that cannot be read either, the instance ends and the standing recovery (the reconcile
// cron and `kick`, which read the record and the lease) takes over. No tick is closed or rewritten here: an unfinished tick stays `started` and its totals stay UNKNOWN (ADR 0247).
export const ORCHESTRATION_PHASES=Object.freeze(['run_record_read','control','retire','park','park_recheck','hold_park','hold_resume','handover_read','handover_cas','handover_readback','idle_retire','idle_recheck','idle_resume']);const failureClass=error=>{let message='';try{message=String(error&&typeof error==='object'?error.message??'':'')+' '+String(error&&typeof error==='object'&&error.cause&&typeof error.cause==='object'?error.cause.message??'':'');}catch{message='';}return /overloaded/i.test(message)?'d1_overloaded':/D1_|\bD1\b|SQLITE|database/i.test(message)?'d1_error':'other';};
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
export async function casRunRecord(env,before,next){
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

// ---- instances ----
async function createInstance(env,id){
 const binding=env.CATALOG_ENRICHMENT_WORKFLOW;
 if(!binding||typeof binding.create!=='function')return {ok:false,reason:'workflow_unavailable'};
 if(!ID.test(id))return {ok:false,reason:'invalid_id'};
 try{await binding.create({id,params:{instance:id}});return {ok:true,reason:'started'};}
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
export async function kick(env,{clock}={}){
 const now=nowIso(clock);
 const control=await readControl(env);
 if(control.state!=='active')return {kicked:false,reason:'not_active'};
 for(let round=0;round<4;round++){
  const run=await readRunRecord(env);
  const {record}=run;
  // A `running` record is believed only while its owner is alive: a live drainer lease, or a record moved within the grace window. A crashed instance never strands the work.
  if(record.phase==='running'&&!record.successor&&await ownerLive(env,record,now))return {kicked:true,mode:'running'}; // that instance re-checks after it makes its intent durable
  const target=record.successor||record.instance;
  if(record.phase==='parked'||record.successor){
   if(target&&await sendKick(env,target,now))return {kicked:true,mode:'event',instance:target};
  }
  // retired, or no live owner: claim the next instance id by compare-and-swap, then create it (idempotent by id)
  const seq=record.seq+1;
  const next={phase:'running',instance:instanceId(seq),seq,wakeAt:null,successor:null,at:now};
  if(!await casRunRecord(env,run,next))continue;
  const created=await createInstance(env,next.instance);
  if(!created.ok){await casRunRecord(env,{exists:true,text:text(next)},{...next,phase:'retired',instance:null,at:now}).catch(()=>{});return {kicked:false,reason:created.reason};}
  return {kicked:true,mode:'created',instance:next.instance};
 }
 return {kicked:false,reason:'contended'};
}
// The safety net (the dedicated cron): a lost kick, an old Worker version or a crash after a commit never strands runnable work. Cheap and idle when nothing is runnable.
export async function reconcile(env,{clock}={}){
 const now=nowIso(clock);
 const control=await readControl(env);
 // the safety net also delivers any terminal outbox entry that a crashed instance left undelivered, ALSO while the control is paused or not active (an owed event is a past fact, not new work). It starts no producer.
 await deliverOwed(env,Date.parse(now));
 // ADR 0247: an interrupted invocation never seals itself. The safety net seals at a CONFIRMED stopped control (paused or inactive), before the not-active return; the seal asserts the control itself.
 if(control.state!=='active'){await sealAt(env,{now,requireStopped:true});}
 if(control.state!=='active')return {reconciled:false,reason:'not_active'};
 if(!await recheckRunnable(env,{clock,requireRetired:true}))return {reconciled:true,created:false,reason:'nothing_runnable'};
 return {reconciled:true,...await kick(env,{clock})};
}

// ---- the instance body ----
// payload: {instance}. deps: {tools, fetchImpl, coordinator?:()=>coordinator, clock?, budget?}. step: the Workflow step (without one, an offline run executes the callbacks inline).
export async function run(rawEnv,payload,step,deps={}){
 // Every orchestration call of the instance (control and run-record reads, compare-and-swaps, runnable checks, outbox delivery) is counted into the instance's statement accounting with the steps' own statements.
 const {env,counter:orchestration}=countingEnv(rawEnv);
 const id=typeof payload?.instance==='string'&&ID.test(payload.instance)?payload.instance:null;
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
 let stepSpent=0,errorRounds=0,orchestrationRounds=0;
 const spentNow=()=>stepSpent+orchestration.statements;
 const stepBase=deps.stepBudget||STEP_BUDGET;
 const base=deps.budget||BUDGET;
const guarded=async(phase,round,call)=>{try{return {ok:true,value:await call()};}catch(error){logOrchestrationFailure(phase,id,round,error);return {ok:false,error};}};
 const namesOther=({exists,record})=>!!exists&&!!record.instance&&record.instance!==id&&record.successor!==id;
 // AIR-814 (review): every orchestration decision that can change the control flow is made INSIDE a Workflow step and its outcome is cached under a round-indexed name (`rec-N`, `ctl-N`, `ho-N`, `hb-N`, `pk-N`, `idl-N`). A body
 // re-entry (the platform replays the body from the top) therefore takes the SAME branch it took originally, whatever the storage answers now: a failure before a drain can never make a later replay start `drain-0` ahead of the
 // completed `drain-1`, and a committed handover compare-and-swap is never repeated. The callbacks never throw (a failed call is returned as an outcome and logged by phase), so the platform never retries them.
 const attempt=async(name,phase,round,body)=>doStep(name,async()=>{
  const fault=(f,error)=>{logOrchestrationFailure(f,id,round,error);return {outcome:'failed',phase:f};};
  try{return await body(fault);}catch(error){return fault(phase,error);}
 });
 // The hold of a failed ORCHESTRATION call: the ADR 0098 tiers (1, 5, 15, 60 minutes), a platform event wait that writes nothing and that a kick ends early. The counter is reset by every drain step that made its own progress. After
 // any such hold the next control read also checks the run record afresh (`fresh`): this instance resumes only while the record still names it.
 let fresh=false;
 const holdAfterFailure=async round=>{orchestrationRounds++;fresh=true;await sleepFor('hold-'+round,Math.max(1000,DEFER_MINUTES[Math.min(orchestrationRounds-1,DEFER_MINUTES.length-1)]*60000),null);};
 for(let round=0;round<MAX_ROUNDS;round++){
  if(!occLoaded){
   const rec=await attempt('rec-'+round,'run_record_read',round,async()=>{const r=await readRunRecord(env);return {outcome:'ok',occAfter:r.record.occAfter??null};});
   if(rec.outcome!=='ok'){await holdAfterFailure(round);continue;}
   occAfter=rec.occAfter;occLoaded=true;
  }
  const checkOwner=fresh;fresh=false;
  const ctl=await attempt('ctl-'+round,'control',round,async fault=>{
   const control=await readControl(env);
   let superseded=false;
   if(checkOwner){try{superseded=namesOther(await readRunRecord(env));}catch(error){return fault('run_record_read',error);}}
   return {outcome:'ok',control,superseded};
  });
  if(ctl.outcome!=='ok'){await holdAfterFailure(round);continue;}
  // a record that names another instance after a hold: a newer owner took over while this one waited; this instance does nothing more and moves nothing
  if(ctl.superseded)return {stop:'superseded',rounds:round};
  const control=ctl.control;
  if(control.state!=='active'){await guarded('retire',round,()=>settle(env,id,'retired'));return {stop:control.state==='paused'?'paused':'not_active',rounds:round};}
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
    const out=await drain(rawEnv,{runId:id+'-'+round,clock,tools:deps.tools,fetchImpl:deps.fetchImpl,coordinator:deps.coordinator?deps.coordinator():null,budget:slice,...(typeof deps.personAi==='function'?{personAi:deps.personAi}:{}),...(deps.shouldYield?{shouldYield:deps.shouldYield}:{}),...(deps.handoff?{handoff:deps.handoff}:{}),occurrenceAfter:occAfter});
    return {stop:out.stop,wakeAt:out.wakeAt||null,counts:out.counts,occurrenceAfter:out.occurrenceAfter??null};
   }catch{return {stop:'error_backoff',wakeAt:null,counts:{statements:slice.statements},failedAttempt:true};}
  });
  stepSpent+=Number(result.counts?.statements)||0;
  if(result.occurrenceAfter!==undefined)occAfter=result.occurrenceAfter;
  if(result.stop!=='error_backoff')orchestrationRounds=0;
  // the terminal outbox entry and the owed episode transitions of this step reach the Events Log at EVERY terminal tick boundary, including a step continuation and an error or backoff stop
  await deliverOwed(env,Date.parse(nowIso(clock)));
  // a step that ended only at its own slice is NOT a handover of the instance: the next step continues here while the instance budget lasts
  if(result.stop==='handover'&&!result.instance&&spentNow()<base.handoverAt&&base.statements-spentNow()-base.reserve>=(base.stepEstimate||150)){last='step';continue;}
  last=result.stop;
  if(result.stop==='handover'){
   // the predecessor records the successor by compare-and-swap, creates it (idempotent by id) and stops; the successor re-checks the runnable work in full. The read and the swap are ONE step, so a replay never repeats the swap.
   // The swap is made only over a record that names this instance (or none): a record that names another instance belongs to a newer owner and is never overwritten.
   const ho=await attempt('ho-'+round,'handover_read',round,async fault=>{
    let run0;
    try{run0=await readRunRecord(env);}catch(error){return fault('handover_read',error);}
    if(namesOther(run0))return {outcome:'superseded'};
    // the successor is strictly newer than this instance and than the record: it can never be this instance's own id
    const seq=Math.max(run0.record.seq,Number(id.slice(3))||0)+1,successor=instanceId(seq);
    try{return {outcome:(await casRunRecord(env,run0,{phase:'running',instance:successor,seq,wakeAt:null,successor:null,at:nowIso(clock),occAfter}))?'landed':'contended',seq,successor};}
    catch(error){logOrchestrationFailure('handover_cas',id,round,error);return {outcome:'unknown',seq,successor};}
   });
   if(ho.outcome==='superseded')return {stop:'superseded',rounds:round+1};
   if(ho.outcome==='failed'){await holdAfterFailure(round);continue;} // nothing was written: a fresh decision in the next round
   let successor=ho.successor,landed=ho.outcome==='landed';
   if(ho.outcome==='unknown'){
    // UNKNOWN outcome (the swap may have committed and only its reply or readback been lost): never swap again and never create on a guess. Hold, then decide from a fresh readback of the record AND the control.
    await holdAfterFailure(round);
    const hb=await attempt('hb-'+round,'handover_readback',round,async()=>{const back=await readRunRecord(env);const control=await readControl(env);return {outcome:'ok',exists:back.exists,instance:back.record.instance,seq:back.record.seq,control:control.state};});
    // unreadable: neither this instance's continuing nor a successor's creation can be justified; the instance ends and the standing recovery (reconcile, kick: the record and the lease) takes over
    if(hb.outcome!=='ok')return {stop:'handover_unconfirmed',rounds:round+1};
    landed=hb.exists&&hb.instance===ho.successor&&hb.seq===ho.seq;
    if(!landed){
     // another owner moved the record during the hold: it is theirs, nothing more is moved or created here
     if(hb.exists&&hb.instance&&hb.instance!==id)return {stop:'superseded',rounds:round+1};
     continue; // the swap did not land: decide again from fresh reads
    }
    // a paused or inactive control is not permission to create the successor: the record stays, the standing recovery creates it once the control is active again
    if(hb.control!=='active')return {stop:'handover_held',rounds:round+1};
   }
   if(landed){
    const created=await createInstance(env,successor); // idempotent by id: an instance that already exists is attached
    if(!created.ok){await guarded('retire',round,()=>settle(env,id,'retired'));return {stop:'handover_failed',reason:created.reason};}
    return {stop:'handover',successor};
   }
   continue; // another writer moved the record: re-read and decide again
  }
  if(result.stop==='parked'){
   // intent first, then the re-check: runnable work cancels the park. A park that cannot be written is not an intent, and an unknown verdict (an unreadable capability) is not "nothing runnable": the instance holds and decides again from fresh reads.
   const pk=await attempt('pk-'+round,'park',round,async fault=>{
    let moved;
    try{moved=await settle(env,id,'parked',{wakeAt:result.wakeAt});}catch(error){return fault('park',error);}
    if(!moved)return {outcome:'superseded'};
    let verdict;
    try{verdict=await runnableVerdict(env,{now:nowIso(clock)});}catch(error){return fault('park_recheck',error);}
    if(verdict==='runnable'){try{if(!await settle(env,id,'running'))return {outcome:'superseded'};}catch(error){logOrchestrationFailure('hold_resume',id,round,error);}}
    return {outcome:verdict};
   });
   if(pk.outcome==='superseded')return {stop:'superseded',rounds:round+1};
   if(pk.outcome==='failed'||pk.outcome==='unknown'){await holdAfterFailure(round);continue;}
   if(pk.outcome==='runnable')continue;
   const ms=result.wakeAt?Math.max(0,Date.parse(result.wakeAt)-Date.parse(nowIso(clock))):MAX_WAIT_MS;
   await sleepFor('park-'+round,ms,result.wakeAt);
   const resumed=await guarded('hold_resume',round,()=>settle(env,id,'running'));
   if(resumed.ok&&resumed.value===false)return {stop:'superseded',rounds:round+1};
   continue;
  }
  if(result.stop==='idle'){
   // the terminal empty-queue exit uses the same protocol: intent durable, then the re-check. The generation is captured BEFORE the re-check and bound to the seal. An unreadable re-check is UNKNOWN: it never seals and never
   // answers idle, the instance holds and works on from fresh reads. A proven idle or a held verdict (a retry or catch-up pass is due later) ends the instance as before.
   const idl=await attempt('idl-'+round,'idle_retire',round,async fault=>{
    let moved;
    try{moved=await settle(env,id,'retired');}catch(error){return fault('idle_retire',error);}
    if(!moved)return {outcome:'superseded'};
    let verdict;
    try{verdict=await recheckVerdict(env,{clock,requireRetired:false});}catch(error){return {...fault('idle_recheck',error),resume:true};}
    if(verdict==='unknown')return {outcome:'unknown',resume:true};
    if(verdict==='runnable'){try{if(!await settle(env,id,'running'))return {outcome:'superseded'};}catch(error){logOrchestrationFailure('idle_resume',id,round,error);}}
    return {outcome:verdict};
   });
   if(idl.outcome==='superseded')return {stop:'superseded',rounds:round+1};
   if(idl.outcome==='failed'||idl.outcome==='unknown'){
    await holdAfterFailure(round);
    // the record said retired (or could not be written): the instance works on, so it announces `running` again once the hold is over, best effort
    if(idl.phase!=='idle_retire'){const r=await guarded('idle_resume',round,()=>settle(env,id,'running'));if(r.ok&&r.value===false)return {stop:'superseded',rounds:round+1};}
    continue;
   }
   if(idl.outcome==='runnable')continue;
   return {stop:'idle',rounds:round+1};
  }
  // YIELD (the narrow EPG hold) and ERROR BACKOFF are deliberate holds, not an absence of work: the instance parks until the holder's lease expiry, or by the ADR 0098 tiers (1, 5, 15 minutes, then hourly) after repeated
  // storage or authority failures, and a kick wakes it earlier. The hold is NOT cancelled by the runnable-work re-check (that work is exactly what is held), so a repeated yield is one parked wait, never a loop.
  if(result.stop==='yield'||result.stop==='error_backoff'){
   errorRounds=result.stop==='error_backoff'?errorRounds+1:0;
   const now=Date.parse(nowIso(clock));
   const until=result.stop==='yield'&&result.wakeAt?Date.parse(result.wakeAt):now+DEFER_MINUTES[Math.min(errorRounds-1,DEFER_MINUTES.length-1)]*60000;
   // The park is the announced intent for a kick; the hold itself (a platform event wait) does not depend on it, so a park that cannot be written is logged and the instance still holds.
   await guarded('hold_park',round,()=>settle(env,id,'parked',{wakeAt:new Date(until).toISOString()}));
   await sleepFor('hold-'+round,Math.max(1000,until-now),null);
   const resumed=await guarded('hold_resume',round,()=>settle(env,id,'running'));
   if(resumed.ok&&resumed.value===false)return {stop:'superseded',rounds:round+1};
   continue;
  }
  errorRounds=0;
  if(result.stop==='generation_moved'){continue;}
  await guarded('retire',round,()=>settle(env,id,'retired'));
  return {stop:result.stop,rounds:round+1};
 }
 await guarded('retire',MAX_ROUNDS,()=>settle(env,id,'retired'));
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
