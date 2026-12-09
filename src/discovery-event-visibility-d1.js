// AIR-790 / ADR 0240 decision 5 (the two `discovery` rows of the per-type matrix) and decision 13, over ADR 0239. INERT: no Worker path imports this module, `src/discovery-workflow.js` still delivers
// through the R2 journal (`writeDiscoveryEvent`, the fault ledgers) and the executor record, and a deploy changes nothing. It is the per-type visibility adapter of Discovery, ready for a later, separately
// authorized switch (AIR-720). It adds no table, no queue, no scheduler, no second publisher and no second outbox: the durable witness stays the executor record's own `outbox` (and the legacy `tick`).
//
// 1. NORMAL CLOSE AND START (class (b), same-database witness). The hourly close and the checkpoint that opens an episode keep writing the Event they owe into `record.outbox`, in the SAME compare-and-swap that
//    attributes the deltas (unchanged: the accumulator close is NOT moved into the Event transaction). The executor record is a D1 row in the SAME database as the Event tables, so publishing an entry is ONE D1 batch built
//    by the shared publisher itself: `publishEvent(env,input,{witness})`, whose witness is the record write that drops the entry (`planWorkflowWitness`: the revision compare-and-swap, the generation compare, the projector
//    window, the EPG pause and the pins, each asserted at commit). Every outcome of the shared classification (first visibility, an exact replay of the original or of the current revision, `report_failed -> final`, a
//    stale outcome that is a settled no-op) therefore commits the Event and the dropped entry together or neither: a refused or lost swap rolls the Event back with it, a lost reply is a re-read.
// 2. A DISAPPEARED WITNESS IS NOT A DELIVERY. When the entry is no longer in the record only a verified exact generation or revision of the SAME frozen body, or an accepted already-settled lifecycle outcome of the shared
//    classification (`discoveryPlan`), proves it was delivered. A predecessor only (the notice), a foreign occurrence, a non-hour Event, an inconsistent parent or an absent row prove nothing and nothing is written to
//    manufacture proof. An entry whose id is still present with a CHANGED body is never dropped.
// 3. THE INDEPENDENT NOTICE (class (c), decision 13). A `report_failed` notice has no record witness by construction. `publishDiscoveryNoticeD1` is a DIRECT Event insert under its stable id through the shared publisher.
//    While D1 answers it keeps the ordinary admission, retry and replay guarantees: a definitive refusal (a conflicting occurrence, an absent schema) is `refused` with its code, a recoverable or ambiguous failure is retried
//    a bounded number of times with a readback of the stored row (`unresolved` when D1 answers and the notice never landed). Only when D1 itself cannot be read is it `lost`: nothing else is durable (owner direction (a)),
//    no ledger, no synthetic backfill; the existing log line stays the trace. It is written even when the close was refused and never suppressed while D1 works.
// 4. LEGACY OBLIGATIONS. The current runtime still converts a settled `record.tick` and a settled legacy outbox entry with `discoveryTickEvent` (src/discovery-workflow.js). That conversion is injected
//    (`options.legacyEvent`), so the adapter neither copies nor retires it. Without the converter such an obligation is NEVER dropped, is reported as `legacy_unconverted` and counted in `residual`; `residualLegacy(record)`
//    is the fail-closed gate a switch must see at zero. An open (never settled) legacy tick is dropped by the record write alone, as the legacy delivery drops it.
// EVENTS AUTHORITY ON EVERY PATH. `readEvent` does not enforce the Events authority (the archive import reads the same rows), so a readback proves visibility only while the FRESH Events marker proves `d1`:
//    every entry attempt, the settlement proof, the disposal of an open legacy tick and the notice go through that one gate first (`event_authority_legacy` -> refused/unavailable, a damaged marker ->
//    `event_authority_unavailable`, nothing written, nothing read as delivery, no R2 fallback). `lost` is only a database that does not answer a bounded constant read; a damaged schema, a damaged marker or an
//    inconsistent row on a responding database stays typed (`refused`, `unavailable` or `unresolved`).
// AUTHORITY BOUNDARY. ADR 0162 `readAuthority` serves only `d1`/`open`; an installed `r2` or held marker is REFUSED (never read as the R2 objects) and `handled:false` is only the explicit uninstalled local stand-in. Nothing in
// this module writes the R2 Event journal, and once the Events marker is `d1` no producer may fall back to it. A non-`d1` Events marker refuses the entry and the notice without writing anything.
//
// WHAT IS PRESERVED: `resumed` / empty / delta semantics, quiet-hour silence (a quiet close publishes no Event, so it reaches no outbox), identity (`discovery-hour-…`, `discovery-work-…`), the historical `provisional`
// only as a replay or settled under a final and never admitted new. The legacy ledgers stay until the retirement gate (AIR-798, after C2).
import {discoveryEventOfD1,publishDiscoveryEventD1} from './event-reference-d1.js';
import {admissionDigest,discoveryPlan,publishEvent,readEvent,validateEvent} from './event-record-store.js';
import {planWorkflowWitness,readWorkflow,writeWorkflow} from './discovery-authority.js';
import {requireD1Route} from './event-authority.js';

// A lost swap re-reads and retries a bounded number of times per entry: the loser of a concurrent settlement finds the entry gone (or the record moved) and never writes twice.
export const DELIVERY_ATTEMPTS=3;
// The notice is retried only for recoverable or ambiguous failures, each followed by a readback of the stored row.
export const NOTICE_ATTEMPTS=3;
const isDiscoveryEvent=entry=>Boolean(entry)&&typeof entry==='object'&&entry.type==='discovery'&&typeof entry.id==='string';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

export function outboxEntries(record){return Array.isArray(record?.outbox)?record.outbox:[];}
// The legacy obligations of a record the adapter cannot convert on its own: a settled `tick` not yet delivered and every outbox entry that is not a typed Discovery Event. A switch gate must see zero.
export function residualLegacy(record){
 const tick=record?.tick&&typeof record.tick==='object'?1:0;
 return tick+outboxEntries(record).filter(entry=>!isDiscoveryEvent(entry)).length;
}

// What a pending item is: `outbox` (a typed Event, or a legacy settled entry converted by the injected converter) or `tick` (the legacy per-chain tick). `event` is the Event to publish, `null` for an open tick
// (dropped without an Event) and `undefined` for an obligation that cannot be converted. Pure.
function itemsOf(record,legacyEvent){
 const items=[];
 const tick=record?.tick&&typeof record.tick==='object'?record.tick:null;
 if(tick)items.push({kind:'tick',entry:tick,event:tick.settled?(tick.delivered===true?null:convert(legacyEvent,tick)):null});
 for(const entry of outboxEntries(record)){
  if(isDiscoveryEvent(entry))items.push({kind:'outbox',entry,event:entry});
  else items.push({kind:'outbox',entry,event:entry?.settled?convert(legacyEvent,entry):undefined});
 }
 return items;
}
function convert(legacyEvent,entry){
 if(typeof legacyEvent!=='function')return undefined;
 try{const event=legacyEvent(entry);return isDiscoveryEvent(event)?event:undefined;}catch{return undefined;}
}
function without(record,item){
 if(item.kind==='tick'){const {tick,...rest}=record;return rest;}
 const index=outboxEntries(record).findIndex(entry=>same(entry,item.entry));
 return {...record,outbox:outboxEntries(record).filter((_,i)=>i!==index)};
}
// Where an item is now: `present` (the same frozen entry), `changed` (the same identity carries another body: never dropped) or `gone`.
function locate(record,item){
 if(item.kind==='tick'){const tick=record?.tick;return tick&&typeof tick==='object'?(same(tick,item.entry)?'present':item.entry?.id!==undefined&&tick.id===item.entry.id?'changed':'gone'):'gone';}
 const entries=outboxEntries(record);
 if(entries.some(entry=>same(entry,item.entry)))return 'present';
 const id=item.entry?.id;
 return id!==undefined&&entries.some(entry=>entry?.id===id)?'changed':'gone';
}

// Failure classification. A batch aborts whole; the cause names the assertion that fired. `event_witness_unmatched` is the record side (a lost swap, a moved generation, a held gate), never an Event refusal.
function classify(error){
 const code=String(error?.code||'');
 if(heldGate(code))return code;
 if(/^(event_|discovery_provisional)/.test(code))return code;
 const message=String(error?.cause?.message??error?.message??error);
 if(/event_authority_fence|event_authority_assert_ok/.test(message))return 'event_authority_stale';
 if(/event_witness_unmatched/.test(message))return 'event_witness_unmatched';
 if(/event_identity_conflict|event_ref_conflict|event_source_conflict|event_legacy_key_conflict|event_record_immutable|event_record_details|event_record_rev|event_record_phase/.test(message))return 'event_identity_conflict';
 if(/event_incomplete/.test(message))return 'event_record_incomplete';
 return code==='discovery_window'||code==='discovery_epg_priority'?code:'event_visibility_unavailable';
}

// The Events authority gate, FRESH, for EVERY path of this module that reads or writes an Event or disposes of an obligation: `readEvent` verifies the row and the schema but deliberately NOT the Events authority (the
// archive import reads the same rows), so a readback is a proof of VISIBILITY only while the marker proves `d1`. -> {ok:true} or {ok:false,code,reason,definitive}: `event_authority_legacy` (the legacy path is in force)
// or `event_authority_unavailable` (a damaged or unreadable marker; a `read_failed` reason is the only recoverable one). Never an R2 fallback, never a new gate beyond the existing marker.
async function eventsGate(env){
 try{await requireD1Route(env);return {ok:true};}
 catch(error){
  const code=String(error?.code||'event_authority_unavailable'),reason=error?.reason??null;
  return {ok:false,code,reason,definitive:code==='event_authority_legacy'||code==='event_authority_unavailable'&&reason!=='read_failed'};
 }
}
// Full D1 outage is NOT "a SELECT failed": it is that the database does not answer even a bounded constant read. A damaged schema, a damaged marker or an inconsistent row on a responding database is never an outage.
async function dbAnswers(env){try{await env.DB.prepare('SELECT 1 AS ok').first();return true;}catch{return false;}}
// Definitive faults of the stored Event or its schema: unchanged by a retry, typed and never `lost`.
const DEFINITIVE_FAULT=/^(event_record_schema_invalid|event_record_schema_absent|event_record_inconsistent|event_inline_bound_exceeded|event_record_incomplete)$/;
const gateOutcome=(gate,id)=>({outcome:gate.code==='event_authority_legacy'?'refused':'unavailable',id,code:gate.code,...(gate.reason?{reason:gate.reason}:{})});

// The proof that an input is visible, only under a proven `d1` Events authority. `exact`: the same frozen body is the stored original (`gen`) or current revision (`rev_digest`). `settled`: the shared
// classification says a stale outcome is a settled no-op (the stored phase is at or above the input's, same occurrence, no children, same sources). A row that is a mutation still owed, a conflict or a foreign
// body is `none`; an absent row is `absent`; a marker that does not prove `d1` is `gated` (code, reason); a definitive schema/row fault is `faulty` (code); any other read failure is `unreadable`. Reuses
// `discoveryPlan`, never a second phase graph.
async function proof(env,input){
 const gate=await eventsGate(env);
 if(!gate.ok)return {state:'gated',code:gate.code,reason:gate.reason,row:null};
 let found;
 try{found=await readEvent(env,input.id);}catch(error){
  const code=String(error?.code||'event_record_unavailable');
  return {state:DEFINITIVE_FAULT.test(code)?'faulty':'unreadable',code,row:null};
 }
 if(!found)return {state:'absent',row:null};
 if(found.row.type!==input.type)return {state:'none',row:found.row};
 const gen=await admissionDigest({id:input.id,type:input.type,occurredAt:input.occurredAt,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources});
 if(gen===found.row.gen||gen===found.row.rev_digest)return {state:'exact',row:found.row};
 // `discoveryPlan` classifies a VALIDATED input (the publisher's own normal form), never the raw mapping.
 try{if(discoveryPlan(found,validateEvent(input)).kind==='settled')return {state:'settled',row:found.row};}catch{}
 return {state:'none',row:found.row};
}
const proven=result=>result.state==='exact'||result.state==='settled';
const heldGate=code=>code==='discovery_window'||code==='discovery_epg_priority';

// Settles ONE pending item. Returns {outcome,id,code?}: `published` / `replayed` / `mutated` / `settled` (the shared publisher's own outcome, committed with the dropped entry), `confirmed` (the entry is gone and the
// Event is PROVEN by `proof`), `dropped` (an open legacy tick removed, no Event), `legacy_unconverted` (no converter: untouched), `deferred` (a held projector window or the EPG pause), `refused` (a typed refusal, the
// entry stays pending) or `unavailable`.
async function settleItem(env,item){
 const {event}=item;
 const label=event?.id??item.entry?.id??null;
 if(event===undefined)return {outcome:'legacy_unconverted',id:label};
 let input=null;
 if(event!==null){
  try{input=discoveryEventOfD1(event);}catch(error){return {outcome:'refused',id:label,code:error.code||'event_invalid_discovery'};}
 }
 for(let attempt=1;attempt<=DELIVERY_ATTEMPTS;attempt++){
  let state;
  try{state=await readWorkflow(env);}catch(error){return {outcome:'unavailable',id:label,code:classify(error)};}
  if(!state.handled)return {outcome:'not_d1',id:label};
  // The Events authority first: a non-`d1` or damaged marker refuses everything, the disposal of an open legacy tick and the read-only settlement proof included.
  const gate=await eventsGate(env);
  if(!gate.ok)return gateOutcome(gate,label);
  const where=locate(state.record,item);
  if(where==='changed')return {outcome:'refused',id:label,code:'entry_changed'};
  if(where==='gone'){
   // A disappeared witness authorizes nothing: only a verified frozen Event, or an accepted settled outcome, proves a delivery.
   if(input===null)return {outcome:'dropped',id:label};
   const found=await proof(env,input);
   if(proven(found))return {outcome:'confirmed',id:input.id,gen:found.row.gen};
   if(found.state==='gated')return gateOutcome(found,input.id);
   // a typed fault (damaged schema, inconsistent row, unreadable row) is carried, never read as a delivery or as an outage
   return {outcome:'unavailable',id:input.id,code:['faulty','unreadable'].includes(found.state)?found.code:'entry_gone_unproven'};
  }
  const record=without(state.record,item);
  if(input===null){
   try{
    const written=await writeWorkflow(env,record,state.etag);
    if(written.saved)return {outcome:'dropped',id:label};
   }catch(error){
    const code=classify(error);
    return heldGate(code)?{outcome:'deferred',id:label,code}:{outcome:'unavailable',id:label,code};
   }
   continue;
  }
  if(input.phase==='provisional'){
   const existing=await proof(env,input);
   if(!existing.row||!['provisional','final'].includes(existing.row.phase))return {outcome:'refused',id:input.id,code:'discovery_provisional_not_admitted'};
  }
  const plan=await planWorkflowWitness(env,record,state.etag);
  if(!plan.planned)return {outcome:'unavailable',id:input.id,code:'write_not_planned'};
  let published;
  try{published=await publishEvent(env,input,{witness:plan.witness});}
  catch(error){
   const code=classify(error);
   if(code==='event_authority_stale')return {outcome:'refused',id:input.id,code};
   if(!['event_witness_unmatched','event_visibility_unavailable','event_record_contended','event_record_unavailable'].includes(code))return {outcome:'refused',id:input.id,code};
   // The record side (or a lost reply). A held projector window or the EPG pause is a typed deferral; anything else is decided by the re-read at the top of the loop (a moved record, an entry that is gone and the proof).
   try{await plan.diagnose(error);}catch(typed){if(heldGate(typed?.code))return {outcome:'deferred',id:input.id,code:typed.code};}
   continue;
  }
  const found=await proof(env,input);
  if(found.state==='gated')return gateOutcome(found,input.id);
  if(!proven(found))return {outcome:'unavailable',id:input.id,code:['faulty','unreadable'].includes(found.state)?found.code:'visible_not_read_back'};
  return {outcome:published.outcome,id:input.id,gen:published.gen};
 }
 return {outcome:'unavailable',id:label,code:'write_conflict'};
}

// Delivers every pending Discovery obligation in the executor record, oldest first, each one atomically with its own settlement. Never throws. `handled:false` is the explicit uninstalled stand-in; a marker that is not
// `d1`/`open` is a refused read (`error`), never a fallback. `options.legacyEvent` converts a settled legacy tick or entry (the runtime's `discoveryTickEvent`); without it such an obligation is left untouched
// and counted in `residual`. A refused or deferred entry stays in the record and does not stop the others (delivery is eventual, not ordered: ADR 0239 decision 3).
export async function deliverDiscoveryOutboxD1(env,{legacyEvent=null}={}){
 const report={handled:true,delivered:0,pending:0,residual:0,results:[]};
 let state;
 try{state=await readWorkflow(env);}catch(error){return {...report,error:classify(error)};}
 if(!state.handled)return {...report,handled:false};
 for(const item of itemsOf(state.record,legacyEvent)){
  const result=await settleItem(env,item).catch(error=>({outcome:'unavailable',id:item.entry?.id??null,code:classify(error)}));
  report.results.push(result);
  if(['published','confirmed','replayed','mutated','settled','dropped'].includes(result.outcome))report.delivered++;
  else report.pending++;
  if(result.outcome==='legacy_unconverted')report.residual++;
 }
 return report;
}

// The independent notice (decision 13). Returns {delivery,outcome,code,attempts}:
//   `delivered`   visible, replayed, or settled under the hour's final report (an exact replay and a stale notice are successes);
//   `unavailable` the Events authority does not prove `d1` (legacy, or a damaged marker): nothing was written and nothing read as delivery;
//   `refused`     a definitive refusal while D1 answers (a conflicting occurrence, an absent or invalid schema, an inconsistent row, an invalid notice): never retried, never lost silently;
//   `unresolved`  D1 answers (the stored row was read back) but the notice never landed after the bounded retries: a typed diagnostic, the caller's log line is the trace;
//   `lost`        D1 itself does not answer a bounded constant read (the owner exception of decision 13): not durable, no ledger, no backfill. A failed SELECT on a responding database is never an outage.
const DEFINITIVE=/^(event_identity_conflict|event_invalid_|event_record_schema_absent|event_record_schema_invalid|event_record_inconsistent|event_inline_bound_exceeded|event_record_incomplete|discovery_provisional_not_admitted|event_unmappable)/;
export async function publishDiscoveryNoticeD1(env,notice){
 if(!notice||notice.type!=='discovery'||notice.kind!=='report_failed')return {delivery:'refused',outcome:null,code:'event_invalid_discovery',attempts:0};
 let input;
 try{input=discoveryEventOfD1(notice);}catch(error){return {delivery:'refused',outcome:null,code:error.code||'event_invalid_discovery',attempts:0};}
 let last='event_record_unavailable';
 for(let attempt=1;attempt<=NOTICE_ATTEMPTS;attempt++){
  // The Events authority gate first, fresh. A legacy marker or a damaged one (an unchanged definitive fault) is answered `unavailable` and nothing is written or read as delivery; only an unreadable marker
  // (`read_failed`) is retried, and it is `lost` only when the database itself does not answer.
  const gate=await eventsGate(env);
  if(!gate.ok){
   if(gate.definitive)return {delivery:'unavailable',outcome:null,code:gate.code,...(gate.reason?{reason:gate.reason}:{}),attempts:attempt};
   last=gate.code;continue;
  }
  const answer=await publishDiscoveryEventD1(env,notice);
  if(answer.result==='written'||answer.result==='exists')return {delivery:'delivered',outcome:answer.outcome,code:null,attempts:attempt};
  if(answer.code==='event_authority_legacy')return {delivery:'unavailable',outcome:null,code:answer.code,attempts:attempt};
  if(DEFINITIVE.test(String(answer.code)))return {delivery:'refused',outcome:null,code:answer.code,attempts:attempt};
  // Recoverable or ambiguous (the reply may have been lost after the commit): the stored row decides before anything is retried.
  last=answer.code;
  const found=await proof(env,input);
  if(proven(found))return {delivery:'delivered',outcome:'confirmed',code:null,attempts:attempt};
  if(found.state==='faulty')return {delivery:'refused',outcome:null,code:found.code,attempts:attempt};
  if(found.state==='gated'&&found.code==='event_authority_legacy')return {delivery:'unavailable',outcome:null,code:found.code,attempts:attempt};
 }
 // Not landed after the bounded retries. `lost` (decision 13: no ledger, no backfill) only when the database does not answer at all; a responding database leaves a typed `unresolved` and the diagnostic code.
 return {delivery:await dbAnswers(env)?'unresolved':'lost',outcome:null,code:last,attempts:NOTICE_ATTEMPTS};
}
