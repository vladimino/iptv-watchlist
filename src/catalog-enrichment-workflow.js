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
import {readControl} from './catalog-enrichment-store.js';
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
// The idle verdict: the generation is read FIRST, then the proven-idle check, and the seal is bound to that generation, so a successor that takes and releases a lease in between is never folded in.
async function sealAtProvenIdle(env,{now,requireRetired}){
 const observedGen=await readAttemptGen(env);
 if(observedGen===null)return;
 if(await idleProof(env,{now})!=='idle')return;
 if(requireRetired){const {record}=await readRunRecord(env);if(!(record.phase==='retired'&&!record.successor))return;}
 await sealAt(env,{now,requireStopped:false,observedGen});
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
 if(!await hasRunnable(env,{now})){
  // nothing runnable: seal only on a PROVEN idle verdict (capability known, nothing runnable, nothing deferred to a future retry) AND a retired instance; never a parked, running, held or unknown state
  try{await sealAtProvenIdle(env,{now,requireRetired:true});}catch{/* retried by the next reconcile */}
  return {reconciled:true,created:false,reason:'nothing_runnable'};
 }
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
 // the occurrence cursor of the run: carried across the steps of this instance and, through the run record, across a handover
 let occAfter=(await readRunRecord(env)).record.occAfter??null;
 // INSTANCE-level accounting: the statements every executed step issued (failed calls included) accumulate across the steps of this instance, so the instance hands over at its own budget instead of every step starting
 // from zero; a replayed (cached) step issues nothing and adds nothing.
 let stepSpent=0,errorRounds=0;
 const spentNow=()=>stepSpent+orchestration.statements;
 const stepBase=deps.stepBudget||STEP_BUDGET;
 const base=deps.budget||BUDGET;
 for(let round=0;round<MAX_ROUNDS;round++){
  const control=await readControl(env);
  if(control.state!=='active'){await settle(env,id,'retired');return {stop:control.state==='paused'?'paused':'not_active',rounds:round};}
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
  // the terminal outbox entry and the owed episode transitions of this step reach the Events Log at EVERY terminal tick boundary, including a step continuation and an error or backoff stop
  await deliverOwed(env,Date.parse(nowIso(clock)));
  // a step that ended only at its own slice is NOT a handover of the instance: the next step continues here while the instance budget lasts
  if(result.stop==='handover'&&!result.instance&&spentNow()<base.handoverAt&&base.statements-spentNow()-base.reserve>=(base.stepEstimate||150)){last='step';continue;}
  last=result.stop;
  if(result.stop==='handover'){
   // the predecessor records the successor by compare-and-swap, creates it (idempotent by id) and stops; the successor re-checks the runnable work in full
   const run0=await readRunRecord(env);
   // the successor is strictly newer than this instance and than the record: it can never be this instance's own id
   const seq=Math.max(run0.record.seq,Number(id.slice(3))||0)+1,successor=instanceId(seq);
   if(await casRunRecord(env,run0,{phase:'running',instance:successor,seq,wakeAt:null,successor:null,at:nowIso(clock),occAfter})){
    const created=await createInstance(env,successor);
    if(!created.ok){await settle(env,id,'retired');return {stop:'handover_failed',reason:created.reason};}
    return {stop:'handover',successor};
   }
   continue; // another writer moved the record: re-read and decide again
  }
  if(result.stop==='parked'){
   // intent first, then the re-check: runnable work cancels the park
   const parked=await settle(env,id,'parked',{wakeAt:result.wakeAt});
   if(await hasRunnable(env,{now:nowIso(clock)})){await settle(env,id,'running');continue;}
   const ms=result.wakeAt?Math.max(0,Date.parse(result.wakeAt)-Date.parse(nowIso(clock))):MAX_WAIT_MS;
   await sleepFor('park-'+round,ms,result.wakeAt);
   await settle(env,id,'running');
   void parked;
   continue;
  }
  if(result.stop==='idle'){
   await settle(env,id,'retired');
   // the terminal empty-queue exit uses the same protocol: intent durable, then the re-check. The generation is captured BEFORE the re-check and bound to the seal.
   const observedGen=await readAttemptGen(env);
   if(await hasRunnable(env,{now:nowIso(clock)})){await settle(env,id,'running');continue;}
   // the actual idle verdict: intent durable, runnable re-check empty, and a PROVEN idle (nothing deferred, capability known); otherwise nothing is sealed
   if(observedGen!==null&&await idleProof(env,{now:nowIso(clock)})==='idle')await sealAt(env,{now:nowIso(clock),requireStopped:false,observedGen});
   return {stop:'idle',rounds:round+1};
  }
  // YIELD (the narrow EPG hold) and ERROR BACKOFF are deliberate holds, not an absence of work: the instance parks until the holder's lease expiry, or by the ADR 0098 tiers (1, 5, 15 minutes, then hourly) after repeated
  // storage or authority failures, and a kick wakes it earlier. The hold is NOT cancelled by the runnable-work re-check (that work is exactly what is held), so a repeated yield is one parked wait, never a loop.
  if(result.stop==='yield'||result.stop==='error_backoff'){
   errorRounds=result.stop==='error_backoff'?errorRounds+1:0;
   const now=Date.parse(nowIso(clock));
   const until=result.stop==='yield'&&result.wakeAt?Date.parse(result.wakeAt):now+DEFER_MINUTES[Math.min(errorRounds-1,DEFER_MINUTES.length-1)]*60000;
   await settle(env,id,'parked',{wakeAt:new Date(until).toISOString()});
   await sleepFor('hold-'+round,Math.max(1000,until-now),null);
   await settle(env,id,'running');
   continue;
  }
  errorRounds=0;
  if(result.stop==='generation_moved'){continue;}
  await settle(env,id,'retired');
  return {stop:result.stop,rounds:round+1};
 }
 await settle(env,id,'retired');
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
