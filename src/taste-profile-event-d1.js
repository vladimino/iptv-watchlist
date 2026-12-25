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
// FREEZE IN THE SWITCH WINDOW. Freezing owner publication REQUESTS during C2 is an operational prerequisite of that window (existing controls, named in the L3 plan); the D1 marker does not enforce it after the switch and
// this module grants no permission to publish a profile or to retry manually while quiesced. The legacy `pub:2` branch of `ensureTasteProfileEvent` is dormant per the dated AIR-719 evidence and stays a C2 preflight
// obligation, not an absent-schema claim. The publisher refuses unless the Events authority marker proves `d1` (`event_authority_legacy` / `event_authority_unavailable`) and asserts that marker at commit. While the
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
 'taste_event_version_invalid','taste_event_not_expected','event_record_inconsistent','event_record_incomplete',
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

// AIR-1108: a version that changed no content owes no Event (the census uses this same predicate).
export const tasteProfileUnchanged=current=>current?.changeImpact?.scope==='identity'&&!(Array.isArray(current.changeImpact.changedFields)&&current.changeImpact.changedFields.length);

// Pure. The shared publisher's input for a committed current record: -> {ok:true,input,event} | {ok:false,code}. Only a version this publisher wrote (`tasteProfileEventExpected === true`) is owed.
export function tasteProfileEventInput(current){
 if(!isObject(current))return {ok:false,code:'taste_event_version_invalid'};
 if(current.tasteProfileEventExpected!==true)return {ok:false,code:'taste_event_not_expected'};
 if(tasteProfileUnchanged(current))return {ok:false,code:'taste_event_no_change'};
 const event=legacyEventOf(current);
 if(!event)return {ok:false,code:'taste_event_version_invalid'};
 const occurredAt=eventOccurredAt(event.at);
 if(!occurredAt)return {ok:false,code:'event_invalid_occurred_at'};
 const {id,type,at,...details}=event;
 const input={id,type,occurredAt,phase:null,details:JSON.parse(JSON.stringify(details)),refs:[],sources:[]};
 try{validateEvent(input);}catch(error){return {ok:false,code:codeOf(error)};}
 return {ok:true,input,event};
}

// The sizing gate (nothing is truncated or staged). `fits` is the only claim. The mapping VALIDATES before it measures, so an input beyond the shared publisher's inline bound answers `{fits:false, code}` with the
// refusal code and NOT its measured bytes; `detailsBytes` is reported only for an input that maps.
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
//   current   the committed record the caller already holds. It is an IDENTITY HINT ONLY (`version` and `profileHash`): the admission marker, `updatedAt`, `changeImpact` and `lineage` that make the Event are read
//             from the AUTHORITATIVE committed record `readLive` returns, never from this snapshot. A snapshot whose Event-bearing fields differ from the live record is not an error: the live record wins and the
//             answer says `snapshotDiffered: true`. `profileHash` hashes the profile only, so version and hash alone prove neither the marker nor the impact, time or lineage.
//   readLive  async (env) -> the live current record exactly as the pointer serves it (R2 `current.json` or the D1 `prediction_profile` row joined to its R2 body), or null for a legitimate absence
//   ports     {publish, read} test seams, defaulting to the shared publisher and reader
// -> {recorded:true,outcome:'published'|'replayed'|'already_visible',id,seq?,pointerMoved?,snapshotDiffered?}   success is claimed only when the stored Event reads back with EXACTLY the generation of the live-derived body
//    {recorded:false,outcome:'not_owed',reason}     the LIVE version carries no marker (a historical current, or a caller-supplied field): legacy writes none either
//    {recorded:false,outcome:'superseded',reason}   no pointer, or another version is current: nothing is written for this one
//    {recorded:false,outcome:'refused',reason,retryable}  nothing is acknowledged; `current` is untouched and the identical request repairs it. An unreadable or inconsistent pointer is a refusal, never an absence.
export async function publishTasteProfileEvent(env,current,{readLive,ports={}}={}){
 const publish=ports.publish||publishEvent,read=ports.read||readEvent;
 if(typeof readLive!=='function')return refused('taste_event_live_reader_missing');
 if(!isObject(current)||!Number.isInteger(current.version)||current.version<1||typeof current.profileHash!=='string')return refused('taste_event_version_invalid');
 let live;
 try{live=await readLive(env);}catch{return refused('taste_event_pointer_unreadable');}
 // Legitimate absence is not a malformed pointer: the first is `superseded`, the second a refusal that a repeat can repair.
 if(live===null||live===undefined)return {recorded:false,outcome:'superseded',reason:'taste_event_pointer_absent',retryable:false,currentVersion:null};
 if(!isObject(live)||!Number.isInteger(live.version)||live.version<1||typeof live.profileHash!=='string')return refused('taste_event_pointer_inconsistent');
 if(live.version!==current.version||live.profileHash!==current.profileHash)return {recorded:false,outcome:'superseded',reason:'taste_event_not_current',retryable:false,currentVersion:live.version};
 // The Event is made from the LIVE record only.
 const mapped=tasteProfileEventInput(live);
 if(!mapped.ok)return ['taste_event_not_expected','taste_event_no_change'].includes(mapped.code)?{recorded:false,outcome:'not_owed',reason:mapped.code,retryable:false}:refused(mapped.code);
 const {input}=mapped;
 const suppliedMap=tasteProfileEventInput(current);
 const snapshotDiffered=!suppliedMap.ok||JSON.stringify(suppliedMap.input)!==JSON.stringify(input);
 const gen=await digestOf(eventBody(input));
 let state;
 try{state=await lookup(env,input,read);}catch(error){return refused(codeOf(error));}
 let result;
 try{result=await publish(env,input);}
 catch(error){return refused(codeOf(error));}
 // Success is claimed only for a VISIBLE parent the publisher read back for this id, and only when the stored Event is exactly the body of the live record.
 if(!result||result.visible!==true||result.id!==input.id)return refused('event_record_not_read_back');
 try{
  const stored=await read(env,input.id);
  if(!stored)return refused('event_visibility_unproven');
  if(stored.row?.gen!==gen&&stored.row?.rev_digest!==gen)return refused('event_identity_conflict');
 }catch(error){return refused(codeOf(error));}
 // Observational only: an Event is an immutable fact of a version that WAS committed; if a later version became current while this one published, say so, never undo or rewrite. No cross-store atomicity is claimed.
 let pointerMoved=false;
 try{const after=await readLive(env);pointerMoved=!(isObject(after)&&after.version===live.version&&after.profileHash===live.profileHash);}catch{pointerMoved=false;}
 const outcome=result.outcome==='published'?'published':(state==='present'?'already_visible':'replayed');
 return {recorded:true,outcome,id:input.id,seq:result.seq??null,rev:result.rev??null,...(pointerMoved?{pointerMoved:true}:{}),...(snapshotDiffered?{snapshotDiffered:true}:{})};
}
