// AIR-786 / ADR 0240 decision 5 (the `enrichment` row of the per-type matrix, class (b), same-D1 witness) over ADR 0194 decisions 6 to 8. INERT: no Worker path imports this module, no drainer calls it and the
// legacy delivery (`writeEvent` to the R2 journal, then `settleOutbox`) is untouched. It is the per-type visibility adapter of the prediction event outbox, ready for a later, separately authorized switch.
//
// WHAT IT DOES. The witness of a prediction terminal Event is a row of `prediction_event_outbox` in the SAME D1 database as the Event tables. Publishing one row is therefore ONE D1 batch:
//   [aux fences, the conditional `pending -> delivered` UPDATE with its `changes()=1` postcondition, (stop rows) the run-not-superseded guard, the shared publisher's first-visibility statements, P18 journal tail].
// A Event that becomes visible and an outbox row that says `delivered` cannot disagree, and a lost reply is a re-read: the row is either `delivered` with its Event, or still `pending` with neither.
//
// WHAT IT KEEPS (nothing here merges two outcomes):
//   refused admission  a skipped request beyond the 256 active-pending cap is a diagnostic count, never a row and never an Event (admitOutbox, unchanged);
//   admitted skipped   a neutral, visible Event admitted lease-free (fence `target`): no run, lease, queue or film effect; replays as a no-op also at capacity and after compaction;
//   superseded         terminal and never visible: the adapter publishes nothing for it and refuses a pending stop row whose run a successor recovered (in the same batch);
//   quarantined        a hold: not visible until an EXPLICIT replay (`replay: true`), which settles through the same batch;
//   delivered          visible, with the digest of the admitted payload preserved on the row for ever.
// ADR 0194 decision 8 is unchanged: the `event_json` copy is NOT compacted at the flip; `compactSettled` removes it 14 days after `settled_at`, the key, event id, original `at`, state, `payload_digest` and
// `attempts` stay. A compacted row carries no payload and is settled by construction, so the adapter never rebuilds an Event from it.
//
// WHAT IT DOES NOT DO. It never truncates, stages or invents: an Event whose mapped details exceed the shared publisher's inline bound is REFUSED (`event_inline_bound_exceeded`), the row stays `pending` and the
// existing drain counts the failure (quarantine at the 8th). The exceptional sealed staging of ADR 0240 decision 7 stays deferred (AIR-776); `measureOutboxEvent` is the sizing gate that proves, per payload, whether the
// inline path fits. No new table, no scheduler, no universal outbox.
import {planEventInsert,eventOccurredAt,validateEvent,INLINE_MAX_DETAILS_BYTES,STATEMENT_BYTES} from './event-record-store.js';
import {FENCE_VIOLATION} from './event-authority.js';
import {AUX_LIMITS,planSettleOutbox,readOutboxRow,drainSnapshot,failOutbox,compactSettled,runNotSupersededGuard,sha256} from './prediction-aux-d1.js';

export const VISIBILITY_TYPE='enrichment';
// The name `pub` marks a payload written through the R2 `event_publication` index (ADR 0230); it is a transport marker of the legacy carrier, not Event content, so it is not copied into the D1 Event.
export const TRANSPORT_FIELDS=Object.freeze(['id','type','at','pub']);
// Names the served shape reserves (src/event-record-reader.js RESERVED_FIELDS): a payload carrying one at the top level cannot be served back as it was stored, so it is refused, never renamed.
const RESERVED_TOP=Object.freeze(['rev','seq','occurredAt','phase','refs','refsMore','origin']);
// The admission INSERT carries the payload inside one 100 KB statement (AUX_LIMITS.statementBytes) with the other columns and the SQL text, about 1.2 KB measured; a payload above the rest is refused at admission.
const ADMISSION_OVERHEAD_BYTES=1500;
const encoder=new TextEncoder();
const bytesOf=value=>encoder.encode(String(value)).length;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);

// Typed refusals. `code` is the machine value; the outcome of a row is never inferred from a message.
const fault=(code,detail)=>Object.assign(new Error(code),{code,...(detail?{detail}:{})});

// ---- the mapping: outbox row -> shared publisher input ----------------------------------------------------------------------------------------------------------------------------------------------------------
// The payload of a prediction terminal Event is not a list of film references: every film row lives inside `details` (`details.success[]`, `details.failure[]`). The mapping is therefore the same one the history
// import applied to the R2 archive (`mapLegacyObject`, type `enrichment`): `details` is the payload without its identity fields, `refs` and `sources` are empty. `occurredAt` is the row's ORIGINAL `at` (immutable on the
// outbox row, trigger `prediction_event_outbox_identity`), so a replay of the same identity always names the same occurrence.
export function eventInputOf(row){
 if(!row||typeof row!=='object')throw fault('outbox_row_missing');
 if(row.compacted||row.event==null)throw fault('outbox_compacted');
 const event=row.event;
 if(!isObject(event))throw fault('event_unmappable_shape','not_an_object');
 if(event.type!==VISIBILITY_TYPE)throw fault('event_unmappable_shape','type');
 if(String(event.id)!==String(row.eventId))throw fault('event_unmappable_shape','id');
 const reserved=RESERVED_TOP.filter(name=>own(event,name));
 if(reserved.length)throw fault('event_unmappable_shape','reserved:'+reserved.join(','));
 const occurredAt=eventOccurredAt(row.at);
 if(!occurredAt)throw fault('event_invalid_occurred_at');
 const details={};
 for(const key of Object.keys(event))if(!TRANSPORT_FIELDS.includes(key)&&event[key]!==undefined)details[key]=event[key];
 return {id:String(row.eventId),type:VISIBILITY_TYPE,occurredAt,phase:null,details:JSON.parse(JSON.stringify(details)),refs:[],sources:[]};
}

// ---- the sizing gate ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The outbox bounds `event_json` at 65,536 CHARACTERS (migration 0034). The shared publisher bounds the mapped `details` at INLINE_MAX_DETAILS_BYTES UTF-8 BYTES and a statement at STATEMENT_BYTES. Characters are not
// bytes, so the column CHECK alone does not prove that an admitted payload fits the inline path: this function measures the real mapped payload, and `fits` is the only claim it makes.
// `eventChars` counts Unicode code points, the unit of SQLite `length()` on the column CHECK; `admissible` is both bounds the outbox applies at admission (65,536 characters and the 100 KB statement).
export function measureOutboxEvent(event,{at=null}={}){
 const input=eventInputOf({event,eventId:event?.id,at:at||event?.at,compacted:false});
 const detailsText=JSON.stringify(input.details);
 const detailsBytes=bytesOf(detailsText);
 return {
  eventChars:[...JSON.stringify(event)].length,eventBytes:bytesOf(JSON.stringify(event)),detailsBytes,
  films:{success:Array.isArray(event.details?.success)?event.details.success.length:0,failure:Array.isArray(event.details?.failure)?event.details.failure.length:0},
  refs:0,sources:0,
  inlineBoundBytes:INLINE_MAX_DETAILS_BYTES,statementBoundBytes:STATEMENT_BYTES,
  admissible:[...JSON.stringify(event)].length<=65536&&bytesOf(JSON.stringify(event))+ADMISSION_OVERHEAD_BYTES<=AUX_LIMITS.statementBytes,
  fits:detailsBytes<=INLINE_MAX_DETAILS_BYTES,
 };
}

// ---- failure classification --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A batch aborts whole. The message of the abort says which assertion fired; an unknown failure is `event_visibility_unavailable` (the row stays pending and the drain counts an attempt).
function classify(error){
 if(error?.code&&/^(event_|outbox_|prediction_aux_)/.test(String(error.code)))return error;
 const message=String(error?.message??error);
 if(FENCE_VIOLATION.test(message))return fault('event_authority_stale');
 if(/event_identity_conflict|event_ref_conflict|event_source_conflict|event_legacy_key_conflict|event_record_immutable|event_ref_immutable|event_record_details|event_record_rev|event_record_phase/.test(message))return fault('event_identity_conflict');
 if(/event_incomplete/.test(message))return fault('event_record_incomplete');
 if(/CHECK constraint failed: ok|UNIQUE constraint failed|prediction_change_append_only/i.test(message))return fault('prediction_aux_cas');
 if(/prediction_aux_immutable|prediction_aux_outbox/i.test(message))return fault('prediction_aux_conflict');
 return fault('event_visibility_unavailable');
}
const prepare=(db,list)=>list.map(([sql,params=[]])=>db.prepare(sql).bind(...params));

// ---- one row ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// -> {outcome, row?, seq?}. Outcomes: `published` (this batch made the Event visible and the row delivered), `replayed` (the same Event was already visible; the row was flipped), `already_delivered`,
// `superseded`, `held` (quarantined, no explicit replay), `compacted`, `absent`. A refusal THROWS a typed error and writes nothing: the caller (the drain) counts the attempt as it always did.
// The fence is explicit and has no default (`guardsFor`): the writer lease the caller holds (`writer`), a run lease (`guard`), or `fence: 'target'` for a lease-free skipped row, where the CAS on the row itself is the fence.
export async function publishOutboxRow(env,authority,row,{guard=null,writer=null,fence=null,replay=false,now=Date.now}={}){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw fault('event_visibility_unavailable');
 const eventKey=typeof row==='string'?row:row?.eventKey;
 if(!eventKey)throw fault('outbox_row_missing');
 // The stored row is the truth, never the caller's copy: a settled, compacted or superseded identity is answered from it.
 const current=await readOutboxRow(db,eventKey).catch(error=>{throw classify(error);});
 if(!current)return {outcome:'absent',row:null};
 if(typeof row==='object'&&row.payloadDigest&&row.payloadDigest!==current.payloadDigest)throw fault('prediction_aux_conflict','outbox_digest_moved');
 if(current.state==='delivered')return {outcome:current.compacted?'compacted':'already_delivered',row:current};
 if(current.state==='superseded')return {outcome:'superseded',row:current};
 if(current.state==='quarantined'&&!replay)return {outcome:'held',row:current};
 if(current.compacted)throw fault('outbox_compacted');
 // The digest recorded at admission is evidence of exactly what was admitted: a payload that does not reproduce it is corruption, never published.
 if(await sha256(current.event)!==current.payloadDigest)throw fault('prediction_aux_corrupt','outbox_payload_digest');
 const input=eventInputOf(current);
 try{validateEvent(input);}catch(error){throw classify(error);}
 let plan,settle;
 try{
  plan=await planEventInsert(env,input);
  settle=await planSettleOutbox(db,authority,current.eventKey,'delivered',{guard,writer,fence,now,from:replay?['pending','quarantined']:['pending'],strict:true});
 }catch(error){throw classify(error);}
 // A stop row belongs to a run: a successor that recovered it makes the record superseded, and a superseded record is never visible. The compare-and-swap is on the run's OWN row, in this batch.
 const superseded=current.kind==='stop'&&current.runId?[runNotSupersededGuard(current.runId)]:[];
 const statements=[...prepare(db,settle.lead),...prepare(db,superseded),...plan.statements,...prepare(db,settle.tail)];
 try{await db.batch(statements);}
 catch(error){
  const failure=classify(error);
  // A lost reply, or a concurrent delivery of the same identity: the stored row decides. Delivered means the batch (or its twin) committed whole.
  const after=await readOutboxRow(db,current.eventKey).catch(()=>null);
  if(after?.state==='delivered'&&after.payloadDigest===current.payloadDigest)return {outcome:'already_delivered',row:after};
  if(after?.state==='superseded')return {outcome:'superseded',row:after};
  throw failure;
 }
 const after=await readOutboxRow(db,current.eventKey);
 if(after?.state!=='delivered')throw fault('event_visibility_unavailable','delivered_not_read_back');
 return {outcome:'published',row:after,id:plan.id,gen:plan.gen};
}

// ---- the drain (the EXISTING one, unchanged in order, budget and failure accounting) ------------------------------------------------------------------------------------------------------------------
// Reads the pending rows with the existing bounded `drainSnapshot` (latest run first, then oldest pending by (since, key); quarantined rows never take a slot), delivers each through `publishOutboxRow`, counts a failed
// delivery with the existing `failOutbox` (attempts + 1, quarantine at the 8th) and compacts settled payloads 14 days after `settled_at` with the existing `compactSettled`. Nothing here is a new scheduler.
export async function deliverVisible(env,authority,{runId=null,limit=AUX_LIMITS.drainLimit,guard=null,writer=null,fence=null,now=Date.now}={}){
 const db=env.DB;
 const report={checked:0,delivered:0,replayed:0,failed:0,quarantined:0,codes:{}};
 const snapshot=await drainSnapshot(db,{runId,limit,now});
 for(const row of snapshot.pending){
  report.checked++;
  try{
   const out=await publishOutboxRow(env,authority,row,{guard,writer,fence,now});
   if(out.outcome==='published')report.delivered++;
   else if(out.outcome==='already_delivered'||out.outcome==='superseded')report.replayed++;
   else{report.failed++;}
  }catch(error){
   report.failed++;report.codes[error.code||'unknown']=(report.codes[error.code||'unknown']||0)+1;
   try{if(await failOutbox(db,authority,row,{guard,writer,fence,now})==='quarantined')report.quarantined++;}catch{/* the next sweep counts it */}
  }
 }
 if(snapshot.compactable.length){try{await compactSettled(db,authority,{keys:snapshot.compactable,now});}catch{/* retried by the next sweep; never blocks a delivery */}}
 return report;
}
