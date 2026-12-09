// AIR-790 / ADR 0240 decision 5 (the two `discovery` rows of the per-type matrix) and decision 13, over ADR 0239. INERT: no Worker path imports this module, `src/discovery-workflow.js` still delivers
// through the R2 journal (`writeDiscoveryEvent`, the fault ledgers) and the executor record, and a deploy changes nothing. It is the per-type visibility adapter of Discovery, ready for a later, separately
// authorized switch (AIR-720). It adds no table, no queue, no scheduler and no second outbox: the durable witness stays the executor record's own `outbox`.
//
// 1. NORMAL CLOSE (class (b), same-database witness). The hourly close (`closeHourlyDiscoveryReport`) and the checkpoint that opens a work episode keep writing the Event they owe into `record.outbox`, in the SAME
//    compare-and-swap that attributes the deltas (unchanged). Where the executor record is a D1 row (the Discovery authority is `d1`) it lives in the SAME database as the Event tables, so publishing an outbox entry is
//    ONE D1 batch: [the workflow compare-and-swap that drops the entry, the generation fence, the shared publisher's first-visibility statements]. Visibility and "no longer pending" cannot disagree: a lost swap
//    (a concurrent checkpoint, close or twin delivery) rolls the Event back with it, a lost reply is a re-read. Where the executor record is not a served D1 row (`readWorkflow` is not handled, or the marker is not `d1`/`open` and the read is refused: ADR 0162 never reads it as the R2 objects) NOTHING is done here:
//    no cross-store atomicity is claimed and the legacy delivery plus external acknowledgement stays (the compatibility route of decision 5, exit: the Discovery authority is `d1`).
//    A row that already exists under the id is classified by the shared publisher (the closed graph of decision 4: `report_failed -> final`; a replay of the original or of the current revision and a stale outcome are
//    no-ops); that step is the publisher's own batch followed by the settlement of the entry, an idempotent pair that heals by re-read (NOT claimed atomic).
// 2. THE INDEPENDENT NOTICE (class (c), decision 13). A `report_failed` notice has no record witness by construction (the close it reports failed). `publishDiscoveryNoticeD1` is a DIRECT Event insert under its stable
//    id `discovery-hour-<generation>-<hour>` through the shared publisher: an exact replay is a no-op, a stale notice over the hour's final report is a settled no-op, and it is written even when the close was refused.
//    When D1 itself is unavailable nothing else is durable (owner direction (a)): no ledger, no synthetic backfill, the answer is `lost` with the code and the caller keeps the existing log line. Nothing here
//    suppresses a notice while D1 works.
//
// WHAT IS PRESERVED (nothing in this module changes a decision of the close): `resumed` / empty / delta semantics, quiet-hour silence (a quiet close publishes no Event, so it reaches no outbox and no row), identity
// (`discovery-hour-…`, `discovery-work-…`), the historical `provisional` only as a replay or as settled under a final, never admitted new. A legacy per-chain tick entry (`settled` without `type`) is a retired shape of
// the pre-hourly model: it is left in the outbox untouched and reported as `legacy`, it never becomes an Event here. The legacy ledgers stay until the retirement gate (AIR-798, after C2).
import {discoveryEventOfD1,publishDiscoveryEventD1} from './event-reference-d1.js';
import {admissionDigest,planEventInsert,publishEvent,readEvent} from './event-record-store.js';
import {readWorkflow,writeWorkflow} from './discovery-authority.js';

// A lost swap re-reads and retries a bounded number of times per entry: the loser of a concurrent settlement finds the entry gone (or the record moved) and never writes twice.
export const DELIVERY_ATTEMPTS=3;
const isDiscoveryEvent=entry=>Boolean(entry)&&typeof entry==='object'&&entry.type==='discovery'&&typeof entry.id==='string';

// The `outbox` of the executor record, as the legacy delivery reads it (`deliverDiscoveryOutbox`): entries of `type:'discovery'` are Events, anything else is a retired legacy tick shape.
export function outboxEntries(record){return Array.isArray(record?.outbox)?record.outbox:[];}
function without(record,index){return {...record,outbox:outboxEntries(record).filter((_,i)=>i!==index)};}

// Failure classification. A workflow batch that contains the Events statements aborts whole; the cause tells which assertion fired. The CHECK of the generation fence and of an Event assertion are both
// `CHECK constraint failed`, so a refused swap is NEVER classified from the message alone: the caller re-reads the record and the Event (`settle`) and only an unmoved record leaves the Event as the cause.
function classify(error){
 const code=String(error?.code||'');
 if(/^(event_|discovery_provisional)/.test(code))return code;
 const message=String(error?.cause?.message??error?.message??error);
 if(/event_authority_fence|event_authority_assert_ok/.test(message))return 'event_authority_stale';
 if(/event_identity_conflict|event_ref_conflict|event_source_conflict|event_legacy_key_conflict|event_record_immutable|event_record_details|event_record_rev|event_record_phase/.test(message))return 'event_identity_conflict';
 if(/event_incomplete/.test(message))return 'event_record_incomplete';
 return code==='discovery_window'||code==='discovery_epg_priority'?code:'event_visibility_unavailable';
}

// What the stored Event row says about an input: `absent`, `current` (a replay of the original or of the current revision), or `other` (a permitted transition, a stale outcome or a conflict: the publisher decides).
async function stored(env,input){
 const found=await readEvent(env,input.id);
 if(!found)return {state:'absent',row:null};
 const gen=await admissionDigest({id:input.id,type:input.type,occurredAt:input.occurredAt,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources});
 const row=found.row;
 return {state:gen===row.gen||gen===row.rev_digest?'current':'other',row};
}

// Settles ONE outbox entry. Returns {outcome, id, code?}: `published` (visible by this call, entry dropped in the same batch), `confirmed` (another settler won, the Event is proven visible and the entry gone),
// `replayed` / `mutated` / `settled` (the row existed: the publisher's classification, then the entry dropped), `legacy` (a retired tick shape, untouched), `deferred` (a held projector window or the EPG pause
// refused the record write, retry later), `refused` (a typed refusal, the entry stays pending) or `unavailable`.
async function settleEntry(env,entry){
 let input;
 if(!isDiscoveryEvent(entry))return {outcome:'legacy',id:null};
 try{input=discoveryEventOfD1(entry);}catch(error){return {outcome:'refused',id:entry.id,code:error.code||'event_invalid_discovery'};}
 for(let attempt=1;attempt<=DELIVERY_ATTEMPTS;attempt++){
  const state=await readWorkflow(env);
  if(!state.handled)return {outcome:'not_d1',id:input.id};
  const record=state.record;
  const index=outboxEntries(record).findIndex(item=>isDiscoveryEvent(item)&&item.id===input.id&&JSON.stringify(item)===JSON.stringify(entry));
  if(index<0){
   // The entry is gone from the record: only the Event decides whether that was a delivery. It is "confirmed" ONLY with the Event proven.
   const proof=await stored(env,input).catch(()=>null);
   return proof&&proof.state!=='absent'?{outcome:'confirmed',id:input.id}:{outcome:'unavailable',id:input.id,code:'entry_gone_unproven'};
  }
  let existing;
  try{existing=await stored(env,input);}catch(error){return {outcome:'unavailable',id:input.id,code:classify(error)};}
  if(input.phase==='provisional'&&(!existing.row||!['provisional','final'].includes(existing.row.phase)))return {outcome:'refused',id:input.id,code:'discovery_provisional_not_admitted'};
  let published=null;
  if(existing.state==='absent'){
   // First visibility: the Event statements and the record that drops the entry are ONE batch.
   let plan;
   try{plan=await planEventInsert(env,input);}catch(error){return {outcome:'refused',id:input.id,code:classify(error)};}
   try{
    const written=await writeWorkflow(env,without(record,index),state.etag,{appendStatements:plan.statements});
    if(written.saved){
     const proof=await stored(env,input);
     if(proof.state==='absent')return {outcome:'unavailable',id:input.id,code:'visible_not_read_back'};
     return {outcome:'published',id:input.id,gen:plan.gen};
    }
   }catch(error){
    const code=classify(error);
    if(code==='discovery_window'||code==='discovery_epg_priority')return {outcome:'deferred',id:input.id,code};
    // An abort that left the record unmoved is the Event's own refusal (a conflict, an authority that moved, an incomplete set): the entry stays pending and the next delivery sees it again.
    const after=await readWorkflow(env).catch(()=>null);
    if(after?.handled&&after.etag===state.etag)return {outcome:'refused',id:input.id,code};
   }
   // A lost swap (a concurrent checkpoint, close or twin settler) or a lost reply: re-read.
   continue;
  }
  // The row exists. The shared publisher classifies (replay of the original or of the current revision, `report_failed -> final`, a stale outcome); the entry is dropped by a settlement swap afterwards.
  try{published=await publishEvent(env,input);}catch(error){return {outcome:'refused',id:input.id,code:classify(error)};}
  try{
   const written=await writeWorkflow(env,without(record,index),state.etag);
   if(written.saved)return {outcome:published.outcome==='published'?'published':published.outcome,id:input.id,gen:published.gen};
  }catch(error){
   const code=classify(error);
   if(code==='discovery_window'||code==='discovery_epg_priority')return {outcome:'deferred',id:input.id,code};
   return {outcome:'unavailable',id:input.id,code};
  }
 }
 return {outcome:'unavailable',id:input.id,code:'write_conflict'};
}

// Delivers every Discovery Event pending in the executor record, oldest first, each one atomically with its own settlement. Never throws. `handled:false` means the executor record is an R2 object: nothing was
// done and the legacy delivery is the one in force. A refused or deferred entry stays in the record and does not stop the others (delivery is eventual, not ordered: ADR 0239 decision 3).
export async function deliverDiscoveryOutboxD1(env){
 const report={handled:true,delivered:0,pending:0,results:[]};
 let state;
 try{state=await readWorkflow(env);}catch(error){return {...report,handled:true,error:classify(error),results:[]};}
 if(!state.handled)return {...report,handled:false};
 const entries=outboxEntries(state.record);
 for(const entry of entries){
  const result=await settleEntry(env,entry).catch(error=>({outcome:'unavailable',id:entry?.id??null,code:classify(error)}));
  report.results.push(result);
  if(['published','confirmed','replayed','mutated','settled'].includes(result.outcome))report.delivered++;
  else report.pending++;
 }
 return report;
}

// The independent notice (decision 13). Returns {delivery, outcome, code}: `delivered` (visible, replayed or settled under a final report), `unavailable` (the Events authority is not `d1`: the legacy
// journal and ledger are the ones in force, nothing was written) or `lost` (D1 refused or is unreachable: not durable, never backfilled, the caller's log line is the trace).
export async function publishDiscoveryNoticeD1(env,notice){
 if(!notice||notice.type!=='discovery'||notice.kind!=='report_failed')return {delivery:'lost',outcome:null,code:'event_invalid_discovery'};
 const answer=await publishDiscoveryEventD1(env,notice);
 if(answer.result==='written'||answer.result==='exists')return {delivery:'delivered',outcome:answer.outcome,code:null};
 return {delivery:answer.code==='event_authority_legacy'?'unavailable':'lost',outcome:null,code:answer.code};
}
