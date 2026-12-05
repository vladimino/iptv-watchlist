// AIR-776 / ADR 0240. The shared D1 Event publisher over migration 0059 (event_record, event_ref, event_legacy_key). INERT: no producer,
// reader or route calls it yet, and the legacy R2 / event_publication paths (src/event-publication.js) are untouched. An absent schema
// (version below 59) is a proven absence; anything partial or unreadable is a fault, never "absent".
//
// Contract (ADR 0240 decisions 1 to 4 and 7):
//  - publishEvent() returns one of: `published` (first visibility: new seq, published_at, announcement), `replayed` (the same admission
//    body `gen`, or the current revision `rev_digest`: nothing written, no new seq), `mutated` (a legitimate lifecycle mutation of the
//    closed per-type table: `rev` + 1, no new seq / published_at / announcement) or `settled` (a stale outcome the row already passed).
//    Anything else on an existing id throws `event_identity_conflict` and commits nothing.
//  - Inline path only: the parent, its child rows and the alias key are ONE db.batch (atomic; a conflict aborts all of it). An Event
//    above the inline bound is REFUSED before any write (`event_inline_bound_exceeded`): nothing is truncated, staged or lost. The sealed
//    generation staging protocol of decision 7 is deferred (docs/reference/domain/events.md, "Inline bound and the deferred exceptional path").
//  - Same-D1 witness acknowledgement: pass prepared statements in `witness`; they join the same batch, so visibility and the witness marker
//    cannot disagree (a replay re-runs them, which acknowledges a lost reply). An external witness uses the returned `visible` result and
//    its own idempotent acknowledgement; no cross-store atomicity is claimed.
//  - No GET path calls this module. It writes only through publishEvent().
export const EVENT_RECORD_SCHEMA_VERSION=59;
export const EVENT_RECORD_TABLES=Object.freeze(['event_record','event_ref','event_legacy_key']);
export const EVENT_RECORD_INDEXES=Object.freeze(['event_record_type_feed','event_record_live_seq','event_ref_by_film']);
export const EVENT_RECORD_TRIGGERS=Object.freeze([
 'event_record_insert_guard','event_record_update_guard','event_record_no_delete','event_ref_insert_guard','event_ref_update_guard',
 'event_ref_no_delete','event_legacy_key_insert_guard','event_legacy_key_no_update','event_legacy_key_no_delete',
]);
// Transport bounds, NOT product caps (ADR 0240 decision 7). An Event above them is refused whole, never shortened. 7 child rows of 13
// bound parameters make one statement (91 of the 100 D1 allows). 1,000 child rows is 143 statements in one batch (one query for the
// 1,000-queries-per-invocation limit) and five times the largest capped legacy Event (two roles of FILM_CAP 100). The details bound is
// conservative until a D1 bound-parameter size proof exists (a statement is limited to 100,000 bytes; a value to 2,000,000).
export const INLINE_MAX_REFS=1000;
export const INLINE_MAX_DETAILS_BYTES=90000;
export const REFS_PER_STATEMENT=7;
export const PHASE_RANK=Object.freeze({report_failed:0,provisional:1,final:2});
const ROLES=new Set(['added','removed','film']);
const SOURCE_KINDS=new Set(['letterboxd','tmdb','film_id','other']);

function fault(code){const error=new Error(code);error.code=code;return error;}

// ---- Schema probe ---------------------------------------------------------------------------------------------------------
const RESERVED=[...EVENT_RECORD_TABLES,...EVENT_RECORD_INDEXES,...EVENT_RECORD_TRIGGERS];
const PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,"
 +"(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +"(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+RESERVED.map(name=>"'"+name+"'").join(',')+")) AS reserved,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ("+EVENT_RECORD_TABLES.map(name=>"'"+name+"'").join(',')+")) AS tables,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ("+EVENT_RECORD_INDEXES.map(name=>"'"+name+"'").join(',')+")) AS indexes,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ("+EVENT_RECORD_TRIGGERS.map(name=>"'"+name+"'").join(',')+")) AS triggers,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ("+EVENT_RECORD_TRIGGERS.map(name=>"'"+name+"'").join(',')+") AND tbl_name=CASE WHEN name LIKE 'event_ref%' THEN 'event_ref' WHEN name LIKE 'event_legacy_key%' THEN 'event_legacy_key' ELSE 'event_record' END) AS triggers_on_table,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='event_record') AS record_sql";
export function eventRecordSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(Number(row.contract_rows)!==1||row.version_type!=='integer'||!Number.isInteger(Number(row.version)))return 'invalid';
 const version=Number(row.version),reserved=Number(row.reserved);
 if(version<EVENT_RECORD_SCHEMA_VERSION)return reserved===0?'absent':'invalid';
 if(reserved!==RESERVED.length||Number(row.tables)!==EVENT_RECORD_TABLES.length||Number(row.indexes)!==EVENT_RECORD_INDEXES.length)return 'invalid';
 if(Number(row.triggers)!==EVENT_RECORD_TRIGGERS.length||Number(row.triggers_on_table)!==EVENT_RECORD_TRIGGERS.length)return 'invalid';
 const sql=String(row.record_sql??'').replace(/\s+/g,' ');
 if(!sql.includes('seq INTEGER PRIMARY KEY AUTOINCREMENT')||!sql.includes('sort_key TEXT NOT NULL UNIQUE')||!sql.includes("origin IN ('live', 'archive')"))return 'invalid';
 return 'active';
}
export async function readEventRecordSchema(env){
 let row;
 try{row=await env.DB.prepare(PROBE_SQL).first();}catch{throw fault('event_record_schema_unreadable');}
 const verdict=eventRecordSchemaVerdict(row);
 if(verdict==='invalid')throw fault('event_record_schema_invalid');
 return verdict;
}

// ---- Normalisation and digests --------------------------------------------------------------------------------------------
// occurred_at is the 24-character millisecond UTC form; seconds-only UTC is padded with .000; anything else is refused.
export function eventOccurredAt(value){
 const text=String(value??'');
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text)&&Number.isFinite(Date.parse(text)))return text;
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text)&&Number.isFinite(Date.parse(text)))return text.slice(0,19)+'.000Z';
 return null;
}
// The legacy key of an Event, derived from `at` and `id` (ADR 0240 decision 8: the first D1 publication registers it as an alias).
export function legacyKeyOf(id,occurredAt){
 const at=Date.parse(eventOccurredAt(occurredAt));
 if(!Number.isFinite(at))return null;
 return 'events/items/'+String(9999999999999-at).padStart(13,'0')+'-'+id+'.json';
}
const sortedJSON=value=>{
 if(Array.isArray(value))return '['+value.map(sortedJSON).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>JSON.stringify(key)+':'+sortedJSON(value[key])).join(',')+'}';
 return JSON.stringify(value??null);
};
export async function digestOf(value){
 const bytes=new TextEncoder().encode(sortedJSON(value));
 const hash=await crypto.subtle.digest('SHA-256',bytes);
 return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
}
// A reference as written (admission evidence). The resolved film_id is NOT part of the body: a later verification never changes the digest.
const refOf=ref=>({
 role:String(ref.role),ord:Number(ref.ord),sourceKind:String(ref.sourceKind),sourceRef:String(ref.sourceRef),
 title:ref.title==null?null:String(ref.title),year:ref.year==null?null:Number(ref.year),tmdb:ref.tmdb==null?null:String(ref.tmdb),
 rating:ref.rating==null?null:Number(ref.rating),ratingObservedAt:ref.ratingObservedAt==null?null:String(ref.ratingObservedAt),
 explainedBy:ref.explainedBy==null?null:(Array.isArray(ref.explainedBy)?JSON.stringify(ref.explainedBy):String(ref.explainedBy)),
});
const refOrder=(a,b)=>a.role<b.role?-1:a.role>b.role?1:a.ord-b.ord;
export function eventBody({id,type,occurredAt,phase=null,details,refs=[]}){
 return {id:String(id),type:String(type),occurredAt:eventOccurredAt(occurredAt),phase:phase??null,details:details??{},refs:refs.map(refOf).sort(refOrder)};
}
export const admissionDigest=input=>digestOf(eventBody(input));

function validate(event){
 const id=String(event?.id??''),type=String(event?.type??'');
 if(!/^[A-Za-z0-9_.:-]{1,120}$/.test(id))throw fault('event_invalid_id');
 if(!/^[a-z][a-z0-9_]{0,39}$/.test(type))throw fault('event_invalid_type');
 const occurred=eventOccurredAt(event.occurredAt);
 if(!occurred)throw fault('event_invalid_occurred_at');
 const phase=event.phase??null;
 if(type==='discovery'?(phase!==null&&!(phase in PHASE_RANK)):phase!==null)throw fault('event_invalid_phase');
 const refs=Array.isArray(event.refs)?event.refs:[];
 const details=event.details===undefined?{}:event.details;
 const detailsText=JSON.stringify(details);
 if(typeof detailsText!=='string')throw fault('event_invalid_details');
 if(refs.length>INLINE_MAX_REFS||new TextEncoder().encode(detailsText).length>INLINE_MAX_DETAILS_BYTES)throw fault('event_inline_bound_exceeded');
 const seen=new Set();
 for(const ref of refs){
  if(!ROLES.has(ref?.role)||!Number.isInteger(ref.ord)||ref.ord<0||!SOURCE_KINDS.has(ref.sourceKind))throw fault('event_invalid_ref');
  if(typeof ref.sourceRef!=='string'||ref.sourceRef.length<1||ref.sourceRef.length>160)throw fault('event_invalid_ref');
  if(ref.rating!=null&&!Number.isFinite(ref.rating))throw fault('event_invalid_ref');
  if(ref.filmId!=null&&!/^film:.+/.test(String(ref.filmId)))throw fault('event_invalid_ref');
  const key=ref.role+':'+ref.ord;
  if(seen.has(key))throw fault('event_invalid_ref');
  seen.add(key);
 }
 return {id,type,occurred,phase,refs,details,detailsText};
}

// ---- SQL ------------------------------------------------------------------------------------------------------------------
const NOW="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
// seq is computed inside the statement (explicit, above every stored value and the AUTOINCREMENT counter), so a replay inserts nothing and
// consumes no number, and the immutable sort_key can be computed with it. published_at is the database clock raised to the highest live
// row's published_at, so it never sorts behind an earlier seq. There is no caller clock.
export const RECORD_INSERT="INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count) "
 +"WITH n AS (SELECT max(coalesce((SELECT seq FROM sqlite_sequence WHERE name='event_record'),0),coalesce((SELECT max(seq) FROM event_record),0))+1 AS seq,"
 +" max("+NOW+",coalesce((SELECT published_at FROM event_record WHERE origin='live' ORDER BY seq DESC LIMIT 1),'')) AS pub) "
 +"SELECT n.seq,?,?,'live',1,?,n.pub,"
 +"printf('%013d',9999999999999-(CAST(strftime('%s',substr(n.pub,1,19)) AS INTEGER)*1000+CAST(substr(n.pub,21,3) AS INTEGER)))||'0'||printf('%016d',9999999999999999-n.seq),"
 +"?,0,?,?,?,? FROM n";
export const REF_COLUMNS=13;
const REF_ROW='(?,?,?,?,?,?,?,?,?,?,?,?,?)';
const refStatement=(count)=>"INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title,year,tmdb,rating,rating_observed_at,explained_by,film_id) VALUES "+Array(count).fill(REF_ROW).join(',');
const READ_RECORD="SELECT seq,id,type,origin,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count FROM event_record WHERE id=?";
const READ_REFS="SELECT role,ord,source_kind,source_ref,title,year,tmdb,rating,rating_observed_at,explained_by,film_id FROM event_ref WHERE event_id=? AND gen=? ORDER BY role,ord";

async function readRow(env,id){
 try{return await env.DB.prepare(READ_RECORD).bind(id).first()??null;}catch{throw fault('event_record_unavailable');}
}
async function readRefs(env,id,gen){
 try{return (await env.DB.prepare(READ_REFS).bind(id,gen).all()).results??[];}catch{throw fault('event_record_unavailable');}
}
const storedRef=row=>({
 role:row.role,ord:Number(row.ord),sourceKind:row.source_kind,sourceRef:row.source_ref,title:row.title??null,year:row.year==null?null:Number(row.year),
 tmdb:row.tmdb??null,rating:row.rating==null?null:Number(row.rating),ratingObservedAt:row.rating_observed_at??null,explainedBy:row.explained_by??null,
});
// The current body of a stored row (details, phase, references with their current rating tuple).
async function currentBody(row,refs){
 return eventBody({id:row.id,type:row.type,occurredAt:row.occurred_at,phase:row.phase,details:JSON.parse(row.details),refs:refs.map(storedRef)});
}
export async function readEvent(env,id){
 const row=await readRow(env,String(id));
 if(!row)return null;
 return {row,refs:await readRefs(env,row.id,row.gen)};
}

function insertStatements(env,event,gen,legacyKey){
 const refs=[...event.refs].sort(refOrder);
 const statements=[env.DB.prepare(RECORD_INSERT).bind(event.id,event.type,event.occurred,gen,gen,event.phase,event.detailsText,refs.length)];
 for(let at=0;at<refs.length;at+=REFS_PER_STATEMENT){
  const part=refs.slice(at,at+REFS_PER_STATEMENT),binds=[];
  for(const ref of part){
   const body=refOf(ref);
   binds.push(event.id,gen,body.role,body.ord,body.sourceKind,body.sourceRef,body.title,body.year,body.tmdb,body.rating,body.ratingObservedAt,body.explainedBy,ref.filmId??null);
  }
  statements.push(env.DB.prepare(refStatement(part.length)).bind(...binds));
 }
 if(legacyKey)statements.push(env.DB.prepare("INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (?,?,NULL,NULL)").bind(legacyKey,event.id));
 return statements;
}

function conflictOf(error){
 const message=String(error?.message??error);
 if(/event_identity_conflict|event_ref_conflict|event_legacy_key_conflict|event_ref_sealed|event_ref_orphan|event_record_immutable|event_ref_immutable|event_ref_rating|event_ref_film_id/.test(message))return fault('event_identity_conflict');
 return null;
}
async function runBatch(env,statements){
 try{await env.DB.batch(statements);}
 catch(error){throw conflictOf(error)??fault('event_record_unavailable');}
}

// ---- Mutation classification (ADR 0240 decision 4, the closed per-type table) ----------------------------------------------
// Returns {kind:'settled'} (a stale or no-change outcome), {kind:'mutation',merged,statements} or throws the conflict.
function rankOf(phase){return phase==null?-1:PHASE_RANK[phase];}
function discoveryTransition(row,event,gen){
 const current=rankOf(row.phase),next=rankOf(event.phase);
 // report_failed -> provisional or final, provisional -> final. A notice over anything, a provisional over a provisional or a final and
 // anything over a final are settled no-ops. The replaced body is not retained (as today): gen and rev_digest are the evidence.
 if(next>current&&event.occurred===row.occurred_at&&next>=1&&event.refs.length===0)return {kind:'mutation',next:event.phase};
 if(next<=current)return {kind:'settled'};
 throw fault('event_identity_conflict');
}
async function watchlistFill(env,row,refs,event){
 const stored=refs.map(storedRef),incoming=[...event.refs].map(refOf).sort(refOrder);
 if(row.occurred_at!==event.occurred||sortedJSON(JSON.parse(row.details))!==sortedJSON(event.details)||stored.length!==incoming.length)throw fault('event_identity_conflict');
 const fills=[];
 for(let i=0;i<stored.length;i++){
  const a=stored[i],b=incoming[i];
  for(const key of ['role','ord','sourceKind','sourceRef','title','year','tmdb'])if(a[key]!==b[key])throw fault('event_identity_conflict');
  const patch={};
  for(const key of ['rating','ratingObservedAt','explainedBy']){
   if(b[key]==null||b[key]===a[key])continue;
   // Filled once, never changed or cleared; only a removed film carries a rating tuple.
   if(a[key]!=null||a.role!=='removed')throw fault('event_identity_conflict');
   patch[key]=b[key];
  }
  if(Object.keys(patch).length)fills.push({ref:a,patch});
 }
 return fills;
}

// ---- publishEvent ---------------------------------------------------------------------------------------------------------
// event: {id, type, occurredAt, phase?, details, refs:[{role, ord, sourceKind, sourceRef, title?, year?, tmdb?, rating?, ratingObservedAt?,
// explainedBy?, filmId?}]}. `filmId` is a canonical film.id VERIFIED by the owning domain at write (a foreign key refuses an unknown one); it
// is stored apart from the reference as written and never enters the digest. A source reference without a verified film.id leaves it null.
export async function publishEvent(env,event,{witness=[],registerLegacyKey=true}={}){
 const input=validate(event);
 const gen=await admissionDigest({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:input.refs});
 const existing=await readEvent(env,input.id);
 if(!existing){
  const legacyKey=registerLegacyKey?legacyKeyOf(input.id,input.occurred):null;
  await runBatch(env,[...insertStatements(env,input,gen,legacyKey),...witness]);
  return confirm(env,input.id,gen,'published');
 }
 const {row,refs}=existing;
 if(row.type!==input.type)throw fault('event_identity_conflict');
 if(gen===row.gen||gen===row.rev_digest){
  if(witness.length)await runBatch(env,witness);
  return resultOf(row,'replayed');
 }
 // Not a replay of the original or of the current revision: a permitted next transition, a stale outcome, or a conflict.
 if(input.type==='discovery'){
  const decision=discoveryTransition(row,input,gen);
  if(decision.kind==='settled'){if(witness.length)await runBatch(env,witness);return resultOf(row,'settled');}
  const nextDigest=await admissionDigest({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:[]});
  await runBatch(env,[
   env.DB.prepare("UPDATE event_record SET rev=rev+1, rev_digest=?, phase=?, details=? WHERE id=? AND rev=?").bind(nextDigest,input.phase,input.detailsText,row.id,row.rev),
   ...witness,
  ]);
  return confirmRevision(env,row,nextDigest);
 }
 if(input.type==='watchlist'){
  const fills=await watchlistFill(env,row,refs,input);
  if(!fills.length){if(witness.length)await runBatch(env,witness);return resultOf(row,'settled');}
  const merged=(await currentBody(row,refs)).refs.map(ref=>{const fill=fills.find(item=>item.ref.role===ref.role&&item.ref.ord===ref.ord);return fill?{...ref,...fill.patch}:ref;});
  const nextDigest=await digestOf({...(await currentBody(row,refs)),refs:merged});
  const statements=fills.map(({ref,patch})=>env.DB.prepare(
   "UPDATE event_ref SET rating=coalesce(rating,?), rating_observed_at=coalesce(rating_observed_at,?), explained_by=coalesce(explained_by,?) "
   +"WHERE event_id=? AND gen=? AND role=? AND ord=? AND EXISTS (SELECT 1 FROM event_record WHERE id=? AND rev=?)")
   .bind(patch.rating??null,patch.ratingObservedAt??null,patch.explainedBy??null,row.id,row.gen,ref.role,ref.ord,row.id,row.rev));
  statements.push(env.DB.prepare("UPDATE event_record SET rev=rev+1, rev_digest=? WHERE id=? AND rev=?").bind(nextDigest,row.id,row.rev),...witness);
  await runBatch(env,statements);
  return confirmRevision(env,row,nextDigest);
 }
 // epg, ratings and every other type: no legitimate mutation. A different body on the same id is a conflict.
 throw fault('event_identity_conflict');
}

function resultOf(row,outcome){
 return {outcome,visible:true,id:row.id,seq:Number(row.seq),publishedAt:row.published_at,sortKey:row.sort_key,rev:Number(row.rev),gen:row.gen,revDigest:row.rev_digest};
}
// The row read back is the only proof of publication; an absent parent, another gen or an incomplete child set is not a publication.
async function confirm(env,id,gen,outcome){
 const row=await readRow(env,id);
 if(!row)throw fault('event_record_not_read_back');
 if(row.gen!==gen&&row.rev_digest!==gen)throw fault('event_identity_conflict');
 const refs=await readRefs(env,row.id,row.gen);
 if(refs.length!==Number(row.child_count))throw fault('event_record_incomplete');
 return resultOf(row,row.gen===gen&&outcome==='published'?'published':'replayed');
}
async function confirmRevision(env,before,nextDigest){
 const row=await readRow(env,before.id);
 if(!row)throw fault('event_record_not_read_back');
 if(row.rev_digest===nextDigest)return resultOf(row,Number(row.rev)===Number(before.rev)+1?'mutated':'replayed');
 // Another writer moved the revision between our read and the batch: classify again from the stored row, at most once more.
 throw fault('event_record_revision_moved');
}
