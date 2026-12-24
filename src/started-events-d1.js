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
// THE VERIFIED FILM RELATIONSHIP TRAVELS WITH THE WITNESS. The canonical `film.id` the route verified at admission (`catalogStartedFilm`) is stored inside the SAME durable witness, in the reserved
// top-level key `canonicalFilmId` of `last_event_json` (no column, no carrier, no resolver). It is split off before any use: the legacy writer and the digest never see it, so the legacy payload and
// the admission `gen` are unchanged. Every delivery of a witness (the post-commit one, the same-state repeat and the delivery of an EARLIER transition before the next one) reads the proof from that
// witness alone and never from the caller, so a failure before the Event insert cannot lose it and the new transition's Film is never attached to an earlier witness. An `unstarted` whose film is the
// film of the previous witness (the route keeps the mark's own last film when the identity no longer resolves or was reassigned) inherits that witness's proof; any other event without a proof stays
// an unresolved source reference, which stays valid. The reserved key is the adapter's: a consumer of `last_event_json` other than the adapter must not copy it into a legacy payload.
//
// MAPPING. The legacy-shaped Event is mapped by the SAME per-type map the history import uses (`mapLegacyObject`), so a witness whose legacy object was imported as an archive identity replays
// to the same `gen` (a lost acknowledgement across the switch is a replay, never a conflict) and no second mapping authority exists. `pub` is a legacy publication envelope and is dropped. The
// canonical `film.id` of the witness (above) is attached to the film reference and never enters the digest; nothing is resolved here (no resolver).
import {mapLegacyObject} from './event-history-import.js';
import {publishEvent,legacyKeyOf} from './event-record-store.js';
import {eventRouteNow} from './event-authority.js';
import {commitMark} from './started-d1.js';

export const MARK_EVENT_TYPES=Object.freeze(['started','unstarted']);
// EXPLICIT classification, never a substring. A reason is final (not retryable) only when it names an INPUT or IDENTITY fault that retrying the same frozen Event cannot cure: the publisher's
// own identity conflict, a witness the batch could not prove, an exceeded inline bound, an invalid shape, and this adapter's own input refusals. Every storage, schema, marker and transport
// fault is retryable: an absent or partial schema (`event_record_schema_absent`, `event_record_schema_invalid`), an unavailable or inconsistent store, a contended batch, a moved fence, an
// unreadable Events marker and a lost reply. An unknown reason is retryable, so no new storage fault is ever mistaken for a permanent refusal.
export const FINAL_REASONS=Object.freeze(new Set([
 'event_identity_conflict','event_witness_unmatched','event_inline_bound_exceeded',
 'event_invalid_id','event_invalid_type','event_invalid_occurred_at','event_invalid_phase','event_invalid_ref','event_invalid_source','event_invalid_details','event_invalid_witness',
 'mark_event_not_a_mark_event','mark_event_invalid_event','mark_event_invalid_film_id','mark_event_film_id_mismatch','mark_event_unmappable','mark_event_legacy_writer_missing',
]));
const codeOf=error=>String(error?.code||error?.message||'event_record_unavailable').match(/(?:event|mark_event)_[a-z_]+/)?.[0]||'event_record_unavailable';
const refusal=(stage,reason,extra={})=>({ok:false,stage,reason,retryable:!FINAL_REASONS.has(reason),...extra});
export const PROOF_KEY='canonicalFilmId';
const FILM_ID=/^film:.+/;

// Pure. A stored witness -> {event, filmId} (the legacy-shaped Event without the reserved key, and the proof or null) | {error}.
export function splitWitness(stored){
 if(!stored||typeof stored!=='object'||Array.isArray(stored))return {error:'mark_event_invalid_event'};
 const {[PROOF_KEY]:proof,...event}=stored;
 if(proof===undefined||proof===null)return {event,filmId:null};
 return typeof proof==='string'&&FILM_ID.test(proof)?{event,filmId:proof}:{error:'mark_event_invalid_film_id'};
}
// Pure. The witness of an Event: the Event with the verified film id in the reserved key, or the Event itself without one.
export const witnessOf=(event,filmId)=>filmId==null?event:{...event,[PROOF_KEY]:filmId};
const sameFilm=(a,b)=>!!a&&!!b&&a.id===b.id&&String(a.tmdb??'')===String(b.tmdb??'');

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

// Delivers ONE stored witness (the frozen Event and, when the route verified one, its canonical film id) on the route of this moment. The proof is read from the witness only.
//  -> {ok:true,route:'legacy'}                      the caller's unchanged legacy writer ran and returned (it receives the Event WITHOUT the reserved key)
//  -> {ok:true,route:'d1',outcome,seq,rev}          the shared publisher returned a verified VISIBLE parent (`published` or an exact `replayed`)
//  -> {ok:false,reason,retryable}                   refused; nothing is acknowledged
export async function deliverMarkEvent(env,witness,{legacyWrite=null,ports={}}={}){
 const route=ports.route||eventRouteNow,publish=ports.publish||publishEvent;
 const split=splitWitness(witness);
 if(split.error)return refusal('event',split.error);
 const {event,filmId}=split;
 let routed;
 try{routed=await route(env);}catch(error){return refusal('event',codeOf(error));}
 if(routed.route==='legacy'){
  if(typeof legacyWrite!=='function')return refusal('event','mark_event_legacy_writer_missing');
  try{await legacyWrite(event);}catch(error){return refusal('event',codeOf(error));}
  return {ok:true,route:'legacy'};
 }
 const mapped=markEventInput(event,{filmId});
 if(!mapped.ok)return refusal('event',mapped.code==='not_a_mark_event'?'mark_event_not_a_mark_event':mapped.code==='invalid_film_id'?'mark_event_invalid_film_id':mapped.code==='invalid_event'?'mark_event_invalid_event':'mark_event_unmappable');
 let result;
 try{result=await publish(env,mapped.input);}catch(error){return refusal('event',codeOf(error));}
 // Success is claimed only for a VISIBLE parent the publisher read back; anything else is not an acknowledgement.
 if(!result||result.visible!==true||result.id!==event.id)return refusal('event','event_record_not_read_back');
 return {ok:true,route:'d1',outcome:result.outcome,seq:result.seq,rev:result.rev};
}

// The same-state repeat (and the repair of a lost reply): the stored witness, with its own verified film id, is delivered again under its own id. `mark` is the readMark row.
export async function repeatMark(env,mark,options={}){
 if(!mark?.lastEvent)return {ok:true,route:null,delivered:false};
 const delivered=await deliverMarkEvent(env,mark.lastEvent,options);
 return delivered.ok?{...delivered,delivered:true}:{...delivered,stage:'previous'};
}

// ONE transition attempt of a mark in the D1 store, in the order of the contract above. `previous` is the readMark row (null: no row yet), `mark` the row to write ({id,started,startedAt,lastEvent})
// where `lastEvent` is the new frozen legacy-shaped Event. `filmId` is the canonical film id the route VERIFIED for THIS transition: it is stored in the new witness, never attached to an earlier one.
// Omitted (undefined), an `unstarted` whose film is the film of the previous witness inherits that witness's proof; `null` states that there is none. A lost compare-and-swap is reported, not retried:
// the caller decides again on the state the winner left (a winner of the same state turns the request into `repeatMark`), exactly as the route does today.
//  -> {ok:true,rev,delivered}
//  -> {ok:false,stage:'input',reason,retryable:false}                an invalid or inconsistent film id: NOTHING was committed
//  -> {ok:false,stage:'route',reason,retryable}                     the Events marker cannot be read: NOTHING was committed
//  -> {ok:false,stage:'previous',reason,retryable}                  the earlier witness is not visible: NOTHING was committed
//  -> {ok:false,stage:'commit',reason:'conflict'|'writes_held'|'unavailable',retryable}   nothing was committed (the new Event was never delivered)
//  -> {ok:false,stage:'event',reason,retryable,committed:true,rev} the mark and its witness are durable but the Event is not acknowledged: no success; the repeat repairs it
export async function commitMarkVisible(env,{previous=null,mark,filmId,legacyWrite=null,ports={}}){
 const commit=ports.commitMark||commitMark;
 const earlier=previous?.lastEvent?splitWitness(previous.lastEvent):null;
 if(earlier?.error)return refusal('previous',earlier.error);
 if(filmId!=null&&(typeof filmId!=='string'||!FILM_ID.test(filmId)))return refusal('input','mark_event_invalid_film_id');
 const sameAsEarlier=!!earlier&&sameFilm(earlier.event.film,mark.lastEvent?.film);
 // A film id of this transition for the very film the earlier witness already proved differently is a contradiction, never a silent replacement.
 if(filmId!=null&&sameAsEarlier&&earlier.filmId!=null&&earlier.filmId!==filmId)return refusal('input','mark_event_film_id_mismatch');
 const proof=filmId!==undefined?filmId:(sameAsEarlier?earlier.filmId:null);
 // A mark without an Event (the automatic removal of a finished mark) stores no witness: the earlier one is still delivered first, and nothing can be republished afterwards.
 const witness=mark.lastEvent?witnessOf(mark.lastEvent,proof):null;
 // A preflight only: an Events marker that cannot be read refuses BEFORE anything is committed, so no mark is left waiting for a route nobody can name. It is not the route of any delivery
 // (each delivery reads it fresh again) and it never defaults to the legacy journal.
 try{await (ports.route||eventRouteNow)(env);}catch(error){return refusal('route',codeOf(error));}
 if(previous?.lastEvent){
  const delivered=await deliverMarkEvent(env,previous.lastEvent,{legacyWrite,ports});
  if(!delivered.ok)return {...delivered,stage:'previous'};
 }
 const committed=await commit(env,{expectedRev:previous?previous.rev:0,mark:{...mark,lastEvent:witness}});
 if(!committed.ok)return {ok:false,stage:'commit',reason:committed.reason,retryable:true};
 if(!witness)return {ok:true,rev:committed.rev,delivered:null};
 const delivered=await deliverMarkEvent(env,witness,{legacyWrite,ports});
 if(!delivered.ok)return {...delivered,committed:true,rev:committed.rev};
 return {ok:true,rev:committed.rev,delivered};
}
