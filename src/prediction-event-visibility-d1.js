// AIR-786 / ADR 0240 decision 5 (the `enrichment` row of the per-type matrix, class (b), same-D1 witness) over ADR 0194 decisions 6 to 8.
// AIR-720 (C2) wired `auxFlushRow` on the Events marker `d1` (bundle scope, not an ES import). AIR-803 keep: `state`, `attempts`, `since`,
// `settled_at` and `last_attempt_at` stay; owed work is `state='pending'`, not absence of `event_record`. The leftover `r2` loop
// (`writeEvent` then `settleOutbox`) is retained while the marker is not `d1`.
//
// WHAT IT DOES. The witness of a prediction terminal Event is a row of `prediction_event_outbox` in the SAME D1 database as the Event tables. Publishing one row is therefore ONE D1 batch:
//   [aux fences, the conditional `pending -> delivered` UPDATE with its `changes()=1` postcondition, (stop rows) the run-not-superseded guard, the shared publisher's first-visibility statements, P18 journal tail].
// A Event that becomes visible and an outbox row that says `delivered` cannot disagree, and a lost reply is a re-read: the row is either `delivered` with its Event, or still `pending` with neither.
//
// WHAT IT KEEPS (nothing here merges two outcomes):
//   refused admission  a skipped request beyond the 256 active-pending cap is a diagnostic count, never a row and never an Event (admitOutbox, unchanged);
//   admitted skipped   a neutral, visible Event admitted lease-free (fence `target`): no run, lease, queue or film effect; replays as a no-op also at capacity and after compaction;
//   superseded         terminal and never visible: the adapter publishes nothing for it and settles a pending stop row whose run a successor recovered as superseded (never a `film_id` row);
//   quarantined        a hold: not visible until an EXPLICIT replay (`replay: true`), which settles through the same batch;
//   delivered          visible, with the digest of the admitted payload preserved on the row for ever.
// ADR 0194 decision 8 is unchanged: the `event_json` copy is NOT compacted at the flip; `compactSettled` removes it 14 days after `settled_at`, the key, event id, original `at`, state, `payload_digest` and
// `attempts` stay. A compacted row carries no payload and is settled by construction, so the adapter never rebuilds an Event from it.
//
// THE SEAM. This module is ONE ATOMIC PUBLICATION PRIMITIVE, not a drain. The orchestration stays in `auxDeliverPending`, `auxFlushRow`, `recordRunStop` in src/enrichment.js: the latest-row
// reconstruction, the partial-stop path through `recordRunStop`, the three attempts per delivery (ADR 0194 decision 6), the non-throwing outer boundary, the bounded `failOutbox` accounting and `compactSettled`. AIR-720 replaced
// ONLY the two statements inside the `d1` attempt loop of `auxFlushRow` (`writeEvent` then `settleOutbox(...,'delivered')`) by ONE call of `publishOutboxRow`, and treats `published`, `confirmed`, `already_delivered`, `superseded`
// and `compacted` as delivered (a settled row), every thrown error as a failed attempt. The leftover `r2` loop is unchanged. The caller passes a FRESH
// authority per row (`requireAuxD1`): with active P18 journaling a successful settle moves the aux generation, and a row delivered under the previous snapshot is refused (`prediction_aux_cas`), never written.
//
// WHAT IT DOES NOT DO. It never truncates, stages or invents: an Event whose mapped details exceed the shared publisher's inline bound is REFUSED (`event_inline_bound_exceeded`), the row stays `pending` and the
// existing drain counts the failure (quarantine at the 8th). The exceptional sealed staging of ADR 0240 decision 7 stays deferred (AIR-776); `measureOutboxEvent` is the sizing gate that proves, per payload, whether the
// inline path fits. No new table, no scheduler, no universal outbox.
import {planEventInsert,readEvent,admissionDigest,eventOccurredAt,validateEvent,parentStatementBytes,D1_STATEMENT_BYTES,INLINE_MAX_DETAILS_BYTES,STATEMENT_BYTES} from './event-record-store.js';
import {FENCE_VIOLATION} from './event-authority.js';
import {admissionVerdict,assertStatements,runBatch,planSettleOutbox,readOutboxRow,runNotSupersededGuard,sha256} from './prediction-aux-d1.js';

export const VISIBILITY_TYPE='enrichment';
// The name `pub` marks a payload written through the R2 `event_publication` index (ADR 0230); it is a transport marker of the legacy carrier, not Event content, so it is not copied into the D1 Event.
export const TRANSPORT_FIELDS=Object.freeze(['id','type','at','pub']);
// Names the served shape reserves (src/event-record-reader.js RESERVED_FIELDS): a payload carrying one at the top level cannot be served back as it was stored, so it is refused, never renamed.
const RESERVED_TOP=Object.freeze(['rev','seq','occurredAt','phase','refs','refsMore','origin']);
const encoder=new TextEncoder();
const bytesOf=value=>encoder.encode(String(value)).length;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);

// Typed refusals. `code` is the machine value; the outcome of a row is never inferred from a message.
const fault=(code,detail)=>Object.assign(new Error(code),{code,...(detail?{detail}:{})});

// The journal key the legacy delivery derives from the event (src/worker.js removalEventKey) and that `auxFlushRow` checks against the stored `journal_key` before it writes: a row whose key does not name its own event is
// refused, never published. The key stays on the row as lineage after the switch.
export function journalKeyOf(event){
 if(Number(event?.pub)===2&&event?.id)return 'events/pub/'+event.id+'.json';
 const ms=Date.parse(event?.at);
 if(!Number.isFinite(ms)||!event?.id)return null;
 return 'events/items/'+String(9999999999999-ms).padStart(13,'0')+'-'+event.id+'.json';
}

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
 // The identity of the row: the stored journal key must name this event, and the original `at` of the row is the event's own `at` whenever the event carries one in the admitted form (admission stamped the row otherwise).
 const key=journalKeyOf(event);
 if(row.journalKey&&key&&row.journalKey!==key)throw fault('event_publication_identity');
 if(typeof event.at==='string'&&/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(event.at)&&event.at.length===24&&event.at!==row.at)throw fault('event_publication_identity','original_at');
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
export async function measureOutboxEvent(event,{at=null,kind='stop',identity='sizing'}={}){
 const input=eventInputOf({event,eventId:event?.id,at:at||event?.at,compacted:false});
 const admission=await admissionVerdict({kind,identity,event,journalKey:journalKeyOf(event)});
 const detailsText=JSON.stringify(input.details);
 const detailsBytes=bytesOf(detailsText);
 const parentBytes=parentStatementBytes({...input,occurred:input.occurredAt,detailsText});
 return {
  eventChars:[...JSON.stringify(event)].length,eventBytes:bytesOf(JSON.stringify(event)),detailsBytes,
  films:{success:Array.isArray(event.details?.success)?event.details.success.length:0,failure:Array.isArray(event.details?.failure)?event.details.failure.length:0},
  refs:0,sources:0,
  inlineBoundBytes:INLINE_MAX_DETAILS_BYTES,statementBoundBytes:STATEMENT_BYTES,
  admission,admissible:admission.admissible,
  // The exact fit of the mapped parent statement (SQL text + every bound value) within the documented D1 statement; the global inline bound is not the criterion for this adapter (AIR-720 P1.4a).
  parentStatementBytes:parentBytes,statementLimitBytes:D1_STATEMENT_BYTES,
  fits:parentBytes<=D1_STATEMENT_BYTES,
  // The frozen-row path delivers an admitted payload whose parent statement does not fit (details bounded by the 2,000,000-byte column only).
  deliverable:detailsBytes<=2000000,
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

// ---- proof of visibility ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A `delivered` row alone never proves an Event: a row settled by the legacy delivery (R2 journal) or by any other path carries no D1 Event. Every acknowledgement of an already settled identity therefore reads the
// Event back through the shared reader (`readEvent`: complete, self-consistent generation) and compares its admission generation with the one this row maps to. Unproven means fail closed (a typed error, the
// row is not acknowledged), never a guessed success.
async function proveEvent(env,plan){
 let state;
 try{state=await readEvent(env,plan.id);}
 catch(error){throw classify(error);}
 if(!state)throw fault('event_visibility_unproven');
 if(state.row.gen!==plan.gen&&state.row.rev_digest!==plan.gen)throw fault('event_identity_conflict');
 return state;
}
const isSettled=row=>row&&(row.state==='delivered'||row.state==='superseded');

// ---- one row ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// -> {outcome, row?, id?, gen?}. Outcomes: `published` (this batch made the Event visible and the row delivered), `confirmed` (the row is delivered and its Event is proven visible; includes the twin that won a race
// and a lost reply), `already_delivered` (same, answered from the stored row after the proof), `superseded` (a recovered stop: settled superseded, no Event, no attempt), `held` (quarantined, no explicit replay),
// `compacted` (settled, payload removed 14 days after `settled_at`; nothing is rebuilt), `absent`. A refusal THROWS a typed error and writes nothing: the caller counts the attempt as it always did.
// The fence is explicit and has no default (`guardsFor`): the writer lease the caller holds (`writer`), a run lease (`guard`), or `fence: 'target'` for a lease-free skipped row, where the CAS on the row itself is the fence.
export async function publishOutboxRow(env,authority,row,{guard=null,writer=null,fence=null,replay=false,now=Date.now}={}){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw fault('event_visibility_unavailable');
 const eventKey=typeof row==='string'?row:row?.eventKey;
 if(!eventKey)throw fault('outbox_row_missing');
 // The stored row is the truth, never the caller's copy.
 const current=await readOutboxRow(db,eventKey).catch(error=>{throw classify(error);});
 if(!current)return {outcome:'absent',row:null};
 if(typeof row==='object'&&row.payloadDigest&&row.payloadDigest!==current.payloadDigest)throw fault('prediction_aux_conflict','outbox_digest_moved');
 if(current.state==='superseded')return {outcome:'superseded',row:current};
 if(current.state==='quarantined'&&!replay)return {outcome:'held',row:current};
 // A compacted payload cannot be mapped and the row is settled by construction; its Event, if any, is not rebuilt here.
 if(current.compacted)return current.state==='delivered'?{outcome:'compacted',row:current}:(()=>{throw fault('outbox_compacted');})();
 // The digest recorded at admission is evidence of exactly what was admitted: a payload that does not reproduce it is corruption, never published.
 if(await sha256(current.event)!==current.payloadDigest)throw fault('prediction_aux_corrupt','outbox_payload_digest');
 // SUPERSESSION DOES NOT DEPEND ON PUBLICATION ELIGIBILITY (re-review P1.2). A stop row whose run a successor recovered needs no Event body and no publication plan: it is settled `superseded` BEFORE the Event-specific
 // mapping, the inline bound and the publisher's schema gate, so an oversized or otherwise unpublishable payload of a recovered run is a settlement, not a failed delivery.
 // A `film_id` stop row is never superseded: the recovery close itself marks its run `recoveredByRunId` in the batch that admits this row, and it is the run's only terminal Event.
 const isStop=current.kind==='stop'&&current.runId&&current.event?.keyScheme!=='film_id';
 const from=replay?['pending','quarantined']:['pending'];
 const supersede=async()=>{
  const settle=await planSettleOutbox(db,authority,current.eventKey,'superseded',{guard,writer,fence,supersededRun:current.runId,now,from,strict:true});
  // The EXISTING aux statement budget (`runBatch`: 100 KiB of SQL literal bytes, 100 binds), checked before dispatch.
  await runBatch(db,[...settle.lead,...settle.tail]);
  const after=await readOutboxRow(db,current.eventKey);
  if(after?.state!=='superseded')throw fault('event_visibility_unavailable','superseded_not_read_back');
  return {outcome:'superseded',row:after};
 };
 const supersedeOrRead=async()=>{
  try{return await supersede();}
  catch(error){const after=await readOutboxRow(db,current.eventKey).catch(()=>null);if(after?.state==='superseded')return {outcome:'superseded',row:after};throw classify(error);}
 };
 if(isStop&&current.state!=='delivered'&&await runRecovered(db,current.runId))return supersedeOrRead();
 const input=eventInputOf(current);
 // The mapped parent statement fits one statement (exact fit), or - for an admitted event whose parent statement does not - the details are selected from the frozen outbox row IN THE SAME BATCH, behind a bounded
 // comparison of its exact raw body (`frozenRowPlan`), never truncated and never staged.
 let frozen=false;
 try{validateEvent(input,{fit:true});}catch(error){if(error?.code==='event_inline_bound_exceeded')frozen=true;else throw classify(error);}
 let plan;
 try{plan=await planEventInsert(env,input,frozen?{detailsFrom:detailsFromFrozenRow(current)}:{fit:true});}
 catch(error){
  // A refused publication plan (inline bound, schema gate) for a run that is recovered in the meantime is still a supersession.
  if(isStop&&current.state!=='delivered'&&await runRecovered(db,current.runId).catch(()=>false))return supersedeOrRead();
  throw classify(error);
 }
 if(current.state==='delivered'){await proveEvent(env,plan);return {outcome:'already_delivered',row:current,id:plan.id,gen:plan.gen};}
 // A pre-existing parent is VERIFIED BEFORE the settlement batch (re-review P1.1): the transaction-time assertions of the shared publisher match the stored generation and the child counts only, so a parent with the intended
 // `gen` but a stored body that does not reproduce its digest (zero refs and sources, as for `enrichment`) would let the witness flip commit and be refused only afterwards, leaving a settled row with no valid Event.
 // The shared reader (`readEvent`) checks the complete, self-consistent generation; an unverifiable parent is a bounded refusal with the row still pending. Event rows are immutable (triggers), so a verified parent
 // stays verified until the batch commits. No parent is rewritten and no settled history is re-enqueued.
 let existing;
 try{existing=await readEvent(env,plan.id);}catch(error){throw classify(error);}
 if(existing&&existing.row.gen!==plan.gen&&existing.row.rev_digest!==plan.gen)throw fault('event_identity_conflict');

 let settle;
 try{settle=await planSettleOutbox(db,authority,current.eventKey,'delivered',{guard,writer,fence,now,from:replay?['pending','quarantined']:['pending'],strict:true});}
 catch(error){throw classify(error);}
 const guards=isStop?[runNotSupersededGuard(current.runId)]:[];
 // The aux part of the composed batch (fences, settle, supersession guard and the P18 tail with the full row in `evidence_json`) goes through the EXISTING budget validator before anything is dispatched; the Event statements
 // keep the shared publisher's own bounds. Nothing is split: the batch stays one atomic unit.
 try{assertStatements([...settle.lead,...guards,...settle.tail]);}catch(error){throw classify(error);}
 // The raw-body guards run right after the authority fence and BEFORE the parent insert that selects from the frozen row.
 const eventStatements=frozen?[plan.statements[0],...frozenRowGuards(env,current),...plan.statements.slice(1)]:plan.statements;
 const statements=[...prepare(db,settle.lead),...prepare(db,guards),...eventStatements,...prepare(db,settle.tail)];
 try{await db.batch(statements);}
 catch(error){
  const failure=classify(error);
  // A lost reply, a concurrent twin or a recovery that won the race: the stored row decides, and `delivered` is acknowledged ONLY with its Event proven.
  const after=await readOutboxRow(db,current.eventKey).catch(()=>null);
  if(after?.state==='superseded')return {outcome:'superseded',row:after};
  if(after?.state==='delivered'&&after.payloadDigest===current.payloadDigest){await proveEvent(env,plan);return {outcome:'confirmed',row:after,id:plan.id,gen:plan.gen};}
  // The supersession guard aborted the batch: re-check the run and settle it superseded instead of failing the attempt.
  if(isStop&&failure.code==='prediction_aux_cas'&&await runRecovered(db,current.runId).catch(()=>false))return supersedeOrRead();
  throw failure;
 }
 const after=await readOutboxRow(db,current.eventKey);
 if(after?.state!=='delivered')throw fault('event_visibility_unavailable','delivered_not_read_back');
 await proveEvent(env,plan);
 return {outcome:'published',row:after,id:plan.id,gen:plan.gen};
}
// ---- the frozen-row details (admitted payloads whose mapped parent statement does not fit one statement) -----------------------------------------------------------------------------------------------------------
// The mapped details are exactly the stored event minus its transport fields, so SQLite can produce them from the frozen `event_json` itself (`json_remove` keeps the key order and the text of every value). The raw
// body is bound by value, not by its digest column: the digest column is protected by the identity trigger but the body is not, and SQLite has no SHA. The JS side has already verified the raw digest; the batch then
// asserts the stored body EQUALS that text (length in characters and bytes, then every bounded slice), together with identity, digest and an uncompacted payload, so a same-digest changed body aborts the whole batch. The row's state
// is guarded by the settlement compare-and-swap of the same batch (it may already read `delivered` at this point of the batch).
const RAW_CHUNK=20000;
const rawTextOf=row=>JSON.stringify(row.event);
function detailsFromFrozenRow(row){
 const raw=rawTextOf(row);
 return {sql:"SELECT json_remove(event_json,'$.id','$.type','$.at','$.pub') FROM prediction_event_outbox WHERE event_key=? AND payload_digest=? AND payload_compacted=0 AND length(event_json)=?",binds:[row.eventKey,row.payloadDigest,Array.from(raw).length]};
}
function frozenRowGuards(env,row){
 const raw=rawTextOf(row),points=Array.from(raw);
 const guard=(condition,binds)=>env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT coalesce(("+condition+"),0), 'moved'").bind(...binds);
 const out=[guard("EXISTS (SELECT 1 FROM prediction_event_outbox WHERE event_key=? AND payload_digest=? AND payload_compacted=0 AND length(event_json)=? AND length(CAST(event_json AS BLOB))=?)",[row.eventKey,row.payloadDigest,points.length,bytesOf(raw)])];
 for(let at=0;at<points.length;at+=RAW_CHUNK)out.push(guard("EXISTS (SELECT 1 FROM prediction_event_outbox WHERE event_key=? AND payload_digest=? AND substr(event_json,?,?)=?)",[row.eventKey,row.payloadDigest,at+1,Math.min(RAW_CHUNK,points.length-at),points.slice(at,at+RAW_CHUNK).join('')]));
 return out;
}
async function runRecovered(db,runId){
 const found=await db.prepare("SELECT count(*) AS n FROM prediction_run WHERE run_id=? AND json_extract(document_json,'$.recoveredByRunId') IS NOT NULL").bind(String(runId)).first();
 return Number(found?.n||0)>0;
}
