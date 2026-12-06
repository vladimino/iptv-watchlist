// AIR-793 / ADR 0240 decision 8 (H1 and H2), follow-up 5. The manifest-driven history import of `events/items/` into the archive rows of migration 0059, over the manifest
// schema of the staged, unnumbered migrations/staged/event-history-import.sql. INERT AND OFFLINE: nothing in the Worker imports this module, no route, Task, flag or cron reaches it, and it runs only where an operator hands it a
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
import {PHASE_RANK,INLINE_MAX_REFS,INLINE_MAX_SOURCES,INLINE_MAX_DETAILS_BYTES,FIELD_BYTES,REFS_PER_STATEMENT,archiveSortKey,digestOf,eventBody,eventOccurredAt,publishEvent,readEvent,validateEvent} from './event-record-store.js';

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
export function mapLegacyObject(key,bytes){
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
 try{checked=validateEvent(event);}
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
 const body={...event.details,id:event.id,type:event.type,at:event.occurredAt};
 const byRole=new Map();
 for(const ref of [...event.refs].sort((a,b)=>a.role<b.role?-1:a.role>b.role?1:a.ord-b.ord)){
  if(!byRole.has(ref.role))byRole.set(ref.role,[]);
  byRole.get(ref.role).push(ref);
 }
 const film=ref=>{
  const out={id:ref.sourceRef,title:ref.title??null,year:ref.year??null};
  for(const key of ['tmdb','rating','ratingObservedAt','previousRating'])if(ref[key]!=null)out[key]=ref[key];
  if(ref.explainedBy!=null)out.explainedBy=typeof ref.explainedBy==='string'?JSON.parse(ref.explainedBy):ref.explainedBy;
  return out;
 };
 if(event.type==='watchlist'){
  for(const role of WATCHLIST_ROLES)if(byRole.has(role))body[role]=byRole.get(role).map(film);
 }else if(event.type==='ratings'&&isObject(body.details)){
  const groups={};
  for(const role of RATINGS_ROLES)if(byRole.has(role))groups[role]=byRole.get(role).map(ref=>{const out=film(ref);if(out.previousRating!==undefined){out.from=out.previousRating;delete out.previousRating;}return out;});
  body.details={...body.details,...groups};
 }else if((event.type==='started'||event.type==='unstarted')&&byRole.has('film')){
  const {id,title,year,tmdb}=film(byRole.get('film')[0]);
  body.film={id,title,year,...(tmdb!==undefined?{tmdb}:{})};
 }
 return body;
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
export async function listingPass(env,source,{kind='baseline',clock=nowIso,maxPages=Infinity}={}){
 await importAuthority(env);
 await requireImportSchema(env);
 let pass=await first(env,"SELECT * FROM event_import_pass WHERE state='listing' ORDER BY pass_id DESC LIMIT 1");
 if(pass&&(pass.tool_version!==TOOL_VERSION||pass.kind!==kind)){
  await env.DB.prepare("UPDATE event_import_pass SET state='abandoned', cursor=NULL WHERE pass_id=? AND state='listing'").bind(pass.pass_id).run();
  pass=null;
 }
 if(!pass){
  await env.DB.prepare("INSERT INTO event_import_pass (kind,state,tool_version,started_at) VALUES (?,'listing',?,?)").bind(kind,TOOL_VERSION,clock()).run();
  pass=await first(env,"SELECT * FROM event_import_pass WHERE state='listing' ORDER BY pass_id DESC LIMIT 1");
 }
 const passId=Number(pass.pass_id);
 let cursor=pass.cursor??null;
 let previous=cursor===null?null:(await first(env,"SELECT max(legacy_key) AS key FROM event_import_manifest WHERE last_pass=?",passId))?.key??null;
 const abandon=async()=>{try{await env.DB.prepare("UPDATE event_import_pass SET state='abandoned', cursor=NULL WHERE pass_id=? AND state='listing'").bind(passId).run();}catch{}};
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
   await env.DB.batch(statements);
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
// -> {read, held, exceptions, gone, changed, remaining}. Resumable: it takes `listed`/`changed` rows in key order.
export async function readPass(env,source,{limit=Infinity,clock=nowIso}={}){
 await importAuthority(env);
 await requireImportSchema(env);
 const latest=await latestCompletePass(env);
 if(latest===null)throw fault('read_needs_complete_pass');
 const report={read:0,held:0,exceptions:0,gone:[],changed:[],remaining:0,normalized:{},stats:{maxRefs:0,maxSources:0,maxDetailsBytes:0,maxFieldBytes:0}};
 const pending=await rows(env,"SELECT legacy_key,etag,size,state FROM event_import_manifest WHERE state='listed' ORDER BY legacy_key LIMIT ?",Number.isFinite(limit)?limit:1000000);
 const pendingChanged=await rows(env,"SELECT legacy_key,etag,size,state FROM event_import_manifest WHERE state='changed' ORDER BY legacy_key LIMIT ?",Number.isFinite(limit)?limit:1000000);
 let count=0;
 for(const row of [...pendingChanged,...pending]){
  if(count>=limit)break;
  count++;
  const got=await readOnce(source,row);
  if(got.status===404){report.gone.push(row.legacy_key);continue;}
  if(got.status===412){report.changed.push(row.legacy_key);continue;}
  report.read++;
  const mapped=mapLegacyObject(row.legacy_key,got.body);
  const bind=[got.etag,got.digest,got.body.length,row.legacy_key,row.etag];
  const statements=[env.DB.prepare(SUPERSEDE).bind(row.legacy_key,row.etag)];
  if(mapped.ok){
   statements.push(env.DB.prepare("UPDATE event_import_manifest SET state='held', read_etag=?, read_digest=?, read_size=? WHERE legacy_key=? AND etag=?").bind(...bind));
   statements.push(env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind());
   report.held++;
   for(const name of mapped.normalized)report.normalized[name]=(report.normalized[name]||0)+1;
   report.stats.maxRefs=Math.max(report.stats.maxRefs,mapped.stats.refs);report.stats.maxSources=Math.max(report.stats.maxSources,mapped.stats.sources);
   report.stats.maxDetailsBytes=Math.max(report.stats.maxDetailsBytes,mapped.stats.detailsBytes);report.stats.maxFieldBytes=Math.max(report.stats.maxFieldBytes,mapped.stats.fieldBytes);
  }else{
   statements.push(env.DB.prepare("UPDATE event_import_manifest SET state='exception', read_etag=?, read_digest=?, read_size=? WHERE legacy_key=? AND etag=?").bind(...bind));
   statements.push(env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind());
   statements.push(env.DB.prepare("INSERT OR IGNORE INTO event_import_exception (legacy_key,etag,code,evidence,raised_pass) VALUES (?,?,?,?,?)")
    .bind(row.legacy_key,row.etag,mapped.code,JSON.stringify({...mapped.evidence,digest:got.digest,size:got.body.length}),latest));
   report.exceptions++;
  }
  await env.DB.batch(statements);
 }
 report.remaining=Number((await first(env,"SELECT count(*) AS n FROM event_import_manifest WHERE state IN ('listed','changed')")).n);
 return report;
}

// ---- 3. the apply pass -----------------------------------------------------------------------------------------------------------
const STATE_OF={published:'imported',replayed:'imported',settled:'imported',mutated:'imported'};
// applied_gen is read from the Event row itself (the admission digest never changes, also after a lawful revision); applied_digest is the digest of the mapped body this key applied.
const MANIFEST_APPLY="UPDATE event_import_manifest SET state=?, applied_etag=?, applied_digest=?, applied_gen=(SELECT gen FROM event_record WHERE id=?), mapping_version=? WHERE legacy_key=? AND etag=? AND read_etag=? AND read_digest=? AND state IN ('held','imported','alias')";
function evidenceOf(mapped,got){return {digest:got.digest,size:got.body.length,type:mapped.event.type,refs:mapped.stats.refs,detailsBytes:mapped.stats.detailsBytes};}
async function exceptionFor(env,row,code,evidence,passId){
 await env.DB.batch([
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
// -> {imported, aliased, evidence, exceptions, skipped:[{key,reason}], pending}
export async function applyPass(env,source,{limit=Infinity,clock=nowIso}={}){
 const authority=await importAuthority(env);
 await requireImportSchema(env);
 const latest=await latestCompletePass(env);
 if(latest===null)throw fault('apply_needs_complete_pass');
 const report={imported:0,aliased:0,evidence:0,exceptions:0,skipped:[],outcomes:{},pending:0};
 const held=await rows(env,"SELECT legacy_key,etag,size,uploaded_at,event_id,read_etag,read_digest,read_size,state FROM event_import_manifest WHERE state='held' ORDER BY legacy_key LIMIT ?",Number.isFinite(limit)?limit:1000000);
 const done=new Set();
 for(const row of held){
  if(done.has(row.legacy_key))continue;
  const siblings=row.event_id?await rows(env,"SELECT legacy_key,etag,size,uploaded_at,event_id,read_etag,read_digest,read_size,state,applied_digest FROM event_import_manifest WHERE event_id=? ORDER BY legacy_key",row.event_id):[row];
  if(siblings.length>1){await applyGroup(env,source,authority,siblings,report,latest,done);continue;}
  done.add(row.legacy_key);
  await applyOne(env,source,authority,row,report,latest);
 }
 report.pending=Number((await first(env,"SELECT count(*) AS n FROM event_import_manifest WHERE state IN ('listed','changed','held')")).n);
 return report;
}
async function applyOne(env,source,authority,row,report,passId){
 const got=await fetchBound(source,row);
 if(got.skip){report.skipped.push({key:row.legacy_key,reason:got.digestMoved?'digest_moved':got.skip===404?'gone':'changed'});return null;}
 const mapped=mapLegacyObject(row.legacy_key,got.body);
 if(!mapped.ok){await exceptionFor(env,row,mapped.code,{...mapped.evidence,digest:got.digest,size:got.body.length},passId);report.exceptions++;return null;}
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
   await exceptionFor(env,row,code==='event_identity_conflict'?'unclassified_change':code==='event_inline_bound_exceeded'?'inline_bound_exceeded':'invalid_event',{...evidenceOf(mapped,got),refused:code},passId),report.exceptions++;
  else throw error;
  return null;
 }
}
// Several keys name one id. Two keys of one id cannot carry the same mapped body (the key encodes `at`, and `at` is part of the body), so every such group is a conflict: an owner
// disposition bound to every EXACT etag decides which key is the Event (`canonical`) and what each other key is (`evidence`, optionally registered as an alias); without one every
// key is a `conflict_multi_key` exception and nothing is imported. Nothing here chooses a canonical key.
async function applyGroup(env,source,authority,siblings,report,passId,done){
 const keys=siblings.map(sibling=>sibling.legacy_key);
 for(const key of keys)done.add(key);
 const heldRows=siblings.filter(sibling=>sibling.state==='held');
 const dispositions=new Map((await rows(env,"SELECT legacy_key,etag,decision,register_alias FROM event_import_disposition WHERE scope='conflict' AND legacy_key IN ("+keys.map(()=>'?').join(',')+")",...keys)).map(row=>[row.legacy_key+'\n'+row.etag,row]));
 const mappedBy=new Map();
 for(const row of heldRows){
  const got=await fetchBound(source,row);
  if(got.skip){report.skipped.push({key:row.legacy_key,reason:got.digestMoved?'digest_moved':'changed'});return;}
  const mapped=mapLegacyObject(row.legacy_key,got.body);
  if(!mapped.ok){await exceptionFor(env,row,mapped.code,{...mapped.evidence,digest:got.digest},passId);report.exceptions++;return;}
  mappedBy.set(row.legacy_key,{got,mapped,digest:await digestOf(eventBody({...mapped.event}))});
 }
 const decisionOf=row=>dispositions.get(row.legacy_key+'\n'+row.etag);
 const canonical=heldRows.filter(row=>decisionOf(row)?.decision==='canonical');
 const decided=heldRows.length>0&&heldRows.every(row=>decisionOf(row))&&canonical.length===1;
 if(!decided){
  for(const row of heldRows){
   const siblingsEvidence=siblings.filter(sibling=>sibling.legacy_key!==row.legacy_key).map(sibling=>({key:sibling.legacy_key,etag:sibling.etag,digest:sibling.read_digest??null,state:sibling.state}));
   await exceptionFor(env,row,'conflict_multi_key',{digest:row.read_digest,siblings:siblingsEvidence,differing:diffFields(row,mappedBy,siblings),decided:heldRows.filter(item=>decisionOf(item)).length,canonical:canonical.length},passId);
   report.exceptions++;
  }
  return;
 }
 const outcome=await applyOne(env,source,authority,canonical[0],report,passId);
 if(!outcome)return;
 for(const row of heldRows){
  if(row===canonical[0])continue;
  const decision=decisionOf(row),alias=Number(decision.register_alias)===1,item=mappedBy.get(row.legacy_key);
  // The evidence key and (only when the owner said so, explicitly) its alias commit together, under the legacy fence. An alias row carries what was applied through it.
  const statements=[fenceStatement(env,legacyBatchCondition(authority))];
  if(alias){
   statements.push(env.DB.prepare(MANIFEST_APPLY).bind('alias',row.etag,item.digest,row.event_id,MAPPING_VERSION,row.legacy_key,row.etag,row.read_etag,row.read_digest),
    env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind(),
    env.DB.prepare("INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (?,?,?,?)").bind(row.legacy_key,row.event_id,row.etag,row.uploaded_at??null));
   report.aliased++;
  }else{
   statements.push(env.DB.prepare("UPDATE event_import_manifest SET state='evidence' WHERE legacy_key=? AND etag=? AND state='held'").bind(row.legacy_key,row.etag),env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind());
   report.evidence++;
  }
  await env.DB.batch(statements);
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
 await requireImportSchema(env);
 const exists=await first(env,"SELECT 1 AS ok FROM event_import_manifest WHERE legacy_key=? AND etag=?",legacyKey,etag);
 if(!exists)throw fault('disposition_unknown_version');
 await env.DB.prepare("INSERT INTO event_import_disposition (scope,legacy_key,etag,decision,register_alias,approval_source,decided_at) VALUES (?,?,?,?,?,?,?)")
  .bind(scope,legacyKey,etag,decision,registerAlias?1:0,approvalSource,clock()).run();
}
// Exceptions that carry an `evidence_only` disposition for exactly their key and version move to `evidence` (the object stays in R2 as the evidence of record; no Event is made).
export async function applyExceptionDispositions(env,{clock=nowIso}={}){
 await requireImportSchema(env);
 const open=await rows(env,"SELECT x.exception_id,x.legacy_key,x.etag FROM event_import_exception x JOIN event_import_disposition d ON d.legacy_key=x.legacy_key AND d.etag=x.etag AND d.scope='exception' WHERE x.state='open' ORDER BY x.exception_id");
 let resolved=0;
 for(const item of open){
  await env.DB.batch([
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
// What stops the switch (H2): a pass that is not complete, an object not yet read or applied, an open exception, an absent key still owed a decision, and the legacy removal-link
// obligations (unassessed until the operator supplies the queue document, open while any candidate has a matching imported Event). Read-only.
export async function switchReadiness(env,{legacyLink}={}){
 await requireImportSchema(env);
 const latest=await latestCompletePass(env);
 const count=async(sql,...binds)=>Number((await first(env,sql,...binds)).n);
 const blockers={
  noCompletePass:latest===null,
  openListing:await count("SELECT count(*) AS n FROM event_import_pass WHERE state='listing'"),
  unread:await count("SELECT count(*) AS n FROM event_import_manifest WHERE state IN ('listed','changed')"),
  held:await count("SELECT count(*) AS n FROM event_import_manifest WHERE state='held'"),
  openExceptions:await count("SELECT count(*) AS n FROM event_import_exception WHERE state='open'"),
  absent:latest===null?0:await count("SELECT count(*) AS n FROM event_import_manifest WHERE last_pass<?",latest),
  legacyLinkUnassessed:legacyLink===undefined,
  legacyLinkOpen:legacyLink===undefined?0:legacyLink.match,
 };
 const ready=latest!==null&&!blockers.openListing&&!blockers.unread&&!blockers.held&&!blockers.openExceptions&&!blockers.absent&&!blockers.legacyLinkUnassessed&&!blockers.legacyLinkOpen;
 return {ready,latestCompletePass:latest,blockers};
}
export async function manifestCounts(env){
 const states=await rows(env,"SELECT state,count(*) AS n FROM event_import_manifest GROUP BY state ORDER BY state");
 return Object.fromEntries(states.map(row=>[row.state,Number(row.n)]));
}

// ---- 4. parity -------------------------------------------------------------------------------------------------------------------
const storedRef=row=>({role:row.role,ord:Number(row.ord),sourceKind:row.source_kind,sourceRef:row.source_ref,title:row.title??null,year:row.year==null?null:row.year,tmdb:row.tmdb??null,
 rating:row.rating==null?null:Number(row.rating),previousRating:row.previous_rating==null?null:Number(row.previous_rating),ratingObservedAt:row.rating_observed_at??null,explainedBy:row.explained_by??null});
// Compares D1 with the legacy objects: for every imported key, the legacy body re-read and the Event reconstructed from D1 must be the same object; the archive feed order must equal
// the ascending legacy key order of the canonical keys; no archive row may lack a manifest key and no imported key a row. -> {ok, checked, mismatches:[{key, kind}], order}
export async function verifyParity(env,source){
 await requireImportSchema(env);
 const imported=await rows(env,"SELECT legacy_key,etag,read_digest,event_id,applied_gen,state FROM event_import_manifest WHERE state IN ('imported','alias') ORDER BY legacy_key");
 const mismatches=[];
 let checked=0;
 const canonicalKeys=[];
 for(const row of imported){
  checked++;
  const got=await readOnce(source,{legacy_key:row.legacy_key,etag:row.etag,size:(await first(env,"SELECT size FROM event_import_manifest WHERE legacy_key=?",row.legacy_key)).size});
  if(got.status!==200){mismatches.push({key:row.legacy_key,kind:got.status===404?'gone':'changed_since_import'});continue;}
  if(got.digest!==row.read_digest){mismatches.push({key:row.legacy_key,kind:'digest_moved'});continue;}
  const mapped=mapLegacyObject(row.legacy_key,got.body);
  if(!mapped.ok){mismatches.push({key:row.legacy_key,kind:'unmappable_now'});continue;}
  if(row.state==='alias'){
   // An alias key is a conflicting version the owner chose to keep resolvable: its body is not the Event's by design, so only the registration is proven.
   if(!await first(env,"SELECT 1 AS ok FROM event_legacy_key WHERE legacy_key=? AND event_id=?",row.legacy_key,row.event_id))mismatches.push({key:row.legacy_key,kind:'alias_unregistered'});
   continue;
  }
  const stored=await readEvent(env,row.event_id);
  if(!stored){mismatches.push({key:row.legacy_key,kind:'missing_event'});continue;}
  const d1Event={id:stored.row.id,type:stored.row.type,occurredAt:stored.row.occurred_at,details:JSON.parse(stored.row.details),refs:stored.refs.map(storedRef),sources:stored.sources.map(source=>({kind:source.kind,ord:Number(source.ord),ref:source.ref}))};
  if(stored.row.origin!=='archive')mismatches.push({key:row.legacy_key,kind:'not_archive'});
  canonicalKeys.push(row.legacy_key);
  // The reconstructed legacy body of the D1 Event equals the stored object, except the revision a lawful mutation applied (the legacy body is then compared to the CURRENT revision).
  if(canonicalLegacy(reconstructLegacy(d1Event))!==canonicalLegacy(reconstructLegacy(mapped.event)))mismatches.push({key:row.legacy_key,kind:'body_difference'});
  if(stored.row.sort_key!==archiveSortKey(stored.row.id,stored.row.occurred_at))mismatches.push({key:row.legacy_key,kind:'sort_key'});
  if(stored.row.published_at!==stored.row.occurred_at)mismatches.push({key:row.legacy_key,kind:'published_at'});
 }
 // Order: the archive feed (sort_key ascending) lists the same ids as the canonical legacy keys in key order. A difference is reported, never repaired.
 const feed=(await rows(env,"SELECT id FROM event_record WHERE origin='archive' ORDER BY sort_key")).map(row=>row.id);
 const legacy=canonicalKeys.map(key=>parseLegacyKey(key).id);
 const orderMatches=feed.length===legacy.length&&feed.every((id,index)=>id===legacy[index]);
 // A difference confined to Events of the SAME millisecond is the documented tie edge (the archive tie is the id, the legacy tie is `<id>.json`, so an id that is another id plus a
 // character below `.` sorts differently): reported as informational `tieOrder`, never repaired. Any other difference is a hard `feed_order` mismatch.
 const timeOf=key=>parseLegacyKey(key).ms;
 const legacyMs=canonicalKeys.map(timeOf);
 const sameGroups=feed.length===legacy.length&&(()=>{
  const byTime=new Map();
  canonicalKeys.forEach((key,index)=>{const ms=legacyMs[index];if(!byTime.has(ms))byTime.set(ms,[]);byTime.get(ms).push(legacy[index]);});
  let at=0;
  for(const [ms,ids] of [...byTime.entries()].sort((a,b)=>a[0]-b[0])){
   const slice=feed.slice(at,at+ids.length);at+=ids.length;
   if([...slice].sort().join('\n')!==[...ids].sort().join('\n'))return false;
  }
  return true;
 })();
 const tieOrder=!orderMatches&&sameGroups?feed.map((id,index)=>id!==legacy[index]?index:-1).filter(index=>index>=0).length:0;
 if(!orderMatches&&!sameGroups)mismatches.push({key:null,kind:'feed_order',feed:feed.length,legacy:legacy.length,firstDifference:feed.findIndex((id,index)=>id!==legacy[index])});
 const orphans=Number((await first(env,"SELECT count(*) AS n FROM event_record e WHERE e.origin='archive' AND NOT EXISTS (SELECT 1 FROM event_import_manifest m WHERE m.event_id=e.id AND m.state IN ('imported','alias'))")).n);
 if(orphans)mismatches.push({key:null,kind:'archive_without_manifest',count:orphans});
 return {ok:!mismatches.length,checked,mismatches,order:{feed:feed.length,legacy:legacy.length,matches:orderMatches,tieOrder}};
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
   const mapped=mapLegacyObject(object.key,got.body);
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
