// AIR-787 / ADR 0240 decision 5 and follow-up 3: the D1 VISIBILITY adapter of the `taste_profile` Event (the per-type matrix row, class (b)). INERT: no route, Workflow or Worker path imports this
// module, `publishProfile` and `ensureTasteProfileEvent` (src/enrichment.js) are byte-for-byte unchanged and keep writing the R2 journal, and a deploy applies no migration. It adds no table, column,
// carrier, acknowledgement, queue, cadence, flag or Task, and it is not a universal outbox. Wiring it is the later, separately authorized Events switch (AIR-720).
//
// THE STORE, VERIFIED FROM MAIN. The committed profile version is NOT an Events carrier. `publishProfile` writes an immutable version record under `enrichment/profile/versions/<n>.json` (R2, create-only,
// carrying the server-written `tasteProfileEventExpected: true`), then moves `current` by compare-and-swap: the R2 object `enrichment/profile/current.json`, or, when the prediction domain is `d1`, the
// `prediction_profile` row (whose body is still the R2 version record, `r2_key`/`content_sha256`). So the version BODY is an R2 object in both modes, and the current POINTER is R2 or a D1 row. The legacy
// Event is a create-only journal put under the stable id `taste-profile-<toVersion>`; there is no stored acknowledgement and no `delivered` flag anywhere: "owed" is a point lookup of that id.
//
// WHAT FOLLOWS FROM THAT (nothing is claimed that was not proven):
//   no same-batch flip. There is no acknowledgement column or marker to flip, so there is nothing for a D1 batch to join: the Event row IS the only record of delivery. Coupling the Event insert to the
//   `prediction_profile` row would assert a pointer that this publisher never acknowledges through, and in the R2 mode the pointer is not in D1 at all. So the claim is the idempotent publish and nothing
//   stronger: the Event insert is ONE D1 batch of the shared publisher (`publishEvent`, the same statements as every other type), and the pointer move is a different store, with no cross-store atomicity.
//   external retry. A failed or lost Event write leaves `current` where it is. The identical publication request answers 409 `version_not_increasing` (legacy, unchanged), finds the committed version
//   current with `tasteProfileEventExpected`, and calls this primitive again; the stable id makes the repeat an exact replay, never a second Event.
//   single current version. Only the CURRENT version is owed. The adapter re-reads the live pointer; a version that is no longer current is `superseded` and nothing is written for it (legacy parity:
//   `ensureTasteProfileEvent` runs for the current record only). A version without the marker (a historical current, or any caller-supplied field) is `not_owed` and never gets an Event.
//   no external call, no fabrication. Nothing here reads R2 or any upstream: the caller supplies the committed record it already holds and a reader of the live pointer.
//
// MAPPING. The Event is the legacy object `{id, type, at, fromVersion, toVersion, changedFields, scope}` mapped by the generic per-type rule of the history import (`mapLegacyObject`: `id`, `type` and `at`
// leave the body, the rest is `details`, no refs, no sources, no phase), so a live and an imported `taste_profile` Event have one shape. The profile body, its hash, the approval and the declaration are not
// copied. `occurredAt` is the committed record's own `updatedAt`, so a replay always names the same occurrence.
//
// FREEZE IN THE SWITCH WINDOW. The publisher refuses unless the Events authority marker proves `d1` (`event_authority_legacy` / `event_authority_unavailable`) and asserts that marker at commit. While the
// switch is quiesced the publication is therefore a typed, retryable refusal that writes nothing; the committed version stays current and the identical request repairs it after the window.
import {publishEvent,readEvent,validateEvent,eventOccurredAt,digestOf,eventBody,INLINE_MAX_DETAILS_BYTES} from './event-record-store.js';

export const TASTE_PROFILE_EVENT_TYPE='taste_profile';
export const SCOPES=Object.freeze(['selective','global','identity']);
const encoder=new TextEncoder();
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fault=(code,detail)=>Object.assign(new Error(code),{code,...(detail?{detail}:{})});

// Failures that no repeat can repair: the committed record or the stored Event is wrong. Everything else (marker legacy/unavailable, transport, contention, schema not yet applied) is retryable.
export const FINAL_REASONS=Object.freeze(new Set([
 'event_identity_conflict','event_inline_bound_exceeded','event_invalid_id','event_invalid_type','event_invalid_occurred_at','event_invalid_details',
 'taste_event_version_invalid','taste_event_not_expected',
]));
const codeOf=error=>String(error?.code||error?.message||'event_visibility_unavailable');
const refused=(reason,extra={})=>({recorded:false,outcome:'refused',reason,retryable:!FINAL_REASONS.has(reason),...extra});

// Pure. The Event id of a committed version.
export const tasteProfileEventId=version=>Number.isInteger(version)&&version>=1?'taste-profile-'+version:null;

// Pure. The legacy-shaped Event of a committed current record, or null when the record cannot name one. Same derivation as `tasteProfileEventFromCurrent` in src/enrichment.js, byte for byte.
export function legacyEventOf(current){
 const at=current?.updatedAt,version=current?.version;
 if(typeof at!=='string'||!Number.isFinite(Date.parse(at))||!Number.isInteger(version)||version<1)return null;
 const impact=current.changeImpact,scope=SCOPES.includes(impact?.scope)?impact.scope:null;
 const changedFields=impact&&Array.isArray(impact.changedFields)?impact.changedFields.filter(field=>typeof field==='string'):[];
 const lineage=Array.isArray(current.lineage)?current.lineage:[],index=lineage.findIndex(link=>link?.version===version);
 const fromVersion=index>0&&Number.isInteger(lineage[index-1]?.version)?lineage[index-1].version:null;
 return {id:tasteProfileEventId(version),type:TASTE_PROFILE_EVENT_TYPE,at,fromVersion,toVersion:version,changedFields,scope};
}

// Pure. The shared publisher's input for a committed current record: -> {ok:true,input,event} | {ok:false,code}. Only a version this publisher wrote (`tasteProfileEventExpected === true`) is owed.
export function tasteProfileEventInput(current){
 if(!isObject(current))return {ok:false,code:'taste_event_version_invalid'};
 if(current.tasteProfileEventExpected!==true)return {ok:false,code:'taste_event_not_expected'};
 const event=legacyEventOf(current);
 if(!event)return {ok:false,code:'taste_event_version_invalid'};
 const occurredAt=eventOccurredAt(event.at);
 if(!occurredAt)return {ok:false,code:'event_invalid_occurred_at'};
 const {id,type,at,...details}=event;
 const input={id,type,occurredAt,phase:null,details:JSON.parse(JSON.stringify(details)),refs:[],sources:[]};
 try{validateEvent(input);}catch(error){return {ok:false,code:codeOf(error)};}
 return {ok:true,input,event};
}

// The sizing gate: a real measurement against the shared publisher's inline bound (nothing is truncated or staged). `fits` is the only claim.
export function measureTasteProfileEvent(current){
 const mapped=tasteProfileEventInput(current);
 if(!mapped.ok)return {fits:false,code:mapped.code};
 const detailsBytes=encoder.encode(JSON.stringify(mapped.input.details)).length;
 return {fits:detailsBytes<=INLINE_MAX_DETAILS_BYTES,detailsBytes,inlineBoundBytes:INLINE_MAX_DETAILS_BYTES,fields:mapped.event.changedFields.length};
}

// The point lookup of "owed": the stored Event of this version, compared with the one this record maps to. -> 'absent' | 'present'; a stored Event of another generation is an identity conflict.
async function lookup(env,input,read){
 const stored=await read(env,input.id);
 if(!stored)return 'absent';
 const gen=await digestOf(eventBody(input));
 if(stored.row?.gen!==gen&&stored.row?.rev_digest!==gen)throw fault('event_identity_conflict');
 return 'present';
}

// Publishes the Event of ONE committed version, if it is owed. NEVER THROWS (the legacy contract: a failed Event write does not fail or move the publication; the caller reports `recorded: false`).
//   current   the committed record the caller already holds (the version body with `lineage`)
//   readLive  async (env) -> the live current record (or null): the pointer is re-read here, never trusted from the caller
//   ports     {publish, read} test seams, defaulting to the shared publisher and reader
// -> {recorded:true,outcome:'published'|'replayed'|'already_visible',id,seq?,pointerMoved?}
//    {recorded:false,outcome:'not_owed',reason}     the version carries no marker (historical or caller-supplied): legacy writes none either
//    {recorded:false,outcome:'superseded',reason}   a later version is current: nothing is written for this one
//    {recorded:false,outcome:'refused',reason,retryable}  nothing is acknowledged; `current` is untouched and the identical request repairs it
export async function publishTasteProfileEvent(env,current,{readLive,ports={}}={}){
 const publish=ports.publish||publishEvent,read=ports.read||readEvent;
 const mapped=tasteProfileEventInput(current);
 if(!mapped.ok)return mapped.code==='taste_event_not_expected'?{recorded:false,outcome:'not_owed',reason:mapped.code,retryable:false}:refused(mapped.code);
 const {input}=mapped;
 if(typeof readLive!=='function')return refused('taste_event_live_reader_missing');
 const sameVersion=live=>isObject(live)&&live.version===current.version&&live.profileHash===current.profileHash;
 // Single current version: the live pointer decides. Owed only while this very version (same hash) is still current.
 let live;
 try{live=await readLive(env);}catch(error){return refused(codeOf(error)==='taste_event_live_reader_missing'?'taste_event_live_reader_missing':'taste_event_pointer_unreadable');}
 if(!sameVersion(live))return {recorded:false,outcome:'superseded',reason:live?'taste_event_not_current':'taste_event_pointer_absent',retryable:false,currentVersion:live?.version??null};
 let state;
 try{state=await lookup(env,input,read);}catch(error){return refused(codeOf(error));}
 let result;
 try{result=await publish(env,input);}
 catch(error){return refused(codeOf(error));}
 // Success is claimed only for a VISIBLE parent the publisher read back, for this id.
 if(!result||result.visible!==true||result.id!==input.id)return refused('event_record_not_read_back');
 // Observational only: an Event is an immutable fact of a version that WAS committed; if a later version became current while this one published, say so, never undo or rewrite.
 let pointerMoved=false;
 try{pointerMoved=!sameVersion(await readLive(env));}catch{pointerMoved=false;}
 const outcome=state==='present'&&result.outcome!=='published'?'already_visible':(result.outcome==='published'?'published':'replayed');
 return {recorded:true,outcome,id:input.id,seq:result.seq??null,rev:result.rev??null,...(pointerMoved?{pointerMoved:true}:{})};
}
