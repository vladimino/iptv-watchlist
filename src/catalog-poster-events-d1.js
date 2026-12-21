// AIR-788 / ADR 0240 decision 5 (the `catalog_posters` row of the per-type matrix: class (b), external witness) and follow-up 3. INERT: no Worker path, cron or route imports this module, the daily firing
// (`run` in src/catalog-poster-weekly.js) and its `deliver` still put every owed Event into the R2 journal and mark it with the checkpoint compare-and-swap, the Worker bundle does not include it, and a deploy
// applies no migration. Passing the owed outbox to it is the later, separately gated wiring of the Events switch (ADR 0240 decision 8, AIR-720); nothing here activates an authority, a flag, a Task or a schedule.
//
// THE WITNESS STAYS WHERE IT IS. The durable witness of a poster Event is the entry of the bounded outbox (<= 8) of the R2 object `epg/catalog-poster-weekly.json`, frozen with its `at` and payload in the same
// version-aware compare-and-swap that commits the run result (src/catalog-poster-weekly.js). That object keeps its ETag CAS, its oldest-first order, its stop-on-failure rule, its carry-over of an undelivered
// entry across the Sunday rotation and its `deliveredAt` acknowledgement. What changes is only WHERE one owed entry is made visible: by the shared D1 publisher, never by `events/items/` or `events/pub/`.
//
// ORDER, AND WHY THERE IS NO CROSS-STORE ATOMICITY. The Event insert is a D1 batch; the acknowledgement is an R2 object write. No transaction spans both and none is claimed. The order is fixed so that every
// interruption is repaired by a replay and never by a guess:
//   1. each owed entry, oldest first, is published idempotently by its deterministic id (`catalog_posters-<week>-<kind>`) and read back as a COMPLETE visible parent by the publisher (`visible: true`);
//   2. only then the visible prefix is acknowledged by ONE checkpoint compare-and-swap (`deliveredAt`) over the checkpoint this call read;
//   3. a failure at any point leaves the entry owed. A lost reply of the publish, a failed CAS write, or a CAS that another writer won is an unacknowledged entry whose Event may already be visible: the next
//      call re-reads the checkpoint and replays the same frozen entry, which the publisher answers as an exact replay (no second Event, no second `seq`, no second announcement) and then acknowledges.
//      (A CAS whose REPLY was lost may nevertheless have committed: `write_error` then means 'unknown', not 'not written'. The next read already shows `deliveredAt`, nothing is owed and nothing is replayed.)
// The checkpoint is never written unless every acknowledged id was verified visible in THIS call: a `deliveredAt` mark is not evidence of an Event and an Event is not evidence of a mark. A CAS conflict never
// overwrites the checkpoint the other writer left (the compare-and-swap is the guard; there is no unconditional write and no in-call retry loop).
//
// ROUTING (src/event-authority.js, the ONE Events marker), read FRESH at every call. `legacy` (marker r2, or the marker migration absent) hands back `{route:'legacy'}` having done nothing: the caller runs its
// UNCHANGED legacy `deliver`. `d1` publishes through the shared publisher and never touches `events/items/`, `events/pub/` or the publication index. An unreadable marker is an explicit refusal, never a legacy
// answer. A call that read `legacy` and meets the switch is not rerouted inside the call; the repeat takes `d1`.
//
// MAPPING. The legacy-shaped Event `{id, at, ...payload}` of the entry is mapped by the SAME per-type map the history import uses (`mapLegacyObject`; for this type: no references, no sources, no phase, `details` =
// the payload), so an entry whose legacy object was imported as an ARCHIVE identity replays to the same `gen` (a lost legacy acknowledgement across the switch is a replay, never a conflict). `pub` is the legacy
// publication transport marker, not Event content, and is dropped. A payload that carries its own `id`, `at` or a reserved top-level name is refused, never renamed.
//
// WHAT IT DOES NOT DO. It adds no table, column, index, queue, cadence, retry counter or outbox and keeps the legacy bounds: at most OUTBOX_MAX entries a call, no TMDB, no scan. It never truncates: an Event whose
// `details` exceed the shared publisher's inline bound is refused (`event_inline_bound_exceeded`) and the entry stays owed (the existing Monitor projection reports it as `outbox_undelivered`). A payload of this
// type is a bounded summary (about twenty scalar fields, under 1 KB); the sealed staging of ADR 0240 decision 7 (AIR-776) is not reachable from it.
import {mapLegacyObject} from './event-history-import.js';
import {publishEvent,legacyKeyOf} from './event-record-store.js';
import {eventRouteNow} from './event-authority.js';
import {readCheckpoint,writeCheckpoint,OUTBOX_MAX} from './catalog-poster-weekly.js';

export const EVENT_TYPE='catalog_posters';
export const ENTRY_ID=/^catalog_posters-\d{4}-\d{2}-\d{2}-(?:deferred|final)$/;
const MS_ISO=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);
const iso=ms=>new Date(ms).toISOString();

// EXPLICIT classification, never a substring. A reason is final (not retryable) only when it names an INPUT or IDENTITY fault that replaying the same frozen entry cannot cure. Every storage, schema, marker and
// transport fault is retryable, and an unknown reason is retryable, so no new storage fault is ever mistaken for a permanent refusal. A final reason is still only a refusal: nothing is acknowledged, nothing is
// skipped, and the existing Monitor projection reports the owed entry; there is no new retry counter.
export const FINAL_REASONS=Object.freeze(new Set([
 'event_identity_conflict','event_witness_unmatched','event_inline_bound_exceeded',
 'event_invalid_id','event_invalid_type','event_invalid_occurred_at','event_invalid_phase','event_invalid_ref','event_invalid_source','event_invalid_details','event_invalid_witness',
 'poster_event_invalid_entry','poster_event_invalid_payload','poster_event_unmappable','poster_checkpoint_duplicate_identity',
]));
const codeOf=error=>String(error?.code||error?.message||'event_record_unavailable').match(/(?:event|poster_event)_[a-z_]+/)?.[0]||'event_record_unavailable';
const refusal=(reason,extra={})=>({ok:false,reason,retryable:!FINAL_REASONS.has(reason),...extra});

// Pure. One frozen outbox entry -> {ok:true,input} | {ok:false,reason}.
export function posterEventInput(entry){
 if(!isObject(entry)||typeof entry.id!=='string'||!ENTRY_ID.test(entry.id)||typeof entry.at!=='string'||!MS_ISO.test(entry.at)||!Number.isFinite(Date.parse(entry.at)))return {ok:false,reason:'poster_event_invalid_entry'};
 const payload=entry.payload;
 if(!isObject(payload)||payload.type!==EVENT_TYPE)return {ok:false,reason:'poster_event_invalid_payload'};
 // The legacy body is `{id, at, ...payload}`: a payload that names its own identity would override the entry's. It is refused, not merged.
 if(own(payload,'id')||own(payload,'at'))return {ok:false,reason:'poster_event_invalid_payload'};
 const {pub,...rest}=payload;
 const key=legacyKeyOf(entry.id,entry.at);
 if(!key)return {ok:false,reason:'poster_event_invalid_entry'};
 const mapped=mapLegacyObject(key,new TextEncoder().encode(JSON.stringify({id:entry.id,at:entry.at,...rest})));
 if(!mapped.ok)return {ok:false,reason:mapped.code==='inline_bound_exceeded'?'event_inline_bound_exceeded':'poster_event_unmappable'};
 return {ok:true,input:mapped.event};
}

// Publishes ONE entry through the shared publisher. -> {ok:true,outcome,seq,rev} only for a VISIBLE parent the publisher read back (`published` or an exact `replayed`); otherwise a refusal that acknowledges nothing.
export async function publishPosterEntry(env,entry,{publish=publishEvent}={}){
 const mapped=posterEventInput(entry);
 if(!mapped.ok)return refusal(mapped.reason,{id:entry?.id??null});
 let result;
 try{result=await publish(env,mapped.input);}catch(error){return refusal(codeOf(error),{id:entry.id});}
 if(!result||result.visible!==true||result.id!==entry.id)return refusal('event_record_not_read_back',{id:entry.id});
 return {ok:true,id:entry.id,outcome:result.outcome,seq:result.seq,rev:result.rev};
}

// Delivers what the checkpoint owes on the route of this moment. `read` is the result of the module's own `readCheckpoint` ({status,etag,checkpoint}); when omitted it is read here.
//  -> {route:'legacy'}                       nothing was read for delivery or written: the caller runs its unchanged `deliver`
//  -> {route:'d1',ok:false,reason,retryable} refused before any publication (unreadable marker, invalid or unreadable checkpoint); nothing was acknowledged
//  -> {route:'d1',ok:true,checkpoint,etag,published,acknowledged,failed,failure,markLost,markFailure}
//       `published` entries are visible in D1, `acknowledged` are marked `deliveredAt` by the one CAS; `failed` is true when an entry was refused (`failure` names it: the loop stopped there, later entries were not
//       attempted) or the CAS did not commit (`markLost`: the entries stay owed, `checkpoint` and `etag` are the ones passed in, and the next call replays).
export async function deliverOwedPosterEvents(env,{read=null,nowMs=Date.now(),ports={}}={}){
 const route=ports.route||eventRouteNow,publish=ports.publish||publishEvent,get=ports.readCheckpoint||readCheckpoint,put=ports.writeCheckpoint||writeCheckpoint;
 let routed;
 try{routed=await route(env);}catch(error){return {route:'d1',...refusal(codeOf(error))};}
 if(routed?.route==='legacy')return {route:'legacy'};
 if(routed?.route!=='d1')return {route:'d1',...refusal('event_authority_unavailable')};
 const state=read||await get(env);
 if(state.status==='absent')return {route:'d1',ok:true,checkpoint:null,etag:null,published:0,acknowledged:0,failed:false,failure:null,markLost:false};
 if(state.status!=='ok')return {route:'d1',...refusal('poster_checkpoint_'+state.status)};
 const {checkpoint,etag}=state;
 // The checkpoint reader accepts a duplicate identity (the producer deduplicates on append, the reader does not establish it). Two witnesses of one id, acknowledged or not, may carry different frozen bodies:
 // the adapter fails closed BEFORE any publication or write, never deduplicates silently and never picks a body. This covers a supplied `read` too. The owner decides; nothing is acknowledged.
 const ids=checkpoint.outbox.map(entry=>entry.id);
 if(new Set(ids).size!==ids.length)return {route:'d1',...refusal('poster_checkpoint_duplicate_identity')};
 // Entries are tracked by POSITION in the outbox, so an acknowledgement can only reach the exact instance that was verified visible in this call.
 const owed=[];
 checkpoint.outbox.forEach((entry,index)=>{if(entry.deliveredAt===null&&owed.length<OUTBOX_MAX)owed.push({entry,index});});
 const done=[];let failure=null;
 for(const {entry,index} of owed){
  const published=await publishPosterEntry(env,entry,{publish});
  if(!published.ok){failure={id:entry.id,reason:published.reason,retryable:published.retryable};break;}
  done.push(index);
 }
 const base={route:'d1',ok:true,checkpoint,etag,published:done.length,acknowledged:0,failed:failure!==null,failure,markLost:false};
 if(!done.length)return base;
 const marked=new Set(done);
 const next={...checkpoint,outbox:checkpoint.outbox.map((entry,index)=>marked.has(index)?{...entry,deliveredAt:iso(nowMs)}:entry)};
 const saved=await put(env,next,etag);
 // The compare-and-swap is the only writer of the checkpoint here. Not committed (another writer won, or the write failed): the entries stay owed with their Events visible, and the repeat replays them.
 if(!saved?.ok)return {...base,failed:true,markLost:true,markFailure:saved?.reason||'write_error'};
 return {...base,checkpoint:next,etag:saved.etag,acknowledged:done.length};
}
