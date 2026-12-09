// AIR-784 / ADR 0240 decision 5 and follow-up 3: the D1 VISIBILITY adapter of the `started` and `unstarted` Events (class (b), a durable witness in the same database). INERT: no route,
// Workflow or producer calls this module, `POST /api/started` in src/worker.js is untouched, the Worker bundle does not include it, and a deploy applies no migration. Passing it to the
// route is the later, separately gated wiring; nothing here activates an authority, a flag, an import or a Task.
//
// THE WITNESS. A mark row (`started_mark`, src/started-d1.js) already holds the frozen Event of its last transition in `last_event_json` (id, type, `at`, film), written in the SAME batch as
// the mark. That frozen body is the durable witness; there is no second carrier, no outbox and no acknowledgement column. "Delivered" is the Event row itself: a publication is an idempotent
// publish by the Event id (`publishEvent`), acknowledged only by the publisher's readback of a COMPLETE visible parent. Replaying a witness whose Event is already visible is an exact replay (no
// new row, no new `seq`, no new announcement), so the repair of a lost reply and the delivery of an earlier transition are the same call.
//
// WHY NOT ONE BATCH WITH THE MARK COMMIT (the question of the card). Both rows are in the one D1 database, so the statements of `planEventInsert` could join `commitMark`'s batch, and the
// existing mark batch would still be atomic. It is NOT done, because it would change the failure boundary the route has today: the mark commits first and the journal write follows, and a
// request that dies in between is repaired by the same-state repeat that re-delivers the stored event. In one batch, a publisher refusal (an identity conflict, an incomplete generation, a
// fence that moved) would roll the owner's mark back, and the mark would depend on the Events schema. ADR 0240 decision 2 allows a same-transaction composition only where the type's contract
// already couples the failure; here it does not. The order is therefore the existing one, with the verified acknowledgement made explicit:
//   1. the PREVIOUS transition's witness is delivered and read back as visible BEFORE the next mark transition commits (ADR 0230 decision 5, kept), else nothing is committed;
//   2. the mark commits with its new frozen witness (`StartedD1.commitMark`: guard, compare-and-swap on `rev`, fence, unchanged);
//   3. the new Event is published and read back; a failure here is NOT a success (the mark stands, the witness is durable, the repeat repairs it).
//
// ROUTING (src/event-authority.js, the ONE Events marker). The route is read FRESH at every delivery. `legacy` (marker r2, or the marker migration absent) hands the Event to the caller's
// UNCHANGED legacy writer (`legacyWrite`), in the order of today, and never touches the D1 Event tables. `d1` publishes through the shared publisher and never calls the legacy writer: no R2
// put, no `events/pub/`, no fallback. An unreadable marker or any D1 failure is an explicit refusal and never a legacy answer or a legacy write. A request that read `legacy` and meets the
// switch is not rerouted inside the call: its legacy write is not made after the switch (the C2 drain, not this module, excludes a late one) and the repeat takes `d1`.
//
// CHRONOLOGY ONLY UNDER D1 AUTHORITY. A D1 Event row exists only through `publishEvent`, which refuses unless the marker proves `d1`; under `legacy` this module writes no Event row.
//
// MAPPING. The legacy-shaped Event is mapped by the SAME per-type map the history import uses (`mapLegacyObject`), so a witness whose legacy object was imported as an archive identity replays
// to the same `gen` (a lost acknowledgement across the switch is a replay, never a conflict) and no second mapping authority exists. `pub` is a legacy publication envelope and is dropped. A
// canonical `film.id` is attached to the film reference only when the caller passes the one its canonical read verified; it never enters the digest, and nothing is resolved here (no resolver).
import {mapLegacyObject} from './event-history-import.js';
import {publishEvent,legacyKeyOf} from './event-record-store.js';
import {eventRouteNow} from './event-authority.js';
import * as StartedD1 from './started-d1.js';

export const MARK_EVENT_TYPES=Object.freeze(['started','unstarted']);
// A publisher fault that retrying the SAME frozen Event cannot cure. Everything else (the marker unreadable, a lost compare-and-swap that exhausted its attempts, an unavailable D1, a
// schema that is absent or partial) is a refusal the owner can retry.
const FINAL=/conflict|invalid|inline_bound|immutable|sealed|phase|film_id|rating|witness_unmatched/;
const codeOf=error=>String(error?.code||error?.message||'event_record_unavailable').match(/event_[a-z_]+/)?.[0]||'event_record_unavailable';
const refusal=(stage,reason,extra={})=>({ok:false,stage,reason,retryable:!FINAL.test(reason),...extra});

// -> {ok:true,input} | {ok:false,code}. Pure.
export function markEventInput(event,{filmId=null}={}){
 if(!event||typeof event!=='object'||!MARK_EVENT_TYPES.includes(event.type)||typeof event.id!=='string'||typeof event.at!=='string')return {ok:false,code:'not_a_mark_event'};
 const key=legacyKeyOf(event.id,event.at);
 if(!key)return {ok:false,code:'invalid_event'};
 const {pub,...body}=event;
 const mapped=mapLegacyObject(key,new TextEncoder().encode(JSON.stringify(body)));
 if(!mapped.ok)return {ok:false,code:mapped.code};
 const input=mapped.event;
 if(filmId!=null){
  if(typeof filmId!=='string'||!/^film:.+/.test(filmId)||input.refs.length!==1)return {ok:false,code:'invalid_film_id'};
  input.refs=[{...input.refs[0],filmId}];
 }
 return {ok:true,input};
}

// Delivers ONE frozen mark Event on the route of this moment.
//  -> {ok:true,route:'legacy'}                      the caller's unchanged legacy writer ran and returned
//  -> {ok:true,route:'d1',outcome,seq,rev}          the shared publisher returned a verified VISIBLE parent (`published` or an exact `replayed`)
//  -> {ok:false,reason,retryable}                   refused; nothing is acknowledged
export async function deliverMarkEvent(env,event,{filmId=null,legacyWrite=null,ports={}}={}){
 const route=ports.route||eventRouteNow,publish=ports.publish||publishEvent;
 let routed;
 try{routed=await route(env);}catch(error){return refusal('event',codeOf(error));}
 if(routed.route==='legacy'){
  if(typeof legacyWrite!=='function')return refusal('event','event_legacy_writer_missing',{retryable:false});
  try{await legacyWrite(event);}catch(error){return refusal('event',codeOf(error));}
  return {ok:true,route:'legacy'};
 }
 const mapped=markEventInput(event,{filmId});
 if(!mapped.ok)return refusal('event','event_invalid_'+mapped.code,{retryable:false});
 let result;
 try{result=await publish(env,mapped.input);}catch(error){return refusal('event',codeOf(error));}
 // Success is claimed only for a VISIBLE parent the publisher read back; anything else is not an acknowledgement.
 if(!result||result.visible!==true||result.id!==event.id)return refusal('event','event_record_not_read_back');
 return {ok:true,route:'d1',outcome:result.outcome,seq:result.seq,rev:result.rev};
}

// The same-state repeat (and the repair of a lost reply): the stored witness is delivered again under its own id. `mark` is the readMark row.
export async function repeatMark(env,mark,options={}){
 if(!mark?.lastEvent)return {ok:true,route:null,delivered:false};
 const delivered=await deliverMarkEvent(env,mark.lastEvent,options);
 return delivered.ok?{...delivered,delivered:true}:{...delivered,stage:'previous'};
}

// ONE transition attempt of a mark in the D1 store, in the order of the contract above. `previous` is the readMark row (null: no row yet), `event` the new frozen Event, `mark` the row to
// write ({id,started,startedAt,lastEvent:event}). A lost compare-and-swap is reported, not retried: the caller decides again on the state the winner left (and a winner of the same state
// turns the request into `repeatMark`), exactly as the route does today.
//  -> {ok:true,rev,delivered}
//  -> {ok:false,stage:'route',reason,retryable}                     the Events marker cannot be read: NOTHING was committed
//  -> {ok:false,stage:'previous',reason,retryable}                  the earlier witness is not visible: NOTHING was committed
//  -> {ok:false,stage:'commit',reason:'conflict'|'writes_held'|'unavailable',retryable}   nothing was committed (the new Event was never delivered)
//  -> {ok:false,stage:'event',reason,retryable,committed:true,rev} the mark and its witness are durable but the Event is not acknowledged: no success; the repeat repairs it
export async function commitMarkVisible(env,{previous=null,mark,filmId=null,legacyWrite=null,ports={}}){
 const commit=ports.commitMark||StartedD1.commitMark;
 // A preflight only: an Events marker that cannot be read refuses BEFORE anything is committed, so no mark is left waiting for a route nobody can name. It is not the route of any delivery
 // (each delivery reads it fresh again) and it never defaults to the legacy journal.
 try{await (ports.route||eventRouteNow)(env);}catch(error){return refusal('route',codeOf(error));}
 if(previous?.lastEvent){
  const earlier=await deliverMarkEvent(env,previous.lastEvent,{legacyWrite,ports});
  if(!earlier.ok)return {...earlier,stage:'previous'};
 }
 const committed=await commit(env,{expectedRev:previous?previous.rev:0,mark});
 if(!committed.ok)return {ok:false,stage:'commit',reason:committed.reason,retryable:true};
 const delivered=await deliverMarkEvent(env,mark.lastEvent,{filmId,legacyWrite,ports});
 if(!delivered.ok)return {...delivered,committed:true,rev:committed.rev};
 return {ok:true,rev:committed.rev,delivered};
}
