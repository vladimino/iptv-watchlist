// AIR-793 / ADR 0240 decision 8 (H1 and H2), follow-up 5. The manifest-driven history import of `events/items/` into the archive rows of migration 0059, over the manifest
// schema of migration 0070 (migrations/0070_event_history_import.sql; the AIR-793 staged carrier, numbered by AIR-794). INERT AND OFFLINE: nothing in the Worker imports this module, no route, Task, flag or cron reaches it, and it runs only where an operator hands it a
// `source` (a read-only R2 adapter or a test double) and a D1 binding. Importing is invisible to every reader until the Events authority switch (archive rows are hidden while the
// marker is `r2`, src/event-authority.js `archiveVisible`), so a pass and a re-pass change nothing a user can see.
//
// The tool never lists, reads or writes anything by itself in production: this card delivers it with proofs against doubles. A real run is a separate owner-approved L3 plan (AIR-794).
//
// THE PROTOCOL
//  1. LISTING PASSES. A pass pages one complete ascending listing of `events/items/` (the legacy key order) and upserts the manifest per page, in one batch with the pass counters and
//     the continuation cursor, so an interrupted pass resumes at the page after the last committed one. Only a pass that listed every page to the end is `complete`; a failed, out of
//     order or truncated listing is `abandoned` and can neither classify an object as absent nor count as a baseline. A key is new (first listed by this pass), changed (its etag
//     differs from the listed one, anywhere in the key space, behind the cursor included once a later pass lists it) or unchanged; a key a complete pass did not list is the row whose
//     `last_pass` is below that pass (reported, never dropped).
//  2. READ PASS. Each `listed`/`changed` key is read with a conditional GET (`If-Match` the listed etag). The tool records the digest and the size of the bytes ACTUALLY read, bound to
//     the etag of the response. 404 (gone) and 412 (changed) leave the row for the next listing pass; a size or etag the response contradicts is the same. The mapper then classifies
//     the object: `held` (mappable) or an exception row (code and evidence, never a body) with the manifest row `exception`.
//  3. APPLY PASS. A `held` key is re-read conditionally and must reproduce the recorded digest, then ONE batch (the legacy `r2` fence, the shared publisher's classification and
//     completeness assertions, the manifest update as the acknowledgement) writes the archive Event. A key whose id is already known is a lawful revision only if the closed per-type
//     table of ADR 0240 decision 4 allows it (watchlist removal rating fill-once, Discovery report_failed -> provisional -> final); anything else is an exception. Several keys naming
//     one id are never guessed: identical mapped bodies register an alias, different bodies are `conflict_multi_key` exceptions until an owner disposition bound to each exact etag exists.
//  4. PARITY. `verifyParity` reads D1 back and the legacy objects again, and reports every difference (the reconstructed legacy body, the feed order, the key and id sets). The final
//     fenced pass under the writers' quiescence is the later L3 operation; this module only provides the comparison.
//
// WHAT THE MAPPER NEVER DOES: drop a field, invent a ref, guess an owner disposition, coerce a value it cannot reproduce, or accept an object whose reconstructed legacy body differs
// from the stored one. An object the mapper cannot reproduce is an exception with evidence.
import {readEventAuthority,eventRoute,legacyBatchCondition,fenceStatement,FENCE_VIOLATION} from './event-authority.js';
import {legacyShape} from './event-legacy-shape.js';
import {CLASS as COHORT_CLASS,EVENT_TYPE as COHORT_EVENT_TYPE,classifyObject as classifyCohortObject} from './events-per-tick-cohort.js';
import {PHASE_RANK,INLINE_MAX_REFS,INLINE_MAX_SOURCES,INLINE_MAX_DETAILS_BYTES,FIELD_BYTES,REFS_PER_STATEMENT,archiveSortKey,digestOf,eventBody,eventOccurredAt,publishEvent,readEvent,validateEvent,validateEventStaged} from './event-record-store.js';

export const TOOL_VERSION='events-history-import/1';
export const MAPPING_VERSION=1;
export const KEY_PREFIX='events/items/';
export const IMPORT_TABLES=Object.freeze(['event_import_pass','event_import_manifest','event_import_exception','event_import_disposition']);
const KEY_PATTERN=/^events\/items\/(\d{13})-(.+)\.json$/;
const ID_PATTERN=/^[A-Za-z0-9_.:-]{1,160}$/;
const TOKEN=/^[a-z][a-z0-9_]{0,39}$/;
// Names the served shape reserves (src/event-record-reader.js RESERVED_FIELDS): an object carrying one at the top level cannot be served back as it was stored.
const RESERVED_TOP=Object.freeze(['rev','seq','occurredAt','phase','refs','refsMore','origin','__proto__']);
const WATCHLIST_ROLES=Object.freeze(['added','removed']);
const RATINGS_ROLES=Object.freeze(['added','updated','rated','resolved']);
const FILM_KEYS=Object.freeze(['id','title','year','tmdb','rating','ratingObservedAt','explainedBy','previousRating']);
const RATINGS_FILM_KEYS=Object.freeze(['id','title','year','tmdb','rating','from']);
const MARK_FILM_KEYS=Object.freeze(['id','title','year','tmdb']);
const BIND_CHUNK=90;
const WRITE_CODES=/event_[a-z_]+/;

const fault=(code,extra={})=>Object.assign(new Error(code),{code},extra);
const bytesOf=value=>new TextEncoder().encode(String(value)).length;
const nowIso=()=>new Date().toISOString();
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);
const sorted=value=>{
 if(Array.isArray(value))return '['+value.map(sorted).join(',')+']';
 if(isObject(value))return '{'+Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>JSON.stringify(key)+':'+sorted(value[key])).join(',')+'}';
 return JSON.stringify(value??null);
};
export async function bytesDigest(bytes){
 const hash=await crypto.subtle.digest('SHA-256',bytes);
 return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
}

// ---- the legacy key --------------------------------------------------------------------------------------------------------------
// -> {ok:true, id, ms} | {ok:false, code}. `ms` is the epoch time the 13 reverse digits encode.
export function parseLegacyKey(key){
 const match=KEY_PATTERN.exec(String(key??''));
 if(!match)return {ok:false,code:'unmappable_key'};
 const id=match[2];
 if(id.length>160)return {ok:false,code:'id_over_bound'};
 if(!ID_PATTERN.test(id))return {ok:false,code:'unmappable_key'};
 const ms=9999999999999-Number(match[1]);
 if(!Number.isFinite(Date.parse(new Date(ms).toISOString()))||ms<0)return {ok:false,code:'unmappable_key'};
 return {ok:true,id,ms};
}

// ---- the per-type lossless map ---------------------------------------------------------------------------------------------------
// The kind of a source spelling is a classification of how it was WRITTEN, not an identity proof (film_id stays null; resolution to a canonical film is a separate writer).
const sourceKindOf=(type,body,id)=>/^tmdb_\d+$/.test(id)?'tmdb':(type==='ratings'||(type==='watchlist'&&own(body,'outcome')))?'letterboxd':'other';
const textOk=value=>value===null||value===undefined||typeof value==='string';
const yearOk=value=>value===null||value===undefined||typeof value==='string'||(typeof value==='number'&&Number.isFinite(value));
const tmdbOk=value=>value===null||value===undefined||typeof value==='string'||(Number.isSafeInteger(value)&&value>=0);
const ratingOk=value=>value===null||value===undefined||(typeof value==='number'&&Number.isFinite(value));
function unmappable(reason,evidence={}){return {ok:false,code:'unmappable_shape',evidence:{reason,...evidence}};}
function filmRef(entry,{role,ord,sourceKind,keys,rename={}}){
 if(!isObject(entry))return {shape:'entry_not_object'};
 const extra=Object.keys(entry).filter(key=>!keys.includes(key));
 if(extra.length)return {shape:'entry_unknown_fields',fields:extra.sort()};
 if(typeof entry.id!=='string'||!entry.id.length)return {shape:'entry_without_id'};
 if(!textOk(entry.title)||!yearOk(entry.year)||!tmdbOk(entry.tmdb)||!ratingOk(entry.rating)||!ratingOk(entry.previousRating)||!ratingOk(entry.from)||!textOk(entry.ratingObservedAt))return {shape:'entry_value_type'};
 if(entry.explainedBy!==undefined&&entry.explainedBy!==null&&!Array.isArray(entry.explainedBy))return {shape:'entry_value_type'};
 const ref={role,ord,sourceKind,sourceRef:entry.id,title:entry.title??null,year:entry.year??null};
 for(const key of ['tmdb','rating','ratingObservedAt','explainedBy','previousRating'])if(entry[key]!==undefined&&entry[key]!==null)ref[key]=key==='tmdb'?String(entry[key]):entry[key];
 if(rename.from&&entry.from!==undefined&&entry.from!==null)ref.previousRating=entry.from;
 return {ref};
}
// Lists of film entries move into refs ONLY when non-empty (an empty list or a scalar stays in details as written, so nothing is lost); a list whose entries do not fit is the whole
// object's `unmappable_shape`, never a partial move.
function moveLists(holder,roles,{keys,sourceKind,rename}){
 const refs=[],rest={...holder};
 for(const role of roles){
  if(!Array.isArray(holder[role])||!holder[role].length)continue;
  const entries=[];
  for(let ord=0;ord<holder[role].length;ord++){
   const made=filmRef(holder[role][ord],{role,ord,sourceKind,keys,rename});
   if(made.shape)return {failed:{entry:made.shape,role,ord,fields:made.fields}};
   entries.push(made.ref);
  }
  refs.push(...entries);
  delete rest[role];
 }
 return {refs,rest};
}
// -> {ok:true, event, normalized:[...], stats} | {ok:false, code, evidence}
// `wide`: ONLY the history import's own passes set it (the archive details bound is the 2,000,000-byte column, transported with bound parameters); every live writer maps with the 90,000-byte inline bound.
export function mapLegacyObject(key,bytes,{staged=false,wide=false}={}){
 const parsed=parseLegacyKey(key);
 if(!parsed.ok)return {ok:false,code:parsed.code,evidence:{reason:'key_grammar'}};
 let text;
 try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}catch{return {ok:false,code:'invalid_utf8',evidence:{size:bytes.length}};}
 let body;
 try{body=JSON.parse(text);}catch{return {ok:false,code:'invalid_json',evidence:{size:bytes.length}};}
 if(!isObject(body))return {ok:false,code:'invalid_json',evidence:{reason:'not_an_object'}};
 if(body.id!==parsed.id)return {ok:false,code:'id_key_mismatch',evidence:{bodyIdType:typeof body.id}};
 if(typeof body.type!=='string'||!TOKEN.test(body.type))return {ok:false,code:'invalid_event',evidence:{reason:'type'}};
 const occurred=typeof body.at==='string'?eventOccurredAt(body.at):null;
 if(!occurred)return {ok:false,code:'invalid_event',evidence:{reason:'at'}};
 if(Date.parse(occurred)!==parsed.ms)return {ok:false,code:'at_key_mismatch',evidence:{keyMs:parsed.ms,atMs:Date.parse(occurred)}};
 // AIR-928 (owner decision 12 Dec 2026): the technical Catalog Enrichment per-tick Events are retired, never admitted. This is a fail-closed guard on the one mapping entry every pass uses
 // (read, apply, parity, measure), NOT an excluded state: the object becomes an ordinary `unmappable_shape` exception, an open exception blocks readiness, and nothing is written for it.
 // The strict classifier is reused as is. An object of this type that is neither provably a per-tick nor provably an episode report is NOT waved through as "probably fine": it stops
 // with its own reason. The episode report (`ceep-` id / report marker) and every other type map as before.
 if(body.type===COHORT_EVENT_TYPE){
  const verdict=classifyCohortObject(key,bytes);
  if(verdict.class===COHORT_CLASS.PER_TICK)return unmappable('retired_per_tick_cohort');
  if(verdict.class===COHORT_CLASS.AMBIGUOUS)return unmappable('catalog_enrichment_ambiguous',{classifier:verdict.reason});
 }
 const reserved=RESERVED_TOP.filter(name=>own(body,name));
 if(reserved.length)return unmappable('reserved_top_level_field',{fields:reserved});
 const type=body.type;
 let details={},refs=[],sources=[],phase=null;
 const rest=Object.fromEntries(Object.entries(body).filter(([name])=>!['id','type','at'].includes(name)));
 if(type==='watchlist'){
  const moved=moveLists(rest,WATCHLIST_ROLES,{keys:FILM_KEYS,sourceKind:sourceKindOf(type,body,''),rename:{}});
  if(moved.failed)return unmappable('watchlist_list',moved.failed);
  ({refs}=moved);details=moved.rest;
  // The reference spelling decides tmdb kinds per id (a tmdb_<n> id is a tmdb reference whatever the family).
  refs=refs.map(ref=>({...ref,sourceKind:sourceKindOf(type,body,ref.sourceRef)}));
 }else if(type==='ratings'&&isObject(rest.details)){
  const moved=moveLists(rest.details,RATINGS_ROLES,{keys:RATINGS_FILM_KEYS,sourceKind:'letterboxd',rename:{from:true}});
  if(moved.failed)return unmappable('ratings_group',moved.failed);
  refs=moved.refs.map(ref=>({...ref,sourceKind:sourceKindOf(type,body,ref.sourceRef)}));
  details={...rest,details:moved.rest};
 }else if((type==='started'||type==='unstarted')&&isObject(rest.film)){
  const made=filmRef(rest.film,{role:'film',ord:0,sourceKind:sourceKindOf(type,body,String(rest.film.id??'')),keys:MARK_FILM_KEYS});
  if(made.shape)return unmappable('mark_film',{entry:made.shape,fields:made.fields});
  refs=[made.ref];
  const {film,...others}=rest;
  details=others;
 }else details=rest;
 if(type==='discovery'){
  phase=body.kind==='report_failed'?'report_failed':body.kind==='hour'?(body.provisional===true?'provisional':'final'):null;
 }
 const event={id:parsed.id,type,occurredAt:occurred,phase,details:JSON.parse(JSON.stringify(details)),refs,sources};
 let checked;
 try{checked=staged?validateEventStaged(event):validateEvent(event,{archive:true,wide});}
 catch(error){
  const code=error?.code==='event_inline_bound_exceeded'?'inline_bound_exceeded':'invalid_event';
  return {ok:false,code,evidence:{reason:String(error?.code??'validate'),refs:refs.length,sources:sources.length,detailsBytes:bytesOf(JSON.stringify(details))}};
 }
 // THE SELF-PROOF: the mapped Event must reproduce the stored object, up to the three named normalizations. A difference is an exception, never a silently lossy admission.
 const original=canonicalLegacy(body),rebuilt=canonicalLegacy(reconstructLegacy(event));
 if(original!==rebuilt)return unmappable('round_trip_difference',{originalDigestInput:original.length,rebuiltDigestInput:rebuilt.length});
 const normalized=[];
 if(body.at!==occurred)normalized.push('at_milliseconds');
 if(original!==sorted({...body,at:occurred}))normalized.push('film_fields');
 return {ok:true,event,normalized,stats:{refs:refs.length,sources:sources.length,detailsBytes:bytesOf(checked.detailsText),fieldBytes:maxFieldBytes(event)}};
}
const maxFieldBytes=event=>{
 let max=0;
 for(const ref of event.refs)for(const value of [ref.sourceRef,ref.title,ref.tmdb,ref.ratingObservedAt,ref.explainedBy==null?null:JSON.stringify(ref.explainedBy)])if(value!=null)max=Math.max(max,bytesOf(value));
 return max;
};
// The inverse of the map, from the mapped (or stored) Event back to the legacy object.
export function reconstructLegacy(event){
 // ONE inverse mapping (AIR-720 P1.1a): the served-shape restoration of src/event-legacy-shape.js, the same function the D1 feed route applies, so the import self-proof, the parity check and the
 // renderers can never disagree about the legacy shape.
 return legacyShape({...event.details,id:event.id,type:event.type,at:event.occurredAt},event.refs);
}
// The comparison form of a legacy object: sorted JSON, with the documented normalizations applied to BOTH sides (a null optional film field equals an absent one; a numeric tmdb
// equals its decimal text, because the served shape is text; `at` is compared in its 24-character form).
export function canonicalLegacy(body){
 const copy=JSON.parse(JSON.stringify(body));
 const film=entry=>{
  if(!isObject(entry))return entry;
  const out={...entry};
  for(const key of ['tmdb','rating','ratingObservedAt','previousRating','from','explainedBy'])if(out[key]===null||out[key]===undefined)delete out[key];
  if(out.tmdb!==undefined)out.tmdb=String(out.tmdb);
  if(out.title===undefined)out.title=null;
  if(out.year===undefined)out.year=null;
  return out;
 };
 const lists=holder=>{for(const role of [...WATCHLIST_ROLES,...RATINGS_ROLES])if(Array.isArray(holder[role]))holder[role]=holder[role].map(film);};
 if(copy.type==='watchlist')lists(copy);
 if(copy.type==='ratings'&&isObject(copy.details))lists(copy.details);
 if((copy.type==='started'||copy.type==='unstarted')&&isObject(copy.film))copy.film=film(copy.film);
 if(typeof copy.at==='string'){const at=eventOccurredAt(copy.at);if(at)copy.at=at;}
 return sorted(copy);
}

// ---- the database ----------------------------------------------------------------------------------------------------------------
const rows=async(env,sql,...binds)=>(await env.DB.prepare(sql).bind(...binds).all()).results??[];
const first=async(env,sql,...binds)=>(await rows(env,sql,...binds))[0]??null;
const chunks=(list,size)=>{const out=[];for(let i=0;i<list.length;i+=size)out.push(list.slice(i,i+size));return out;};

// The import runs only while the Events authority proves `r2` with the marker installed (the archive batch carries the legacy fence): any other state is refused before any write.
export async function importAuthority(env){
 const authority=await readEventAuthority(env);
 if(eventRoute(authority)!=='legacy'||authority.proof!=='explicit_r2')throw fault('import_authority_not_r2',{proof:authority.proof,mode:authority.mode});
 return authority;
}
// EVERY write batch of the tool starts with the legacy `r2` fence (src/event-authority.js): a switch that lands between the authority read and the batch aborts the whole batch, and the
// refusal surfaces as `event_authority_stale`. The archive publisher fences its own batch; this covers the manifest, pass, exception and disposition writes.
async function fenced(env,authority,statements){
 try{return await env.DB.batch([fenceStatement(env,legacyBatchCondition(authority,{allowClosed:true})),...statements]);}
 catch(error){
  if(FENCE_VIOLATION.test(String(error?.message??error)))throw fault('event_authority_stale');
  throw error;
 }
}
// Object-based, never a schema_contract floor: the file is staged and unnumbered, so a version says nothing about whether it was applied. All four tables present is the ready state; absent or partial is `import_schema_absent`.
export async function requireImportSchema(env){
 const head=await first(env,"SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ("+IMPORT_TABLES.map(name=>"'"+name+"'").join(',')+")) AS tables");
 if(!head||Number(head.tables)!==IMPORT_TABLES.length)throw fault('import_schema_absent',{version:head?.version??null,tables:head?.tables??null});
}

// ---- 1. listing passes -----------------------------------------------------------------------------------------------------------
// source.list({cursor}) -> {objects:[{key, etag, size, uploaded}], next: string|null}. `next === null` is the proven end of the listing (a truncated or otherwise incomplete answer must
// throw in the adapter). Keys must ascend strictly across pages. -> {passId, state, complete, pages, listed, new, changed, unchanged, absent}
const UPSERT="INSERT INTO event_import_manifest (legacy_key,event_id,etag,size,uploaded_at,first_pass,last_pass,state) VALUES (?,?,?,?,?,?,?,'listed') "
 +"ON CONFLICT (legacy_key) DO UPDATE SET last_pass=excluded.last_pass,uploaded_at=excluded.uploaded_at,"
 +"etag=excluded.etag,size=excluded.size,"
 +"state=CASE WHEN event_import_manifest.etag=excluded.etag THEN event_import_manifest.state WHEN event_import_manifest.state='listed' THEN 'listed' ELSE 'changed' END";
// A FINAL pass carries the exact closure it was listed under in its durable `tool_version` (`<tool>@<carrier changed_at>`, 49 of the 80 allowed characters; no schema change): `changed_at` strictly advances on every admission transition, so it identifies a closure revision with no clock comparison.
// The stamp is written at creation, re-verified by every page batch and by the finalizing batch (`closure_moved` aborts the batch and abandons the pass), required to be the SAME on resumption (else the open listing is abandoned and restarted), and required by the switch condition and by acceptance.
// A pass taken with the carrier absent or open has the plain tool version and can never be accepted or switched.
export const CLOSURE_STAMP=TOOL_VERSION+'@';
export const passStamp=(kind,admission)=>kind==='final'&&admission&&admission.closed===true?CLOSURE_STAMP+admission.changedAt:TOOL_VERSION;
const closureAssert=env=>env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT EXISTS (SELECT 1 FROM event_write_admission WHERE id=1 AND closed=1 AND ?||changed_at=?), 'moved'");
export async function listingPass(env,source,{kind='baseline',clock=nowIso,maxPages=Infinity}={}){
 const authority=await importAuthority(env);
 await requireImportSchema(env);
 const stamp=passStamp(kind,kind==='final'?await readAdmissionState(env).catch(()=>null):null);
 let pass=await first(env,"SELECT * FROM event_import_pass WHERE state='listing' ORDER BY pass_id DESC LIMIT 1");
 if(pass&&(pass.tool_version!==stamp||pass.kind!==kind)){
  await fenced(env,authority,[env.DB.prepare("UPDATE event_import_pass SET state='abandoned', cursor=NULL WHERE pass_id=? AND state='listing'").bind(pass.pass_id)]);
  pass=null;
 }
 if(!pass){
  await fenced(env,authority,[env.DB.prepare("INSERT INTO event_import_pass (kind,state,tool_version,started_at) VALUES (?,'listing',?,?)").bind(kind,stamp,clock())]);
  pass=await first(env,"SELECT * FROM event_import_pass WHERE state='listing' ORDER BY pass_id DESC LIMIT 1");
 }
 const passId=Number(pass.pass_id);
 let cursor=pass.cursor??null;
 let previous=cursor===null?null:(await first(env,"SELECT max(legacy_key) AS key FROM event_import_manifest WHERE last_pass=?",passId))?.key??null;
 const abandon=async()=>{try{await fenced(env,authority,[env.DB.prepare("UPDATE event_import_pass SET state='abandoned', cursor=NULL WHERE pass_id=? AND state='listing'").bind(passId)]);}catch{}};
 try{
  for(let pages=0;pages<maxPages;pages++){
   const page=await source.list({cursor});
   const objects=Array.isArray(page?.objects)?page.objects:null;
   if(!objects||!(page.next===null||typeof page.next==='string'))throw fault('listing_malformed');
   for(const object of objects){
    if(typeof object?.key!=='string'||!object.key.startsWith(KEY_PREFIX))throw fault('listing_foreign_key',{key:String(object?.key).slice(0,120)});
    if(previous!==null&&object.key<=previous)throw fault('listing_order',{key:object.key});
    if(typeof object.etag!=='string'||!object.etag.length||!Number.isInteger(object.size)||object.size<0)throw fault('listing_malformed');
    if(!/^events\/items\/.*\.json$/.test(object.key)||object.key.length<20||object.key.length>240)throw fault('listing_unrecordable_key',{key:object.key.slice(0,120)});
    previous=object.key;
   }
   const known=new Map();
   for(const part of chunks(objects.map(object=>object.key),BIND_CHUNK))
    for(const row of await rows(env,"SELECT legacy_key,etag FROM event_import_manifest WHERE legacy_key IN ("+part.map(()=>'?').join(',')+")",...part))known.set(row.legacy_key,row.etag);
   let added=0,changed=0,unchanged=0;
   const statements=[];
   for(const object of objects){
    const before=known.get(object.key);
    if(before===undefined)added++;else if(before!==object.etag)changed++;else unchanged++;
    const parsed=parseLegacyKey(object.key);
    statements.push(env.DB.prepare(UPSERT).bind(object.key,parsed.ok?parsed.id:null,object.etag,object.size,object.uploaded==null?null:String(object.uploaded).slice(0,40),passId,passId));
   }
   const end=page.next===null;
   statements.push(env.DB.prepare(end
    ?"UPDATE event_import_pass SET state='complete', cursor=NULL, pages=pages+1, listed=listed+?, new_count=new_count+?, changed_count=changed_count+?, unchanged_count=unchanged_count+?, absent_count=(SELECT count(*) FROM event_import_manifest WHERE last_pass<?), completed_at=? WHERE pass_id=? AND state='listing'"
    :"UPDATE event_import_pass SET cursor=?, pages=pages+1, listed=listed+?, new_count=new_count+?, changed_count=changed_count+?, unchanged_count=unchanged_count+? WHERE pass_id=? AND state='listing'")
    .bind(...(end?[objects.length,added,changed,unchanged,passId,clock(),passId]:[page.next,objects.length,added,changed,unchanged,passId])));
   statements.push(env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind());
   if(stamp!==TOOL_VERSION)statements.push(closureAssert(env).bind(CLOSURE_STAMP,stamp));
   await fenced(env,authority,statements);
   cursor=page.next;
   if(end)break;
  }
 }catch(error){await abandon();throw error;}
 return passSummary(env,passId);
}
export async function passSummary(env,passId){
 const row=await first(env,"SELECT pass_id,kind,state,pages,listed,new_count,changed_count,unchanged_count,absent_count FROM event_import_pass WHERE pass_id=?",passId);
 if(!row)return null;
 return {passId:Number(row.pass_id),kind:row.kind,state:row.state,complete:row.state==='complete',pages:Number(row.pages),listed:Number(row.listed),new:Number(row.new_count),changed:Number(row.changed_count),unchanged:Number(row.unchanged_count),absent:Number(row.absent_count)};
}
export const latestCompletePass=async env=>{const row=await first(env,"SELECT pass_id FROM event_import_pass WHERE state='complete' ORDER BY pass_id DESC LIMIT 1");return row?Number(row.pass_id):null;};
// The keys the latest complete pass did not list (still in the manifest, still owed a decision): a range read by pass.
export async function absentKeys(env){
 const latest=await latestCompletePass(env);
 return latest===null?[]:(await rows(env,"SELECT legacy_key,etag,state FROM event_import_manifest WHERE last_pass<? ORDER BY legacy_key",latest)).map(row=>({key:row.legacy_key,etag:row.etag,state:row.state}));
}

// ---- 2. the conditional read pass ------------------------------------------------------------------------------------------------
// source.get(key, {ifMatch}) -> {status: 200|404|412, body?: Uint8Array, etag?: string}
async function readOnce(source,row){
 const answer=await source.get(row.legacy_key,{ifMatch:row.etag});
 if(!answer||![200,404,412].includes(answer.status))throw fault('read_unexpected_status',{key:row.legacy_key,status:answer?.status??null});
 if(answer.status!==200)return {status:answer.status};
 if(!(answer.body instanceof Uint8Array))throw fault('read_malformed',{key:row.legacy_key});
 // The bytes are bound to the etag of the response; a response that contradicts the listing (another etag, another size) is a changed object, not evidence.
 if(answer.etag!==row.etag||answer.body.length!==Number(row.size))return {status:412,contradicted:true};
 return {status:200,body:answer.body,etag:answer.etag,digest:await bytesDigest(answer.body)};
}
const SUPERSEDE="UPDATE event_import_exception SET state='resolved', resolution='superseded' WHERE legacy_key=? AND etag<>? AND state='open'";
const ZERO_STATS=()=>({maxRefs:0,maxSources:0,maxDetailsBytes:0,maxFieldBytes:0});
const capOf=limit=>Number.isFinite(limit)?Math.max(1,Math.floor(limit)):1000000;
const mergeCounts=(into,from)=>{for(const name of Object.keys(from))into[name]=(into[name]||0)+from[name];};
const mergeStats=(into,from)=>{for(const name of Object.keys(into))into[name]=Math.max(into[name],from[name]);};
// -> {read, held, exceptions, gone, changed, examined, next, remaining, absent}. Resumable and BOUNDED WITHOUT STICKING: it scans the `listed`/`changed` rows of the latest complete pass in key order, strictly after
// `after` (null = from the start), at most `limit` rows. A row the source answers 404/412 for stays pending (the next listing pass decides it) but the scan moves past it: `next` is the key to pass as `after`
// to continue, or null when the scan reached the end of the key space. A key the latest complete pass did not list is `absent` (reported, never retried here, never dropped). `readSweep` drives the loop.
export async function readPass(env,source,{limit=Infinity,after=null,clock=nowIso}={}){
 const authority=await importAuthority(env);
 await requireImportSchema(env);
 const latest=await latestCompletePass(env);
 if(latest===null)throw fault('read_needs_complete_pass');
 const report={read:0,held:0,exceptions:0,gone:[],changed:[],examined:0,next:null,remaining:0,absent:0,normalized:{},stats:ZERO_STATS()};
 const cap=capOf(limit);
 const pending=await rows(env,"SELECT legacy_key,etag,size,state FROM event_import_manifest WHERE state IN ('listed','changed') AND last_pass>=? AND legacy_key>? ORDER BY legacy_key LIMIT ?",latest,after??'',cap+1);
 const batch=pending.slice(0,cap);
 report.next=pending.length>cap?batch[batch.length-1].legacy_key:null;
 for(const row of batch){
  report.examined++;
  const got=await readOnce(source,row);
  if(got.status===404){report.gone.push(row.legacy_key);continue;}
  if(got.status===412){report.changed.push(row.legacy_key);continue;}
  report.read++;
  const mapped=mapLegacyObject(row.legacy_key,got.body,{wide:true});
  const bind=[got.etag,got.digest,got.body.length,row.legacy_key,row.etag];
  const statements=[env.DB.prepare(SUPERSEDE).bind(row.legacy_key,row.etag)];
  if(mapped.ok){
   statements.push(env.DB.prepare("UPDATE event_import_manifest SET state='held', read_etag=?, read_digest=?, read_size=? WHERE legacy_key=? AND etag=?").bind(...bind));
   statements.push(env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind());
   report.held++;
   mergeCounts(report.normalized,Object.fromEntries(mapped.normalized.map(name=>[name,1])));
   mergeStats(report.stats,{maxRefs:mapped.stats.refs,maxSources:mapped.stats.sources,maxDetailsBytes:mapped.stats.detailsBytes,maxFieldBytes:mapped.stats.fieldBytes});
  }else{
   statements.push(env.DB.prepare("UPDATE event_import_manifest SET state='exception', read_etag=?, read_digest=?, read_size=? WHERE legacy_key=? AND etag=?").bind(...bind));
   statements.push(env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind());
   statements.push(env.DB.prepare("INSERT OR IGNORE INTO event_import_exception (legacy_key,etag,code,evidence,raised_pass) VALUES (?,?,?,?,?)")
    .bind(row.legacy_key,row.etag,mapped.code,JSON.stringify({...mapped.evidence,digest:got.digest,size:got.body.length}),latest));
   report.exceptions++;
  }
  await fenced(env,authority,statements);
 }
 report.remaining=Number((await first(env,"SELECT count(*) AS n FROM event_import_manifest WHERE state IN ('listed','changed') AND last_pass>=?",latest)).n);
 report.absent=Number((await first(env,"SELECT count(*) AS n FROM event_import_manifest WHERE last_pass<?",latest)).n);
 return report;
}
// One whole scan of the read queue with a VERDICT (the operator loop):
//   continue       `maxRows` ran out before the end: call again with `after: next, carry: <this result>` (the keys already reported gone/changed travel with it).
//   done           nothing readable is pending and no key is absent.
//   relist         readable keys remain that the source no longer serves under the listed etag (404/412): run a new listing pass, then sweep again. A key the new complete pass does not list
//                  becomes `absent`; one it lists under a new etag is read again.
//   stop_absent    nothing readable is pending, but keys the latest complete pass did not list are still owed an owner decision (`absentKeys`); the tool never drops them.
export async function readSweep(env,source,{after=null,pageSize=200,maxRows=Infinity,carry=null,clock=nowIso}={}){
 const total={read:0,held:0,exceptions:0,gone:[...(carry?.gone??[])],changed:[...(carry?.changed??[])],examined:0,next:null,remaining:0,absent:0,normalized:{},stats:ZERO_STATS(),verdict:'done'};
 let cursor=after;
 for(;;){
  const room=maxRows-total.examined;
  if(room<=0){total.next=cursor;total.verdict='continue';return total;}
  const part=await readPass(env,source,{limit:Math.min(pageSize,room),after:cursor,clock});
  for(const name of ['read','held','exceptions','examined'])total[name]+=part[name];
  total.gone.push(...part.gone);total.changed.push(...part.changed);
  mergeCounts(total.normalized,part.normalized);mergeStats(total.stats,part.stats);
  total.remaining=part.remaining;total.absent=part.absent;
  cursor=part.next;
  if(cursor===null)break;
 }
 total.next=null;
 total.verdict=total.remaining>0?'relist':total.absent>0?'stop_absent':'done';
 return total;
}

// ---- 3. the apply pass -----------------------------------------------------------------------------------------------------------
const STATE_OF={published:'imported',replayed:'imported',settled:'imported',mutated:'imported'};
// applied_gen is read from the Event row itself (the admission digest never changes, also after a lawful revision); applied_digest is the digest of the mapped body this key applied.
const MANIFEST_APPLY="UPDATE event_import_manifest SET state=?, applied_etag=?, applied_digest=?, applied_gen=(SELECT gen FROM event_record WHERE id=?), mapping_version=? WHERE legacy_key=? AND etag=? AND read_etag=? AND read_digest=? AND state IN ('held','imported','alias')";
function evidenceOf(mapped,got){return {digest:got.digest,size:got.body.length,type:mapped.event.type,refs:mapped.stats.refs,detailsBytes:mapped.stats.detailsBytes};}
async function exceptionFor(env,authority,row,code,evidence,passId){
 await fenced(env,authority,[
  env.DB.prepare("UPDATE event_import_manifest SET state='exception' WHERE legacy_key=? AND etag=? AND state IN ('held','imported','alias')").bind(row.legacy_key,row.etag),
  env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind(),
  env.DB.prepare("INSERT OR IGNORE INTO event_import_exception (legacy_key,etag,code,evidence,raised_pass) VALUES (?,?,?,?,?)").bind(row.legacy_key,row.etag,code,JSON.stringify(evidence),passId),
 ]);
}
async function fetchBound(source,row){
 const got=await readOnce(source,{legacy_key:row.legacy_key,etag:row.etag,size:row.read_size});
 if(got.status!==200)return {skip:got.status};
 if(got.digest!==row.read_digest)return {skip:412,digestMoved:true};
 return got;
}
const skipReason=got=>got.digestMoved?'digest_moved':got.skip===404?'gone':'changed';
// What the apply pass works on: a `held` key, or a key an undecided conflict group moved to `exception` that now carries a conflict disposition for exactly its version (the owner has decided it;
// the group resumes from the manifest and disposition facts alone). Only keys the latest complete pass listed.
const APPLY_COLUMNS="m.legacy_key,m.etag,m.size,m.uploaded_at,m.event_id,m.read_etag,m.read_digest,m.read_size,m.state,m.applied_digest,"
 +"(SELECT count(*) FROM event_import_exception x WHERE x.legacy_key=m.legacy_key AND x.etag=m.etag AND x.code='conflict_multi_key' AND x.state='open') AS conflict_open,"
 +"(SELECT count(*) FROM event_import_exception x WHERE x.legacy_key=m.legacy_key AND x.etag=m.etag AND x.code<>'conflict_multi_key' AND x.state='open') AS other_open";
const APPLY_PENDING="(m.state='held' OR (m.state='exception' AND EXISTS (SELECT 1 FROM event_import_exception x WHERE x.legacy_key=m.legacy_key AND x.etag=m.etag AND x.code='conflict_multi_key' AND x.state='open')"
 +" AND EXISTS (SELECT 1 FROM event_import_disposition d WHERE d.legacy_key=m.legacy_key AND d.etag=m.etag AND d.scope='conflict')))";
// -> {imported, aliased, evidence, exceptions, skipped:[{key,reason}], waiting:[{eventId,...}], examined, next, pending, absent}. Bounded like readPass: `limit` rows after `after`, `next` continues.
export async function applyPass(env,source,{limit=Infinity,after=null,clock=nowIso}={}){
 const authority=await importAuthority(env);
 await requireImportSchema(env);
 const latest=await latestCompletePass(env);
 if(latest===null)throw fault('apply_needs_complete_pass');
 const report={imported:0,aliased:0,evidence:0,exceptions:0,skipped:[],waiting:[],outcomes:{},examined:0,next:null,pending:0,absent:0};
 const cap=capOf(limit);
 const pending=await rows(env,"SELECT "+APPLY_COLUMNS+" FROM event_import_manifest m WHERE "+APPLY_PENDING+" AND m.last_pass>=? AND m.legacy_key>? ORDER BY m.legacy_key LIMIT ?",latest,after??'',cap+1);
 const batch=pending.slice(0,cap);
 report.next=pending.length>cap?batch[batch.length-1].legacy_key:null;
 const done=new Set();
 for(const row of batch){
  report.examined++;
  if(done.has(row.legacy_key))continue;
  const siblings=row.event_id?await rows(env,"SELECT "+APPLY_COLUMNS+" FROM event_import_manifest m WHERE m.event_id=? ORDER BY m.legacy_key",row.event_id):[row];
  if(siblings.length>1){await applyGroup(env,source,authority,siblings,report,latest,done);continue;}
  done.add(row.legacy_key);
  await applyOne(env,source,authority,row,report,latest);
 }
 report.pending=Number((await first(env,"SELECT count(*) AS n FROM event_import_manifest WHERE state IN ('listed','changed','held')")).n);
 report.absent=Number((await first(env,"SELECT count(*) AS n FROM event_import_manifest WHERE last_pass<?",latest)).n);
 return report;
}
// One whole scan of the apply queue with a VERDICT:
//   continue        `maxRows` ran out before the end: call again with `after: next, carry: <this result>` (the skipped keys and waiting groups travel with it, so the verdict at the end still names them: a changed key is `relist`, a same-etag digest move stays `stop`).
//   done            no key is waiting to be applied (unread keys are the read pass's; `openExceptions` counts the exceptions still open, which block the switch).
//   relist          a key moved or vanished since it was read (`skipped` gone/changed): run a new listing pass, sweep the reads, then apply again.
//   owner_decision  a conflict group is waiting for exact-etag dispositions (`waiting` names the id, the keys and what is missing); nothing is guessed.
//   stop            a key's bytes differ under the SAME etag (`digest_moved`) or the queue did not drain for an unexplained reason: do not retry, report the `skipped`/`waiting` evidence.
export async function applySweep(env,source,{after=null,pageSize=200,maxRows=Infinity,carry=null,clock=nowIso}={}){
 const total={imported:0,aliased:0,evidence:0,exceptions:0,skipped:[...(carry?.skipped??[])],waiting:[...(carry?.waiting??[])],outcomes:{},examined:0,next:null,pending:0,absent:0,verdict:'done'};
 let cursor=after;
 for(;;){
  const room=maxRows-total.examined;
  if(room<=0){total.next=cursor;total.verdict='continue';return total;}
  const part=await applyPass(env,source,{limit:Math.min(pageSize,room),after:cursor,clock});
  for(const name of ['imported','aliased','evidence','exceptions','examined'])total[name]+=part[name];
  total.skipped.push(...part.skipped);total.waiting.push(...part.waiting);mergeCounts(total.outcomes,part.outcomes);
  total.pending=part.pending;total.absent=part.absent;
  cursor=part.next;
  if(cursor===null)break;
 }
 total.next=null;
 const left=Number((await first(env,"SELECT count(*) AS n FROM event_import_manifest m WHERE "+APPLY_PENDING+" AND m.last_pass>=(SELECT max(pass_id) FROM event_import_pass WHERE state='complete')")).n);
 total.openExceptions=Number((await first(env,"SELECT count(*) AS n FROM event_import_exception WHERE state='open'")).n);
 const openConflicts=Number((await first(env,"SELECT count(*) AS n FROM event_import_exception WHERE state='open' AND code='conflict_multi_key'")).n);
 total.verdict=total.skipped.some(item=>item.reason==='digest_moved')?'stop':total.skipped.length?'relist':total.waiting.length||openConflicts?'owner_decision':left===0?'done':'stop';
 return total;
}
async function applyOne(env,source,authority,row,report,passId){
 const got=await fetchBound(source,row);
 if(got.skip){report.skipped.push({key:row.legacy_key,reason:skipReason(got)});return null;}
 const mapped=mapLegacyObject(row.legacy_key,got.body,{wide:true});
 if(!mapped.ok){await exceptionFor(env,authority,row,mapped.code,{...mapped.evidence,digest:got.digest,size:got.body.length},passId);report.exceptions++;return null;}
 const digest=await digestOf(eventBody({...mapped.event}));
 const witness=[];
 witness.push({statement:env.DB.prepare(MANIFEST_APPLY).bind('imported',row.etag,digest,mapped.event.id,MAPPING_VERSION,row.legacy_key,row.etag,row.read_etag,row.read_digest),changes:1,
  settled:{sql:"SELECT 1 FROM event_import_manifest WHERE legacy_key=? AND applied_etag=? AND applied_digest=? AND state IN ('imported','alias')",binds:[row.legacy_key,row.etag,digest]}});
 try{
  const published=await publishEvent(env,mapped.event,{witness,registerLegacyKey:true,archive:{authority,legacyKey:row.legacy_key,etag:row.etag,uploadedAt:row.uploaded_at??null}});
  report.outcomes[published.outcome]=(report.outcomes[published.outcome]||0)+1;
  report.imported++;
  return published;
 }catch(error){
  const code=String(error?.code??'');
  if(code==='event_identity_conflict'||code==='event_record_incomplete'||code==='event_inline_bound_exceeded'||code==='event_invalid_id')
   await exceptionFor(env,authority,row,code==='event_identity_conflict'?'unclassified_change':code==='event_inline_bound_exceeded'?'inline_bound_exceeded':'invalid_event',{...evidenceOf(mapped,got),refused:code},passId),report.exceptions++;
  else throw error;
  return null;
 }
}
const RESOLVE_CONFLICT="UPDATE event_import_exception SET state='resolved', resolution='disposition' WHERE legacy_key=? AND etag=? AND code='conflict_multi_key' AND state='open'";
const RETURN_TO_HELD="UPDATE event_import_manifest SET state='held' WHERE legacy_key=? AND etag=? AND state='exception'";
// Several keys name one id. Two keys of one id cannot carry the same mapped body (the key encodes `at`, and `at` is part of the body), so every such group is a conflict: an owner
// disposition bound to every EXACT etag decides which key is the Event (`canonical`) and what each other key is (`evidence`, optionally registered as an alias). Nothing here chooses a canonical key.
//  - The group is decided when every undecided-or-held member has a disposition for its current etag and exactly ONE member (held, previously excepted, or already imported) is `canonical`; an imported
//    key that carries no canonical disposition blocks the group (the owner must decide it too). Imported members stay as they are: a restart after a successful canonical apply finishes the other keys
//    without a new canonical choice, and a sibling found by a later complete pass (or a changed etag) simply needs its own exact-etag disposition.
//  - Undecided: every held member becomes a `conflict_multi_key` exception (evidence only) and the group is reported in `waiting`; members already excepted are left alone.
//  - Decided: the canonical key is applied through the shared publisher (an owner choice the immutable Event contract refuses for an admitted identity is a concrete `unclassified_change` exception,
//    never a silent change); only then does each other member commit, in one fenced batch that also closes its conflict exception by the disposition.
async function applyGroup(env,source,authority,siblings,report,passId,done){
 const keys=siblings.map(sibling=>sibling.legacy_key);
 for(const key of keys)done.add(key);
 const dispositions=new Map((await rows(env,"SELECT legacy_key,etag,decision,register_alias FROM event_import_disposition WHERE scope='conflict' AND legacy_key IN ("+keys.map(()=>'?').join(',')+")",...keys)).map(row=>[row.legacy_key+'\n'+row.etag,row]));
 const decisionOf=row=>dispositions.get(row.legacy_key+'\n'+row.etag);
 const members=siblings.filter(sibling=>sibling.state==='held'||(sibling.state==='exception'&&Number(sibling.conflict_open)>0));
 const imported=siblings.filter(sibling=>sibling.state==='imported');
 const canonicalRows=[...members,...imported].filter(row=>decisionOf(row)?.decision==='canonical');
 const undecided=members.filter(row=>!decisionOf(row));
 const importedUndisposed=imported.filter(row=>decisionOf(row)?.decision!=='canonical');
 const blocked=members.filter(row=>Number(row.other_open)>0);
 const decided=members.length>0&&!undecided.length&&canonicalRows.length===1&&!importedUndisposed.length&&!blocked.length;
 const load=async row=>{
  const got=await fetchBound(source,row);
  if(got.skip){report.skipped.push({key:row.legacy_key,reason:skipReason(got)});return null;}
  const mapped=mapLegacyObject(row.legacy_key,got.body,{wide:true});
  if(!mapped.ok){if(row.state==='held'){await exceptionFor(env,authority,row,mapped.code,{...mapped.evidence,digest:got.digest},passId);report.exceptions++;}return null;}
  return {got,mapped,digest:await digestOf(eventBody({...mapped.event}))};
 };
 if(!decided){
  const mappedBy=new Map();
  for(const row of members.filter(member=>member.state==='held')){
   const item=await load(row);
   if(!item)return;
   mappedBy.set(row.legacy_key,item);
  }
  for(const row of members.filter(member=>member.state==='held')){
   const siblingsEvidence=siblings.filter(sibling=>sibling.legacy_key!==row.legacy_key).map(sibling=>({key:sibling.legacy_key,etag:sibling.etag,digest:sibling.read_digest??null,state:sibling.state}));
   await exceptionFor(env,authority,row,'conflict_multi_key',{digest:row.read_digest,siblings:siblingsEvidence,differing:diffFields(row,mappedBy,siblings),decided:members.filter(item=>decisionOf(item)).length,canonical:canonicalRows.length},passId);
   report.exceptions++;
  }
  report.waiting.push({eventId:siblings[0].event_id,keys:members.map(row=>row.legacy_key),undecided:undecided.map(row=>row.legacy_key),canonical:canonicalRows.length,
   importedWithoutCanonicalDisposition:importedUndisposed.map(row=>row.legacy_key),otherOpenExceptions:blocked.map(row=>row.legacy_key)});
  return;
 }
 const canonical=canonicalRows[0];
 // An alias already issued for a key is permanent (the 0059 same-id registration cannot be removed). A decision that keeps such a key as evidence WITHOUT an alias cannot be implemented: it is a named
 // blocker (`unclassified_change`, `refused: alias_already_registered`) and nothing of the group is applied; retaining the alias (`register_alias` true) is idempotent and proceeds.
 for(const row of members){
  if(row.legacy_key===canonical.legacy_key||Number(decisionOf(row).register_alias)===1)continue;
  if(!await first(env,"SELECT 1 AS ok FROM event_legacy_key WHERE legacy_key=?",row.legacy_key))continue;
  const evidence={refused:'alias_already_registered',digest:row.read_digest??null,decision:'evidence'};
  if(row.state==='held')await exceptionFor(env,authority,row,'unclassified_change',evidence,passId);
  else await fenced(env,authority,[env.DB.prepare("INSERT OR IGNORE INTO event_import_exception (legacy_key,etag,code,evidence,raised_pass) VALUES (?,?,?,?,?)").bind(row.legacy_key,row.etag,'unclassified_change',JSON.stringify(evidence),passId)]);
  report.exceptions++;
  report.waiting.push({eventId:siblings[0].event_id,keys:[row.legacy_key],blocker:'alias_already_registered'});
  return;
 }
 if(canonical.state!=='imported'){
  if(canonical.state==='exception')await fenced(env,authority,[env.DB.prepare(RESOLVE_CONFLICT).bind(canonical.legacy_key,canonical.etag),env.DB.prepare(RETURN_TO_HELD).bind(canonical.legacy_key,canonical.etag)]);
  const outcome=await applyOne(env,source,authority,{...canonical,state:'held'},report,passId);
  if(!outcome)return;
 }
 for(const row of members){
  if(row.legacy_key===canonical.legacy_key)continue;
  const item=await load(row);
  if(!item)return;
  const decision=decisionOf(row),alias=Number(decision.register_alias)===1;
  // The evidence key and (only when the owner said so, explicitly) its alias commit together, under the legacy fence. An alias row carries what was applied through it.
  const statements=[env.DB.prepare(RESOLVE_CONFLICT).bind(row.legacy_key,row.etag),env.DB.prepare(RETURN_TO_HELD).bind(row.legacy_key,row.etag)];
  if(alias){
   statements.push(env.DB.prepare(MANIFEST_APPLY).bind('alias',row.etag,item.digest,row.event_id,MAPPING_VERSION,row.legacy_key,row.etag,row.read_etag,row.read_digest),
    env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind(),
    env.DB.prepare("INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (?,?,?,?)").bind(row.legacy_key,row.event_id,row.etag,row.uploaded_at??null));
   report.aliased++;
  }else{
   statements.push(env.DB.prepare("UPDATE event_import_manifest SET state='evidence' WHERE legacy_key=? AND etag=? AND state='held'").bind(row.legacy_key,row.etag),env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind());
   report.evidence++;
  }
  await fenced(env,authority,statements);
 }
}
function diffFields(row,mappedBy,siblings){
 const mine=mappedBy.get(row.legacy_key)?.mapped?.event;
 if(!mine)return [];
 const fields=new Set();
 for(const sibling of siblings){
  const other=mappedBy.get(sibling.legacy_key)?.mapped?.event;
  if(!other||sibling.legacy_key===row.legacy_key)continue;
  for(const name of new Set([...Object.keys(mine.details),...Object.keys(other.details),'occurredAt','phase']))
   if(name==='occurredAt'||name==='phase'?mine[name]!==other[name]:sorted(mine.details[name])!==sorted(other.details[name]))fields.add(name);
  if(sorted(mine.refs)!==sorted(other.refs))fields.add('refs');
 }
 return [...fields].sort();
}

// ---- owner dispositions ----------------------------------------------------------------------------------------------------------
// Recorded ONLY from an owner decision the caller supplies (never defaulted, never inferred). Bound to the exact (key, etag); append-only.
export async function recordDisposition(env,{scope,legacyKey,etag,decision,registerAlias,approvalSource,clock=nowIso}){
 const authority=await importAuthority(env);
 await requireImportSchema(env);
 const exists=await first(env,"SELECT 1 AS ok FROM event_import_manifest WHERE legacy_key=? AND etag=?",legacyKey,etag);
 if(!exists)throw fault('disposition_unknown_version');
 await fenced(env,authority,[env.DB.prepare("INSERT INTO event_import_disposition (scope,legacy_key,etag,decision,register_alias,approval_source,decided_at) VALUES (?,?,?,?,?,?,?)")
  .bind(scope,legacyKey,etag,decision,registerAlias?1:0,approvalSource,clock())]);
}
// Exceptions that carry an `evidence_only` disposition for exactly their key and version move to `evidence` (the object stays in R2 as the evidence of record; no Event is made). Conflict
// dispositions (`scope='conflict'`) are not applied here: the apply pass resumes the group from them.
export async function applyExceptionDispositions(env,{clock=nowIso}={}){
 const authority=await importAuthority(env);
 await requireImportSchema(env);
 const open=await rows(env,"SELECT x.exception_id,x.legacy_key,x.etag FROM event_import_exception x JOIN event_import_disposition d ON d.legacy_key=x.legacy_key AND d.etag=x.etag AND d.scope='exception' WHERE x.state='open' ORDER BY x.exception_id");
 let resolved=0;
 for(const item of open){
  await fenced(env,authority,[
   env.DB.prepare("UPDATE event_import_exception SET state='resolved', resolution='disposition' WHERE exception_id=? AND state='open'").bind(item.exception_id),
   env.DB.prepare("UPDATE event_import_manifest SET state='evidence' WHERE legacy_key=? AND etag=? AND state='exception' AND NOT EXISTS (SELECT 1 FROM event_import_exception y WHERE y.legacy_key=? AND y.etag=? AND y.state='open')").bind(item.legacy_key,item.etag,item.legacy_key,item.etag),
  ]);
  resolved++;
 }
 return {resolved};
}

// ---- the legacy removal-link obligations ------------------------------------------------------------------------------------------
// ADR 0240 / AIR-783 left one pre-apply question open: the legacy `linkLegacyRemovalRefs` (src/enrichment.js) attaches removal Events to a version-1 queue entry by the LETTERBOXD id
// of a removed film. Its candidates are the queue entries that are `legacy`, `rated` with a confirmed half-star rating and not yet `legacyLink.done`. This disposition answers it from
// EXISTING FACTS, with no index and no DDL: the candidates come from the queue document the operator supplies (read-only), the matches from the imported history (`event_ref`
// role `removed`, the film's source reference, the Event's canonical legacy key). The lookup is a one-time operator query over a bounded corpus (a scan of `event_ref`, never a
// runtime path), so an index by (role, source_ref) is not needed and none is added. It is computed BEFORE any switch and is not deferred to the reader or writer slices.
//   obligations: none      no candidate: there is nothing to replace.
//   no_match               a candidate no imported removal Event lists: the legacy scan would attach nothing and only close the entry (`legacyLink.done`), a settled outcome.
//   match                  a candidate with imported removal Events: the attach is a real, still-owed obligation (listed with the Event ids and legacy keys); it blocks the switch.
const CONFIRMED_HALF_STAR=value=>{const rating=Number(value);return value!=null&&value!==''&&Number.isFinite(rating)&&rating>=.5&&rating<=5&&rating*2%1===0?rating:null;};
export const legacyLinkCandidate=entry=>!!entry&&entry.legacy===true&&entry.state==='rated'&&CONFIRMED_HALF_STAR(entry.rating)!=null&&entry.legacyLink?.done!==true;
// The grammar of a reference the legacy scan accepts (src/enrichment.js REMOVAL_EVENT_KEY, the `events/items/` branch).
const LEGACY_LINK_KEY=/^events\/items\/\d{13}-[A-Za-z0-9_-]{1,160}\.json$/;
export async function legacyLinkDisposition(env,queue){
 await requireImportSchema(env);
 const films=queue&&typeof queue==='object'&&queue.films&&typeof queue.films==='object'&&!Array.isArray(queue.films)?queue.films:null;
 if(!films)throw fault('legacy_link_queue_unreadable');
 const candidates=Object.entries(films).filter(([,entry])=>legacyLinkCandidate(entry)).map(([id])=>id).sort();
 const matches=new Map();
 for(const part of chunks(candidates,BIND_CHUNK)){
  const found=await rows(env,"SELECT r.source_ref AS film,e.id AS event_id,e.occurred_at AS occurred_at,k.legacy_key AS legacy_key FROM event_ref r "
   +"JOIN event_record e ON e.id=r.event_id AND e.gen=r.gen JOIN event_legacy_key k ON k.event_id=e.id "
   +"WHERE r.role='removed' AND e.type='watchlist' AND e.origin='archive' AND r.source_ref IN ("+part.map(()=>'?').join(',')+") ORDER BY e.occurred_at,k.legacy_key",...part);
  for(const row of found){
   if(!LEGACY_LINK_KEY.test(row.legacy_key))continue;
   if(!matches.has(row.film))matches.set(row.film,[]);
   const list=matches.get(row.film);
   if(!list.some(item=>item.eventId===row.event_id))list.push({eventId:row.event_id,legacyKey:row.legacy_key,occurredAt:row.occurred_at});
  }
 }
 const entries=candidates.map(film=>({film,disposition:matches.has(film)?'match':'no_match',events:matches.get(film)??[]}));
 const match=entries.filter(entry=>entry.disposition==='match').length;
 return {candidates:candidates.length,noMatch:entries.length-match,match,settled:match===0,entries};
}

// ---- the switch conditions -------------------------------------------------------------------------------------------------------
// PROGRESS READINESS (`ready`): the manifest is settled as of a STABLE listing. Blockers: no complete pass, a listing still open, the latest complete pass being a `baseline` (nothing has re-listed the
// source since the objects were applied) or an unstable one (it still found new, changed or absent keys), an object not yet read or applied, an open exception, an absent key still owed a decision, and
// the legacy removal-link obligations (unassessed until the operator supplies the queue document, open while any candidate has a matching imported Event). A newer ABANDONED pass counts for nothing:
// it is neither evidence nor a blocker of its own for READINESS (the rows it touched are caught by `unread`), but it voids ACCEPTANCE (below). FINAL ACCEPTANCE (`accepted`) is a separate, stricter fact: the latest complete pass is a `final` pass
// that is stable, and the supplied `verifyParity` result is ok and was computed against exactly that pass. Neither runs or authorizes the switch; the final fenced pass is the L3 operation.
export async function switchReadiness(env,{legacyLink,parity,requireClosure=false}={}){
 await requireImportSchema(env);
 const latest=await latestCompletePass(env);
 const pass=latest===null?null:await first(env,"SELECT pass_id,kind,tool_version,new_count,changed_count,absent_count FROM event_import_pass WHERE pass_id=?",latest);
 const count=async(sql,...binds)=>Number((await first(env,sql,...binds)).n);
 const stable=!!pass&&pass.kind!=='baseline'&&Number(pass.new_count)===0&&Number(pass.changed_count)===0&&Number(pass.absent_count)===0;
 const blockers={
  noCompletePass:latest===null,
  openListing:await count("SELECT count(*) AS n FROM event_import_pass WHERE state='listing'"),
  baselineOnly:!!pass&&pass.kind==='baseline',
  passUnstable:!!pass&&pass.kind!=='baseline'&&!stable,
  unread:await count("SELECT count(*) AS n FROM event_import_manifest WHERE state IN ('listed','changed')"),
  held:await count("SELECT count(*) AS n FROM event_import_manifest WHERE state='held'"),
  openExceptions:await count("SELECT count(*) AS n FROM event_import_exception WHERE state='open'"),
  absent:latest===null?0:await count("SELECT count(*) AS n FROM event_import_manifest WHERE last_pass<?",latest),
  legacyLinkUnassessed:legacyLink===undefined,
  legacyLinkOpen:legacyLink===undefined?0:legacyLink.match,
 };
 const ready=latest!==null&&!blockers.openListing&&!blockers.baselineOnly&&!blockers.passUnstable&&!blockers.unread&&!blockers.held&&!blockers.openExceptions&&!blockers.absent&&!blockers.legacyLinkUnassessed&&!blockers.legacyLinkOpen;
 // Acceptance binds to the latest ATTEMPTED pass: an abandoned or still open listing newer than the last complete one (a final attempt that failed before reaching new keys, for instance) voids it
 // until a fresh complete `final` pass and its parity exist.
 const newerAttempt=latest!==null&&await count("SELECT count(*) AS n FROM event_import_pass WHERE pass_id>?",latest)>0;
 // The counts the ACCEPTED parity was computed over (`checked` manifest objects, `order.feed` archive rows) are the baseline the switch binds to; they must equal the rows that exist at this moment, and the same call samples the
 // disposition and exception rows of the accepted state. They are carried in the result, never re-sampled later.
 const live={manifest:await count("SELECT count(*) AS n FROM event_import_manifest"),archive:await count("SELECT count(*) AS n FROM event_record WHERE origin='archive'"),dispositions:await count("SELECT count(*) AS n FROM event_import_disposition"),exceptions:await count("SELECT count(*) AS n FROM event_import_exception")};
 const parityCounts=parity!==undefined&&Number.isInteger(parity.checked)&&Number.isInteger(parity.order?.feed)?{manifest:parity.checked,archive:parity.order.feed}:null;
 const acceptance={newerAttempt,finalPassMissing:!(stable&&pass?.kind==='final'),parityMissing:parity===undefined,parityFailed:parity!==undefined&&parity.ok!==true,parityStale:parity!==undefined&&parity.pass!==latest,
  parityCountsMissing:parity!==undefined&&parityCounts===null,parityCountsMoved:parityCounts!==null&&(parityCounts.manifest!==live.manifest||parityCounts.archive!==live.archive)};
 // ONE carrier read gives the closed/drained state, the closure witness and the pass check, so no two reads can disagree. Executable acceptance (the operator's --readiness, `requireClosure`) fails closed: the carrier must be installed, CLOSED and DRAINED
 // and the final pass must carry the stamp of exactly this closure revision (a stale complete final pass of an earlier closure is never accepted under a later closed and drained state).
 const state=await readAdmissionState(env).catch(()=>null);
 if(requireClosure){
  acceptance.closureMissing=!state||state.closed!==true;
  acceptance.undrained=!state||state.drained!==true;
  acceptance.passClosureMismatch=!state||state.closed!==true||pass?.tool_version!==passStamp('final',state);
 }
 const accepted=ready&&!Object.values(acceptance).some(Boolean);
 // The closure revision this acceptance was computed under (the carrier row's own changed_at and reason, from the same read). The switch refuses a readiness whose witness is not the approved fence. `null` when the carrier is absent, unreadable or open (such a readiness cannot switch).
 const closure=accepted&&state&&state.closed===true?{changedAt:state.changedAt,reason:state.reason}:null;
 return {ready,accepted,latestCompletePass:latest,passKind:pass?.kind??null,blockers,acceptance,...(accepted?{acceptedCounts:{...live},closure}:{})};
}
// ---- the guarded marker switch (H-4) -------------------------------------------------------------------------------------------------
// ONE batch, committed atomically: the commit-time condition binds the switch to the facts that make it safe (the marker still `r2` at generation 0, the temporary write admission CLOSED, ZERO unresolved legacy
// registrations, the accepted latest complete `final` pass still the latest and stable with nothing newer, no open exception, no unread, held or absent object, and the manifest and archive row counts the
// parity was computed against), then the one UPDATE, then the assertion that it changed exactly one row. A false condition aborts the whole batch and the marker stays `r2`. Nothing here authorizes the switch: it
// is the statement the owner-approved L3 window runs under the recorded GO, and it is inert until then.
const switchError=(code,detail)=>Object.assign(new Error(code),{code,...(detail?{detail}:{})});
// Live `seq` continuity (ADR 0240 decision 6): the D1 live counter (the highest of the AUTOINCREMENT counter and the stored rows) must already be at or above the highest `seq` the legacy publication index ever served (`event_publication`,
// the `head.seq` of today's merged reader), otherwise the first live Event after the switch would sit at or below an open tab's watermark and its toast would be missed. The served high-water is DURABLE: the index is insert-only
// (no update or delete trigger path), so it is the higher of its AUTOINCREMENT counter and its stored maximum. The switch REFUSES while the counter is behind; seeding it is the separate, exact, owner-reviewed step of the C2 envelope
// (`seedSeqCounter`, run AFTER the positive drain (H-2/H-2a) and BEFORE H-4 inside the same exact C2 envelope, from a fresh `seqContinuity` read after the drain, never inside the switch batch and never by a synthetic Event).
// H-0 only REPORTS the served high-water: a legacy writer may still publish during H-1/H-2, so the final target is read after the drain, and the seed batch carries a commit-time `served <= target` fence.
const COUNTER="max(coalesce((SELECT seq FROM sqlite_sequence WHERE name='event_record'),0),coalesce((SELECT max(seq) FROM event_record),0))";
// AIR-800: after 0087 drops event_publication the served high-water is 0. SQLite evaluates only the taken CASE arm.
const SERVED="CASE WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_publication') THEN max(coalesce((SELECT seq FROM sqlite_sequence WHERE name='event_publication'),0),coalesce((SELECT max(seq) FROM event_publication),0)) ELSE 0 END";
export const SEQ_CONTINUITY=SERVED+"<="+COUNTER;
// Read-only H-0 report: the legacy served high-water, the D1 record counter and whether the counter is behind.
export async function seqContinuity(env){
 const row=await first(env,"SELECT "+SERVED+" AS served,"+COUNTER+" AS counter");
 const served=Number(row.served),counter=Number(row.counter);
 return {served,counter,behind:served>counter};
}
// The minimal monotonic seed, one guarded batch: only before the switch (marker `r2` generation 0), only upward (a lower target is refused, an existing higher counter is never lowered), the target at or above the served
// high-water and within a sanity bound of it, then a read-back fence that the counter is at the target. It writes only the counter row of `event_record` in sqlite_sequence: no Event, no synthetic publication. Provider
// acceptance of a sqlite_sequence write is NOT proved offline; it is a named live check of the envelope that carries this step.
export const SEQ_SEED_MAX_ABOVE=1000000;
export async function seedSeqCounter(env,{target}={}){
 if(!Number.isSafeInteger(target)||target<1)throw switchError('event_seed_invalid_target');
 const before=await seqContinuity(env);
 if(target<before.served||target>before.served+SEQ_SEED_MAX_ABOVE)throw switchError('event_seed_invalid_target',{served:before.served,target});
 if(target<=before.counter)return {seeded:false,counter:before.counter,served:before.served};
 const authority=await readEventAuthority(env);
 if(eventRoute(authority)!=='legacy'||authority.generation!==0)throw switchError('event_seed_marker_not_r2');
 const statements=[
  fenceStatement(env,{sql:"EXISTS (SELECT 1 FROM event_authority WHERE id=1 AND mode='r2' AND generation=0) AND "+COUNTER+"<? AND "+SERVED+"<=?",params:[target,target]}),
  env.DB.prepare("INSERT INTO sqlite_sequence (name,seq) SELECT 'event_record',? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='event_record')").bind(target),
  env.DB.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='event_record' AND seq<?").bind(target,target),
  fenceStatement(env,{sql:COUNTER+">=?",params:[target]}),
 ];
 try{await env.DB.batch(statements);}
 catch(error){
  const after=await seqContinuity(env).catch(()=>null);
  if(after&&after.counter>=target)return {seeded:true,lostReply:true,counter:after.counter,served:after.served};
  if(FENCE_VIOLATION.test(String(error?.message??error)))throw switchError('event_seed_refused','condition_false');
  throw switchError('event_seed_unavailable');
 }
 const after=await seqContinuity(env);
 if(after.counter<target)throw switchError('event_seed_unavailable','not_read_back');
 return {seeded:true,lostReply:false,counter:after.counter,served:after.served};
}
// ---- the temporary write admission of the C2 window: close (H-2a), abort-open (before H-4) and resume-open (after H-4) ----
// One guarded batch per action, never a raw UPDATE: the commit-time condition asserts the marker mode and generation the action is bound to AND the admission row's previous state, the UPDATE names that previous state,
// and the batch asserts it changed exactly one row. The three actions differ by the marker they are bound to, so a pre-switch abort can never run after the switch and a post-switch resume can never run before it:
//   close        marker r2 generation 0, previous closed=0 -> closed=1   (H-2a; drain is read after it, never assumed)
//   abort-open   marker r2 generation 0, previous closed=1 -> closed=0   (the safe abort before H-4)
//   resume-open  marker d1 generation 1, previous closed=1 -> closed=0   (H-5, only after the marker is `d1`)
// A stale state (the admission is not in the previous state the action expects) is refused with the actual state, never silently accepted and never retried. The read-back reports the state, `changed_at`, the reason and the
// number of unresolved legacy registrations (the drain proof input); a lost reply is recognised by that read-back (state, our `changed_at` and reason) and reported, never re-run.
export const ADMISSION_ACTIONS=Object.freeze({
 'close':{mode:'r2',generation:0,from:0,to:1},
 'abort-open':{mode:'r2',generation:0,from:1,to:0},
 'resume-open':{mode:'d1',generation:1,from:1,to:0},
});
const ADMISSION_REASON=/^[a-z0-9][a-z0-9 ._:-]{0,63}$/;
const ISO24=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// ONE strict SELECT snapshot of the marker, the admission row and the unresolved legacy registrations: a single statement is one consistent read, so a competing transition between reads can never produce a mixed observation.
// Every value must be present and well-formed; a missing row, a null or a malformed value is a typed refusal, never read as open or as zero.
const ADMISSION_SNAPSHOT="SELECT (SELECT mode FROM event_authority WHERE id=1) AS mode,(SELECT generation FROM event_authority WHERE id=1) AS generation,(SELECT switched_at FROM event_authority WHERE id=1) AS switched_at,"
 +"(SELECT count(*) FROM event_write_admission) AS admission_rows,(SELECT closed FROM event_write_admission WHERE id=1) AS closed,(SELECT changed_at FROM event_write_admission WHERE id=1) AS changed_at,"
 +"(SELECT reason FROM event_write_admission WHERE id=1) AS reason,(SELECT count(*) FROM event_write_inflight) AS unresolved";
export async function readAdmissionState(env){
 let row;
 try{row=await first(env,ADMISSION_SNAPSHOT);}catch{throw switchError('event_admission_readback_unavailable');}
 const valid=row&&(row.mode==='r2'||row.mode==='d1')&&Number.isInteger(row.generation)&&(row.generation===0||row.generation===1)&&row.admission_rows===1
  &&(row.closed===0||row.closed===1)&&typeof row.changed_at==='string'&&ISO24.test(row.changed_at)&&(row.reason===null||typeof row.reason==='string')&&Number.isInteger(row.unresolved)&&row.unresolved>=0;
 if(!valid)throw switchError('event_admission_readback_invalid');
 const closed=row.closed===1;
 return {mode:row.mode,generation:row.generation,switchedAt:typeof row.switched_at==='string'?row.switched_at:null,closed,changedAt:row.changed_at,reason:row.reason,unresolved:row.unresolved,drained:closed&&row.unresolved===0};
}
// `expect` is the PRECEDING admission revision the caller was approved against (the row's own changed_at and reason; reason may be null): it is checked before dispatch AND inside the atomic fence, so a delayed
// caller across an open -> close cycle of another window, or an ABA with the same mode/generation and the same boolean, is refused. The row is its own revision witness; there is no token registry.
export async function setWriteAdmission(env,{action,reason,changedAt,expectChangedAt,expectReason}={}){
 const spec=Object.prototype.hasOwnProperty.call(ADMISSION_ACTIONS,action)?ADMISSION_ACTIONS[action]:null;
 if(!spec)throw switchError('event_admission_invalid_action');
 if(typeof reason!=='string'||!ADMISSION_REASON.test(reason)||reason==='none')throw switchError('event_admission_invalid_reason');
 if(typeof changedAt!=='string'||!ISO24.test(changedAt))throw switchError('event_admission_invalid_time');
 if(typeof expectChangedAt!=='string'||!ISO24.test(expectChangedAt))throw switchError('event_admission_invalid_expectation');
 if(expectReason!==null&&(typeof expectReason!=='string'||!ADMISSION_REASON.test(expectReason)))throw switchError('event_admission_invalid_expectation');
 if(!(changedAt>expectChangedAt))throw switchError('event_admission_invalid_time','not_advancing');
 const authority=await readEventAuthority(env);
 if(!authority.admission?.installed)throw switchError('event_admission_not_installed');
 if(authority.mode!==spec.mode||authority.generation!==spec.generation)throw switchError('event_admission_marker_mismatch',{mode:authority.mode,generation:authority.generation,expected:{mode:spec.mode,generation:spec.generation}});
 const before=await readAdmissionState(env);
 if(before.mode!==spec.mode||before.generation!==spec.generation)throw switchError('event_admission_marker_mismatch',{mode:before.mode,generation:before.generation,expected:{mode:spec.mode,generation:spec.generation}});
 if(before.closed!==(spec.from===1)||before.changedAt!==expectChangedAt||before.reason!==expectReason)throw switchError('event_admission_state_mismatch',{closed:before.closed,expectedClosed:spec.from===1,changedAt:before.changedAt,reason:before.reason});
 const PREVIOUS="closed=? AND changed_at=? AND reason IS ?";
 const statements=[
  fenceStatement(env,{sql:"EXISTS (SELECT 1 FROM event_authority WHERE id=1 AND mode=? AND generation=?) AND EXISTS (SELECT 1 FROM event_write_admission WHERE id=1 AND "+PREVIOUS+")",params:[spec.mode,spec.generation,spec.from,expectChangedAt,expectReason]}),
  env.DB.prepare("UPDATE event_write_admission SET closed=?,changed_at=?,reason=? WHERE id=1 AND "+PREVIOUS).bind(spec.to,changedAt,reason,spec.from,expectChangedAt,expectReason),
  fenceStatement(env,{sql:'changes() = 1',params:[]}),
 ];
 const confirmed=snap=>snap.mode===spec.mode&&snap.generation===spec.generation&&snap.closed===(spec.to===1)&&snap.changedAt===changedAt&&snap.reason===reason;
 try{await env.DB.batch(statements);}
 catch(error){
  let after=null;
  try{after=await readAdmissionState(env);}catch{after=null;}
  if(after&&confirmed(after))return {action,applied:true,lostReply:true,closed:after.closed,changedAt:after.changedAt,reason:after.reason,unresolved:after.unresolved,drained:after.drained};
  if(after&&FENCE_VIOLATION.test(String(error?.message??error)))throw switchError('event_admission_refused','condition_false');
  throw switchError('event_admission_unavailable',after?'state_moved':'unconfirmed');
 }
 let after;
 try{after=await readAdmissionState(env);}catch{throw switchError('event_admission_unavailable','not_read_back');}
 if(!confirmed(after))throw switchError('event_admission_unavailable','not_read_back');
 return {action,applied:true,lostReply:false,closed:after.closed,changedAt:after.changedAt,reason:after.reason,unresolved:after.unresolved,drained:after.drained};
}
export const SWITCH_CONDITION="EXISTS (SELECT 1 FROM event_authority WHERE id=1 AND mode='r2' AND generation=0)"
 +" AND EXISTS (SELECT 1 FROM event_write_admission WHERE id=1 AND closed=1 AND changed_at=? AND reason IS ?)"
 +" AND NOT EXISTS (SELECT 1 FROM event_write_inflight)"
 +" AND (SELECT pass_id FROM event_import_pass WHERE state='complete' ORDER BY pass_id DESC LIMIT 1)=?"
 +" AND NOT EXISTS (SELECT 1 FROM event_import_pass WHERE pass_id>?)"
 +" AND EXISTS (SELECT 1 FROM event_import_pass WHERE pass_id=? AND kind='final' AND new_count=0 AND changed_count=0 AND absent_count=0 AND tool_version=?||(SELECT changed_at FROM event_write_admission WHERE id=1))"
 +" AND NOT EXISTS (SELECT 1 FROM event_import_exception WHERE state='open')"
 +" AND NOT EXISTS (SELECT 1 FROM event_import_manifest WHERE state IN ('listed','changed','held') OR last_pass<?)"
 +" AND (SELECT count(*) FROM event_import_manifest)=?"
 +" AND (SELECT count(*) FROM event_record WHERE origin='archive')=?"
 +" AND (SELECT count(*) FROM event_import_disposition)=?"
 +" AND (SELECT count(*) FROM event_import_exception)=?"
 +" AND "+SEQ_CONTINUITY;
// `fence` is the exact closure revision the operator approved ({changedAt, reason}); the switch commits only while the carrier still holds THAT closure, so a reopen/reclose (a different revision) can never be switched under an older approval.
export async function switchAuthority(env,{readiness,switchedAt,fence}={}){
 if(!readiness||readiness.accepted!==true||!Number.isInteger(readiness.latestCompletePass))throw switchError('event_switch_not_accepted');
 if(typeof switchedAt!=='string'||switchedAt.length!==24)throw switchError('event_switch_invalid_time');
 if(!fence||typeof fence.changedAt!=='string'||!ISO24.test(fence.changedAt)||!(fence.reason===null||typeof fence.reason==='string'))throw switchError('event_switch_fence_required');
 const authority=await readEventAuthority(env);
 if(eventRoute(authority)!=='legacy'||authority.generation!==0)throw switchError('event_switch_marker_not_r2');
 if(!authority.admission?.installed||authority.admission.closed!==true)throw switchError('event_switch_admission_open');
 const closure=await readAdmissionState(env);
 if(closure.changedAt!==fence.changedAt||closure.reason!==fence.reason)throw switchError('event_switch_fence_mismatch',{changedAt:closure.changedAt,reason:closure.reason});
 const pass=readiness.latestCompletePass;
 // The counts of the ACCEPTED parity and state, carried by the readiness that accepted them; nothing is sampled here, so a mutation after readiness can never become the accepted baseline.
 const counts=readiness.acceptedCounts;
 if(!counts||!['manifest','archive','dispositions','exceptions'].every(key=>Number.isInteger(counts[key])))throw switchError('event_switch_not_accepted','counts_missing');
 if(!readiness.closure||readiness.closure.changedAt!==fence.changedAt||readiness.closure.reason!==fence.reason)throw switchError('event_switch_fence_mismatch','readiness_closure');
 const continuity=await seqContinuity(env);
 if(continuity.behind)throw switchError('event_switch_seq_behind',{served:continuity.served,counter:continuity.counter});
 const statements=[
  fenceStatement(env,{sql:SWITCH_CONDITION,params:[fence.changedAt,fence.reason,pass,pass,pass,CLOSURE_STAMP,pass,counts.manifest,counts.archive,counts.dispositions,counts.exceptions]}),
  env.DB.prepare("UPDATE event_authority SET mode='d1', generation=1, switched_at=? WHERE id=1 AND mode='r2' AND generation=0").bind(switchedAt),
  fenceStatement(env,{sql:'changes() = 1',params:[]}),
 ];
 // The identity of THIS attempt is the `switched_at` it proposes plus the closure revision it is bound to. A marker at d1 generation 1 proves only that SOME switch landed; it is reported as this attempt's success only when its persisted `switched_at` equals ours AND the carrier still holds the approved closed revision.
 // Any other d1 marker is a positively observed terminal state of unknown attribution (`event_switch_other_winner`), never claimed as this invocation's commit and never re-run.
 const observed=async()=>{
  const marker=await readEventAuthority(env).catch(()=>null);
  if(!marker||!(eventRoute(marker)==='d1'&&marker.generation===1))return {state:'not_switched',marker};
  const closure=await readAdmissionState(env).catch(()=>null);
  const ours=marker.switchedAt===switchedAt&&!!closure&&closure.closed===true&&closure.changedAt===fence.changedAt&&closure.reason===fence.reason;
  return {state:ours?'ours':'other',marker,closure};
 };
 try{await env.DB.batch(statements);}
 catch(error){
  // A lost reply is read back, never re-run.
  const seen=await observed();
  if(seen.state==='ours')return {switched:true,lostReply:true};
  if(seen.state==='other')throw switchError('event_switch_other_winner',{switchedAt:seen.marker.switchedAt??null,attempted:switchedAt,attribution:'unknown'});
  if(FENCE_VIOLATION.test(String(error?.message??error)))throw switchError('event_switch_refused','condition_false');
  throw switchError('event_switch_unavailable');
 }
 const seen=await observed();
 if(seen.state==='other')throw switchError('event_switch_other_winner',{switchedAt:seen.marker.switchedAt??null,attempted:switchedAt,attribution:'unknown'});
 if(seen.state!=='ours')throw switchError('event_switch_unavailable','not_read_back');
 return {switched:true,lostReply:false};
}
export async function manifestCounts(env){
 const states=await rows(env,"SELECT state,count(*) AS n FROM event_import_manifest GROUP BY state ORDER BY state");
 return Object.fromEntries(states.map(row=>[row.state,Number(row.n)]));
}

// ---- 4. parity -------------------------------------------------------------------------------------------------------------------
const storedRef=row=>({role:row.role,ord:Number(row.ord),sourceKind:row.source_kind,sourceRef:row.source_ref,title:row.title??null,year:row.year==null?null:row.year,tmdb:row.tmdb??null,
 rating:row.rating==null?null:Number(row.rating),previousRating:row.previous_rating==null?null:Number(row.previous_rating),ratingObservedAt:row.rating_observed_at??null,explainedBy:row.explained_by??null});
// Compares D1 with the legacy objects, one disposition per manifest object (ADR 0240 H2). Every manifest key must be accounted for (imported, alias or evidence; anything else is `unaccounted`) and
// its object re-read under its listed etag must still carry the digest read at import. Then, per state:
//   imported   the canonical key: registered in event_legacy_key with its etag, the Event is archive origin, its admission `gen` equals the manifest `applied_gen`, the mapped body's digest equals
//              `applied_digest` (same mapping version), the Event reconstructed from D1 equals the legacy body, sort_key and published_at follow the archive rule; a key of a multi-key id also has its
//              exact canonical disposition.
//   alias      a version the owner kept resolvable: its exact `evidence`+alias disposition, the registration, the `applied_gen` of the Event it resolves to and its own `applied_digest`.
//   evidence   a version kept only as evidence: its exact disposition (`evidence_only` for an exception, `evidence` without alias for a conflict) and the object unchanged.
// The archive feed order must equal the ascending legacy key order of the canonical keys; ANY difference (an equal-millisecond tie included) is a hard `feed_order` mismatch, reported with whether it is
// confined to equal-millisecond groups, never repaired, never waived. No archive row may lack a manifest key. -> {ok, pass, checked, mismatches:[{key, kind}], order}. `pass` is the complete pass the
// result was computed against (`switchReadiness` binds acceptance to it). Independent manifest rows may be read concurrently (`concurrency`, default 1, hard cap 16); the If-Match re-read, digest, body,
// D1, disposition and order comparisons stay the same, and mismatches plus canonical keys are assembled in the original legacy-key order.
export const PARITY_CONCURRENCY_MAX=16;
const parityConcurrencyOf=value=>{
 if(value===undefined||value===null)return 1;
 const number=Number(value);
 if(!Number.isInteger(number)||number<1||number>PARITY_CONCURRENCY_MAX)throw fault('parity_concurrency_invalid',{concurrency:value??null});
 return number;
};
export async function verifyParity(env,source,{concurrency}={}){
 await requireImportSchema(env);
 const pass=await latestCompletePass(env);
 const manifest=await rows(env,"SELECT legacy_key,etag,size,state,read_digest,event_id,applied_etag,applied_digest,applied_gen,mapping_version FROM event_import_manifest ORDER BY legacy_key");
 const dispositionRows=await rows(env,"SELECT scope,legacy_key,etag,decision,register_alias FROM event_import_disposition");
 const dispositions=new Map();
 for(const row of dispositionRows)dispositions.set(row.legacy_key+'\n'+row.etag,row);
 const idCount=new Map();
 for(const row of manifest)if(row.event_id)idCount.set(row.event_id,(idCount.get(row.event_id)||0)+1);
 const limit=parityConcurrencyOf(concurrency);
 const slots=new Array(manifest.length);
 const checkRow=async row=>{
  const mismatches=[];
  const mismatch=kind=>mismatches.push({key:row.legacy_key,kind});
  if(!['imported','alias','evidence'].includes(row.state)){mismatches.push({key:row.legacy_key,kind:'unaccounted',state:row.state});return {checked:0,mismatches,canonical:null};}
  const got=await readOnce(source,{legacy_key:row.legacy_key,etag:row.etag,size:row.size});
  if(got.status!==200){mismatch(got.status===404?'gone':'changed_since_import');return {checked:1,mismatches,canonical:null};}
  if(got.digest!==row.read_digest){mismatch('digest_moved');return {checked:1,mismatches,canonical:null};}
  const disposition=dispositions.get(row.legacy_key+'\n'+row.etag);
  if(row.state==='evidence'){
   const lawful=disposition&&((disposition.scope==='exception'&&disposition.decision==='evidence_only')||(disposition.scope==='conflict'&&disposition.decision==='evidence'&&Number(disposition.register_alias)===0));
   if(!lawful)mismatch('evidence_undisposed');
   // Consistent with the disposition: an evidence-only key must not resolve to an Event. An alias issued earlier is permanent, so a registered evidence key is reported, never accepted.
   if(await first(env,"SELECT 1 AS ok FROM event_legacy_key WHERE legacy_key=?",row.legacy_key))mismatch('evidence_registered');
   return {checked:1,mismatches,canonical:null};
  }
  const mapped=mapLegacyObject(row.legacy_key,got.body,{wide:true});
  if(!mapped.ok){mismatch('unmappable_now');return {checked:1,mismatches,canonical:null};}
  if(row.applied_etag!==row.etag||Number(row.mapping_version)!==MAPPING_VERSION)mismatch('applied_stale');
  if(await digestOf(eventBody({...mapped.event}))!==row.applied_digest)mismatch('applied_digest');
  // The registration keeps the etag of the ADMISSION (a lawful revision applied later moves the manifest's applied_etag, never the alias), so only its existence for this Event is compared.
  if(!await first(env,"SELECT 1 AS ok FROM event_legacy_key WHERE legacy_key=? AND event_id=?",row.legacy_key,row.event_id))mismatch(row.state==='alias'?'alias_unregistered':'canonical_unregistered');
  const stored=await readEvent(env,row.event_id);
  if(!stored){mismatch('missing_event');return {checked:1,mismatches,canonical:null};}
  if(stored.row.gen!==row.applied_gen)mismatch('applied_gen');
  if(row.state==='alias'){
   // An alias key is a conflicting version the owner chose to keep resolvable: its body is not the Event's by design, so its disposition, registration and applied facts are what is proven.
   if(!(disposition&&disposition.scope==='conflict'&&disposition.decision==='evidence'&&Number(disposition.register_alias)===1))mismatch('alias_undisposed');
   return {checked:1,mismatches,canonical:null};
  }
  if(idCount.get(row.event_id)>1&&!(disposition&&disposition.scope==='conflict'&&disposition.decision==='canonical'))mismatch('canonical_undisposed');
  const d1Event={id:stored.row.id,type:stored.row.type,occurredAt:stored.row.occurred_at,details:JSON.parse(stored.row.details),refs:stored.refs.map(storedRef),sources:stored.sources.map(source=>({kind:source.kind,ord:Number(source.ord),ref:source.ref}))};
  if(stored.row.origin!=='archive')mismatch('not_archive');
  // The reconstructed legacy body of the D1 Event equals the stored object, except the revision a lawful mutation applied (the legacy body is then compared to the CURRENT revision).
  if(canonicalLegacy(reconstructLegacy(d1Event))!==canonicalLegacy(reconstructLegacy(mapped.event)))mismatch('body_difference');
  if(stored.row.sort_key!==archiveSortKey(stored.row.id,stored.row.occurred_at))mismatch('sort_key');
  if(stored.row.published_at!==stored.row.occurred_at)mismatch('published_at');
  return {checked:1,mismatches,canonical:row.legacy_key};
 };
 let cursor=0,stopped=null;
 const worker=async()=>{
  while(!stopped){
   const index=cursor++;
   if(index>=manifest.length)return;
   try{slots[index]=await checkRow(manifest[index]);}
   catch(error){stopped=error;throw error;}
  }
 };
 if(manifest.length)await Promise.all(Array.from({length:Math.min(limit,manifest.length)},()=>worker()));
 const mismatches=[];
 let checked=0;
 const canonicalKeys=[];
 for(const slot of slots){
  if(!slot)throw stopped||fault('parity_incomplete');
  checked+=slot.checked;
  mismatches.push(...slot.mismatches);
  if(slot.canonical)canonicalKeys.push(slot.canonical);
 }
 // Order: the archive feed (sort_key ascending) lists the same ids as the canonical legacy keys in key order. A difference is reported, never repaired.
 const feed=(await rows(env,"SELECT id FROM event_record WHERE origin='archive' ORDER BY sort_key")).map(row=>row.id);
 const legacy=canonicalKeys.map(key=>parseLegacyKey(key).id);
 const orderMatches=feed.length===legacy.length&&feed.every((id,index)=>id===legacy[index]);
 let tieOnly=false;
 if(!orderMatches&&feed.length===legacy.length){
  // Informational detail of the difference, not a waiver: is every misplaced id inside its own equal-millisecond group (the id-versus-`<id>.json` tie edge)?
  const byTime=new Map();
  canonicalKeys.forEach((key,index)=>{const ms=parseLegacyKey(key).ms;if(!byTime.has(ms))byTime.set(ms,[]);byTime.get(ms).push(legacy[index]);});
  let at=0;tieOnly=true;
  for(const [,ids] of [...byTime.entries()].sort((a,b)=>a[0]-b[0])){
   const slice=feed.slice(at,at+ids.length);at+=ids.length;
   if([...slice].sort().join('\n')!==[...ids].sort().join('\n'))tieOnly=false;
  }
 }
 if(!orderMatches)mismatches.push({key:null,kind:'feed_order',feed:feed.length,legacy:legacy.length,tieOnly,firstDifference:feed.findIndex((id,index)=>id!==legacy[index])});
 const orphans=Number((await first(env,"SELECT count(*) AS n FROM event_record e WHERE e.origin='archive' AND NOT EXISTS (SELECT 1 FROM event_import_manifest m WHERE m.event_id=e.id AND m.state IN ('imported','alias'))")).n);
 if(orphans)mismatches.push({key:null,kind:'archive_without_manifest',count:orphans});
 return {ok:!mismatches.length,pass,checked,mismatches,order:{feed:feed.length,legacy:legacy.length,matches:orderMatches,tieOnly}};
}

// ---- the offline corpus measurement ----------------------------------------------------------------------------------------------
// No database: lists and reads a source, maps every object with the real mapper and reports the measured normalized sizes, refs, sources, normalizations and exceptions. Used by the
// CLI `map` command and the proofs; it writes nothing anywhere.
export async function measureCorpus(source,{maxPages=Infinity}={}){
 const report={objects:0,bytes:0,mapped:0,exceptions:{},types:{},normalized:{},stats:{maxRefs:0,maxSources:0,maxDetailsBytes:0,maxFieldBytes:0},idsByKeys:{},gone:0,changed:0};
 let cursor=null,previous=null;
 for(let pages=0;pages<maxPages;pages++){
  const page=await source.list({cursor});
  for(const object of page.objects){
   if(previous!==null&&object.key<=previous)throw fault('listing_order',{key:object.key});
   previous=object.key;
   report.objects++;
   const got=await readOnce(source,{legacy_key:object.key,etag:object.etag,size:object.size});
   if(got.status===404){report.gone++;continue;}
   if(got.status!==200){report.changed++;continue;}
   report.bytes+=got.body.length;
   const parsed=parseLegacyKey(object.key);
   if(parsed.ok)(report.idsByKeys[parsed.id]=report.idsByKeys[parsed.id]||[]).push(object.key);
   const mapped=mapLegacyObject(object.key,got.body,{wide:true});
   if(!mapped.ok){report.exceptions[mapped.code]=(report.exceptions[mapped.code]||0)+1;continue;}
   report.mapped++;
   report.types[mapped.event.type]=(report.types[mapped.event.type]||0)+1;
   for(const name of mapped.normalized)report.normalized[name]=(report.normalized[name]||0)+1;
   report.stats.maxRefs=Math.max(report.stats.maxRefs,mapped.stats.refs);report.stats.maxSources=Math.max(report.stats.maxSources,mapped.stats.sources);
   report.stats.maxDetailsBytes=Math.max(report.stats.maxDetailsBytes,mapped.stats.detailsBytes);report.stats.maxFieldBytes=Math.max(report.stats.maxFieldBytes,mapped.stats.fieldBytes);
  }
  cursor=page.next;
  if(cursor===null)break;
 }
 const multi=Object.entries(report.idsByKeys).filter(([,keys])=>keys.length>1);
 report.logicalIds=Object.keys(report.idsByKeys).length;
 report.multiKeyIds=multi.length;
 delete report.idsByKeys;
 report.limits={INLINE_MAX_REFS,INLINE_MAX_SOURCES,INLINE_MAX_DETAILS_BYTES,FIELD_BYTES,REFS_PER_STATEMENT,PHASE_RANK:Object.keys(PHASE_RANK)};
 return report;
}
export {FENCE_VIOLATION,WRITE_CODES};
