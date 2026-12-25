// AIR-776 / ADR 0240. The shared D1 Event publisher over migration 0059 (event_record, event_ref, event_source, event_legacy_key,
// event_assert). INERT: no producer, reader or route calls it yet, and the legacy R2 / event_publication paths (src/event-publication.js)
// are untouched. An absent schema (version below 59) and a partial one are both refused: the writer is FAIL-CLOSED, it verifies the schema
// in the same read batch as the row it plans from and writes nothing otherwise.
//
// AUTHORITY (AIR-796, migration 0062): publishEvent() and planEventInsert() are the ONE D1 write entry of every Event type (admission, lifecycle mutation and the owner-only direct
// paths alike). Each refuses before any write unless the Events authority marker proves `d1` (`event_authority_legacy` while it is `r2` or absent, `event_authority_unavailable` when it
// cannot be proven), and every batch starts with the commit-time fence `d1` at the generation read (`event_authority_stale`). See src/event-authority.js.
//
// Contract (ADR 0240 decisions 1 to 4 and 7):
//  - publishEvent() returns `published` (this call inserted the parent: new seq, published_at, announcement), `replayed` (the row already
//    held the same admission body `gen`, or the current revision `rev_digest`, at commit: nothing written, no new seq), `mutated` (a
//    legitimate lifecycle mutation of the closed per-type table: `rev` + 1, no new seq / published_at / announcement) or `settled` (a
//    stale outcome the row already passed). Anything else on an existing id throws `event_identity_conflict` and commits nothing.
//  - CLASSIFICATION AND ACKNOWLEDGEMENT HAPPEN INSIDE THE BATCH. The pre-batch read only plans. Every batch begins with transaction-time
//    assertions (`event_assert`: a false condition aborts the whole batch with a fixed code) on exactly what the plan assumed (the stored
//    generation, revision and digest, the stale-outcome postcondition), then the writes, then an assertion that the generation is complete
//    (its child and source sets equal the parent's counts), then the witness statements, each with its postcondition. A lost compare-and-swap
//    therefore rolls the witness back with everything else and the publisher re-reads and re-plans from a coherent state (a few attempts).
//    Whether this call inserted the parent is the `changes()` of the parent insert read in the same batch, not the pre-read.
//  - Inline path only: parent, child rows, source rows and the alias key are ONE db.batch. An Event above the transport bound is REFUSED
//    before any write (`event_inline_bound_exceeded`): nothing is truncated, staged or lost. The sealed generation staging protocol of
//    decision 7 is deferred (docs/reference/domain/events.md, "Inline bound and the deferred exceptional path").
//  - Witness: `witness` is a list of prepared statements or `{statement, changes?, settled?}`: the statement must change exactly `changes`
//    rows (default 1); a statement that may change none (already delivered) names the domain's `settled` {sql, binds} postcondition,
//    proved at commit, else the whole publication aborts with `event_witness_unmatched`. There is no unchecked escape hatch. A
//    same-D1 witness joins the batch, so visibility and the marker cannot disagree. An external witness uses the returned `visible`
//    result and its own idempotent acknowledgement; no cross-store atomicity is claimed.
//  - No GET path calls this module. It writes only through publishEvent().
import {requireD1Route,d1BatchCondition,legacyBatchCondition,fenceStatement,FENCE_VIOLATION} from './event-authority.js';
export const EVENT_RECORD_SCHEMA_VERSION=59;
export const EVENT_RECORD_TABLES=Object.freeze(['event_record','event_ref','event_source','event_legacy_key','event_assert']);
export const EVENT_RECORD_INDEXES=Object.freeze(['event_record_type_feed','event_record_live_seq','event_ref_by_film','event_source_by_ref']);
export const EVENT_RECORD_TRIGGERS=Object.freeze([
 'event_record_insert_guard','event_record_update_guard','event_record_no_delete','event_ref_insert_guard','event_ref_update_guard',
 'event_ref_no_delete','event_source_insert_guard','event_source_no_update','event_source_no_delete','event_legacy_key_insert_guard',
 'event_legacy_key_no_update','event_legacy_key_no_delete','event_assert_insert',
]);
// Transport bounds, NOT product caps (ADR 0240 decision 7). An Event above them is refused whole, never shortened. A statement carries at
// most 7 child rows (13 parameters each, 91 of the 100 D1 allows) and at most STATEMENT_BYTES of bound text (a statement is limited to
// 100,000 bytes; whether bound text counts toward it is unproven, so the budget stays below it). One text value is at most FIELD_BYTES, so
// any single row fits a statement. INLINE_MAX_REFS rows (one batch is one query for the 1,000-per-invocation limit) and DETAILS_BYTES
// stay conservative until a D1 proof of a larger bound exists.
export const INLINE_MAX_REFS=1000;
export const INLINE_MAX_SOURCES=100;
export const INLINE_MAX_DETAILS_BYTES=90000;
export const FIELD_BYTES=80000;
export const STATEMENT_BYTES=90000;
export const REFS_PER_STATEMENT=7;
export const REF_COLUMNS=14;
export const PHASE_RANK=Object.freeze({report_failed:0,provisional:1,final:2});
const MAX_ATTEMPTS=4;
const LIVE_ID_MAX=120;
const SOURCE_KINDS=new Set(['letterboxd','tmdb','film_id','other']);
const REF_KEYS=new Set(['role','ord','sourceKind','sourceRef','title','year','tmdb','rating','previousRating','ratingObservedAt','explainedBy','filmId']);
const TOKEN=/^[a-z][a-z0-9_]{0,39}$/;

function fault(code){const error=new Error(code);error.code=code;return error;}
const bytesOf=value=>new TextEncoder().encode(String(value)).length;

// ---- Schema probe (part of every publication) ----------------------------------------------------------------------------
const RESERVED=[...EVENT_RECORD_TABLES,...EVENT_RECORD_INDEXES,...EVENT_RECORD_TRIGGERS];
const names=list=>list.map(name=>"'"+name+"'").join(',');
const TRIGGER_TABLE="CASE WHEN name LIKE 'event_ref%' THEN 'event_ref' WHEN name LIKE 'event_source%' THEN 'event_source' WHEN name LIKE 'event_legacy_key%' THEN 'event_legacy_key' WHEN name LIKE 'event_assert%' THEN 'event_assert' ELSE 'event_record' END";
export const PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,"
 +"(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +"(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+names(RESERVED)+")) AS reserved,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ("+names(EVENT_RECORD_TABLES)+")) AS tables,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ("+names(EVENT_RECORD_INDEXES)+")) AS indexes,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ("+names(EVENT_RECORD_TRIGGERS)+")) AS triggers,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ("+names(EVENT_RECORD_TRIGGERS)+") AND tbl_name="+TRIGGER_TABLE+") AS triggers_on_table,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='event_record') AS record_sql";
export function eventRecordSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(Number(row.contract_rows)!==1||row.version_type!=='integer'||!Number.isInteger(Number(row.version)))return 'invalid';
 const version=Number(row.version),reserved=Number(row.reserved);
 if(version<EVENT_RECORD_SCHEMA_VERSION)return reserved===0?'absent':'invalid';
 if(reserved!==RESERVED.length||Number(row.tables)!==EVENT_RECORD_TABLES.length||Number(row.indexes)!==EVENT_RECORD_INDEXES.length)return 'invalid';
 if(Number(row.triggers)!==EVENT_RECORD_TRIGGERS.length||Number(row.triggers_on_table)!==EVENT_RECORD_TRIGGERS.length)return 'invalid';
 const sql=String(row.record_sql??'').replace(/\s+/g,' ');
 if(!sql.includes('seq INTEGER PRIMARY KEY AUTOINCREMENT')||!sql.includes('sort_key TEXT NOT NULL UNIQUE')||!sql.includes("origin IN ('live', 'archive')")||!sql.includes('source_count'))return 'invalid';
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
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(sortedJSON(value)));
 return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
}
// A reference as written (admission evidence). The resolved film_id is NOT part of the body: a later verification never changes the digest.
const refOf=ref=>({
 role:String(ref.role),ord:Number(ref.ord),sourceKind:String(ref.sourceKind),sourceRef:String(ref.sourceRef),
 title:ref.title==null?null:String(ref.title),year:ref.year==null?null:ref.year,tmdb:ref.tmdb==null?null:String(ref.tmdb),
 rating:ref.rating==null?null:Number(ref.rating),previousRating:ref.previousRating==null?null:Number(ref.previousRating),
 ratingObservedAt:ref.ratingObservedAt==null?null:String(ref.ratingObservedAt),
 explainedBy:ref.explainedBy==null?null:(Array.isArray(ref.explainedBy)?JSON.stringify(ref.explainedBy):String(ref.explainedBy)),
});
const sourceOf=source=>({kind:String(source.kind),ord:Number(source.ord??0),ref:String(source.ref)});
const refOrder=(a,b)=>a.role<b.role?-1:a.role>b.role?1:a.ord-b.ord;
const sourceOrder=(a,b)=>a.kind<b.kind?-1:a.kind>b.kind?1:a.ord-b.ord;
export function eventBody({id,type,occurredAt,phase=null,details,refs=[],sources=[]}){
 return {id:String(id),type:String(type),occurredAt:eventOccurredAt(occurredAt),phase:phase??null,details:details??{},refs:refs.map(refOf).sort(refOrder),sources:sources.map(sourceOf).sort(sourceOrder)};
}
export const admissionDigest=input=>digestOf(eventBody(input));
// AIR-793: the immutable sort_key of an ARCHIVE row (ADR 0240 decision 3): reverse13(legacy `at`) || '1' || the legacy id. The table CHECK recomputes it.
export function archiveSortKey(id,occurredAt){
 const at=Date.parse(eventOccurredAt(occurredAt));
 if(!Number.isFinite(at))return null;
 return String(9999999999999-at).padStart(13,'0')+'1'+String(id);
}

// `fit` (AIR-720 P1.4a, Prediction details): the details bound is the EXACT fit of the parent statement (its SQL text plus every bound value, counted as the repository counts bound text) within the one
// documented D1 statement of 100,000 bytes, instead of the conservative 90,000-byte inline bound. It is an opt-in of the callers whose payload is admitted by a statement budget of its own; the global bound
// is unchanged, and an Event whose parent statement still does not fit is refused whole (never truncated).
export const D1_STATEMENT_BYTES=100000;
const COLUMN_BYTES=2000000;
export const validateEvent=(event,options)=>validate(event,options);
// The parent statement as the STRICTEST transport renders it (the operator's literal SQL: a text value is its UTF-8 bytes in quotes, every apostrophe doubled; scripts/d1-adapter.mjs `literal`, the same count as the
// outbox's `literalBytes`). A Worker prepared statement carries the value as a bound parameter instead, so this is the conservative measure for both.
const literalBytes=value=>value==null?4:typeof value==='number'?String(value).length:2+bytesOf(value)+(String(value).split("'").length-1);
export function parentStatementBytes(input,{archive=false}={}){
 const sql=archive?ARCHIVE_INSERT:RECORD_INSERT;
 const sortKey=archive?(archiveSortKey(input.id,input.occurred)||''):'';
 // gen and rev_digest are 64 hex characters each; the counts are numbers of at most 4 digits each; the occurrence is bound once (live) or twice (archive).
 const binds=[input.id,input.type,input.occurred,...(archive?[input.occurred,sortKey]:[]),'0'.repeat(64),'0'.repeat(64),input.phase??null,input.detailsText,1000,1000];
 return bytesOf(sql)+binds.reduce((sum,value)=>sum+literalBytes(value),0);
}
// The staged admission shape of an oversize Event (ADR 0240 decision 7): the same validation, with the fan-out above the inline bound allowed (it is then staged, never truncated).
export const validateEventStaged=event=>validate(event,{staged:true});
function validate(event,{staged=false,fit=false,archive=false,external=false,wide=false}={}){
 const id=String(event?.id??''),type=String(event?.type??'');
 // An archive identity is the legacy id as stored, up to the 160 characters the legacy reference parser accepts (ADR 0240 decision 1); a LIVE
 // first publication stays within 120 (checked where a row would be inserted), so an existing archive Event of 121 to 160 characters can still be
 // replayed or mutated through this publisher (AIR-791).
 if(!/^[A-Za-z0-9_.:-]{1,160}$/.test(id))throw fault('event_invalid_id');
 if(!TOKEN.test(type))throw fault('event_invalid_type');
 const occurred=eventOccurredAt(event.occurredAt);
 if(!occurred)throw fault('event_invalid_occurred_at');
 const phase=event.phase??null;
 if(phase!==null&&(type!=='discovery'||!(phase in PHASE_RANK)))throw fault('event_invalid_phase');
 const refs=Array.isArray(event.refs)?event.refs:[],sources=Array.isArray(event.sources)?event.sources:[];
 const details=event.details===undefined?{}:event.details;
 const detailsText=JSON.stringify(details);
 if(typeof detailsText!=='string')throw fault('event_invalid_details');
 // The details travel in the parent row's one statement and are never staged: a value above the bound is refused whole. The reference and source FAN-OUT is the unbounded dimension; above the inline
 // bound it is the exceptional sealed-generation staging of ADR 0240 decision 7 (publishEvent only, and only where the staging schema is installed), never a truncation or a product cap.
 // `external`: the details are NOT bound into the parent statement (they are selected from a frozen row in the same batch and compared chunk by chunk), so only the 2,000,000-byte column bound applies.
 // An ARCHIVE row (historical import) is bounded by the 2,000,000-byte column only: the operator transports an oversized parent statement with bound parameters (scripts/published-epg-production.mjs `boundStatements`).
 if(external||wide){if(bytesOf(detailsText)>COLUMN_BYTES)throw fault('event_inline_bound_exceeded');}
 else if(!fit&&bytesOf(detailsText)>INLINE_MAX_DETAILS_BYTES)throw fault('event_inline_bound_exceeded');
 const oversize=refs.length>INLINE_MAX_REFS||sources.length>INLINE_MAX_SOURCES;
 if(oversize&&!staged)throw fault('event_inline_bound_exceeded');
 const seen=new Set();
 for(const ref of refs){
  if(!ref||typeof ref!=='object'||Object.keys(ref).some(key=>!REF_KEYS.has(key)))throw fault('event_invalid_ref');
  if(!TOKEN.test(String(ref.role))||!Number.isInteger(ref.ord)||ref.ord<0||!SOURCE_KINDS.has(ref.sourceKind))throw fault('event_invalid_ref');
  if(typeof ref.sourceRef!=='string'||!ref.sourceRef.length)throw fault('event_invalid_ref');
  if(ref.year!=null&&typeof ref.year!=='number'&&typeof ref.year!=='string')throw fault('event_invalid_ref');
  for(const key of ['rating','previousRating'])if(ref[key]!=null&&!Number.isFinite(ref[key]))throw fault('event_invalid_ref');
  if(ref.filmId!=null&&!/^film:.+/.test(String(ref.filmId)))throw fault('event_invalid_ref');
  const body=refOf(ref);
  for(const value of [body.sourceRef,body.title,body.tmdb,body.ratingObservedAt,body.explainedBy])if(value!=null&&bytesOf(value)>FIELD_BYTES)throw fault('event_inline_bound_exceeded');
  const key=ref.role+':'+ref.ord;
  if(seen.has(key))throw fault('event_invalid_ref');
  seen.add(key);
 }
 const seenSource=new Set();
 for(const source of sources){
  if(!source||typeof source!=='object'||Object.keys(source).some(key=>!['kind','ord','ref'].includes(key)))throw fault('event_invalid_source');
  const body=sourceOf(source);
  if(!TOKEN.test(body.kind)||!Number.isInteger(body.ord)||body.ord<0||!body.ref.length||bytesOf(body.ref)>FIELD_BYTES)throw fault('event_invalid_source');
  const key=body.kind+':'+body.ord;
  if(seenSource.has(key))throw fault('event_invalid_source');
  seenSource.add(key);
 }
 const result={id,type,occurred,phase,refs,sources,details,detailsText,oversize};
 if(fit&&parentStatementBytes(result,{archive})>D1_STATEMENT_BYTES)throw fault('event_inline_bound_exceeded');
 return result;
}

// ---- SQL ------------------------------------------------------------------------------------------------------------------
const NOW="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
// seq is computed inside the statement (explicit, above every stored value and the AUTOINCREMENT counter), so a replay inserts nothing and
// consumes no number, and the immutable sort_key can be computed with it. published_at is the database clock raised to the highest live
// row's published_at, so it never sorts behind an earlier seq. There is no caller clock.
export const RECORD_INSERT="INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count) "
 +"WITH n AS (SELECT max(coalesce((SELECT seq FROM sqlite_sequence WHERE name='event_record'),0),coalesce((SELECT max(seq) FROM event_record),0))+1 AS seq,"
 +" max("+NOW+",coalesce((SELECT published_at FROM event_record WHERE origin='live' ORDER BY seq DESC LIMIT 1),'')) AS pub) "
 +"SELECT n.seq,?,?,'live',1,?,n.pub,"
 +"printf('%013d',9999999999999-(CAST(strftime('%s',substr(n.pub,1,19)) AS INTEGER)*1000+CAST(substr(n.pub,21,3) AS INTEGER)))||'0'||printf('%016d',9999999999999999-n.seq),"
 +"?,0,?,?,?,?,? FROM n";
// AIR-793: the ARCHIVE admission of one imported legacy Event (origin 'archive', occurred_at = published_at = the legacy `at`, sort_key = the legacy key order). Used only by the
// history import under the LEGACY (`r2`) fence: it is invisible to every reader until the switch (ADR 0240 decision 8). seq is computed like the live insert, so a replay consumes none.
export const ARCHIVE_INSERT="INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count) "
 +"WITH n AS (SELECT max(coalesce((SELECT seq FROM sqlite_sequence WHERE name='event_record'),0),coalesce((SELECT max(seq) FROM event_record),0))+1 AS seq) "
 +"SELECT n.seq,?,?,'archive',0,?,?,?,?,0,?,?,?,?,? FROM n";
const REF_ROW='('+Array(REF_COLUMNS).fill('?').join(',')+')';
const refStatement=count=>"INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title,year,tmdb,rating,previous_rating,rating_observed_at,explained_by,film_id) VALUES "+Array(count).fill(REF_ROW).join(',');
const SOURCE_STATEMENT="INSERT INTO event_source (event_id,gen,kind,ord,ref) VALUES (?,?,?,?,?)";
const READ_RECORD="SELECT seq,id,type,origin,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count FROM event_record WHERE id=?";
const READ_REFS="SELECT role,ord,source_kind,source_ref,title,year,tmdb,rating,previous_rating,rating_observed_at,explained_by,film_id FROM event_ref WHERE event_id=? AND gen=(SELECT gen FROM event_record WHERE id=?) ORDER BY role,ord";
const READ_SOURCES="SELECT kind,ord,ref FROM event_source WHERE event_id=? AND gen=(SELECT gen FROM event_record WHERE id=?) ORDER BY kind,ord";

// A transaction-time assertion: `ok` is the condition (a missing row counts as false); a false one aborts the whole batch.
const assertStatement=(env,condition,binds,code)=>env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT coalesce(("+condition+"),0), '"+code+"'").bind(...binds);
const COMPLETE="EXISTS (SELECT 1 FROM event_record e WHERE e.id=? AND (SELECT count(*) FROM event_ref r WHERE r.event_id=e.id AND r.gen=e.gen)=e.child_count AND (SELECT count(*) FROM event_source s WHERE s.event_id=e.id AND s.gen=e.gen)=e.source_count)";

// One coherent snapshot: the probe, the parent and its current-generation children and sources are read in ONE batch (one transaction).
async function snapshot(env,id){
 let results;
 try{results=await env.DB.batch([env.DB.prepare(PROBE_SQL).bind(),env.DB.prepare(READ_RECORD).bind(id),env.DB.prepare(READ_REFS).bind(id,id),env.DB.prepare(READ_SOURCES).bind(id,id)]);}
 catch(error){
  // A typed budget refusal or uncertain write is preserved directly and NO further request is made.
  const typed=typedTransport(error);if(typed)throw typed;
  // The batch reads the Event tables, so it fails where they are missing: say which kind of absence it is (fail-closed either way).
  let verdict;
  try{verdict=eventRecordSchemaVerdict(await env.DB.prepare(PROBE_SQL).first());}catch(error){throw typedTransport(error)??fault('event_record_unavailable');}
  throw fault(verdict==='absent'?'event_record_schema_absent':verdict==='invalid'?'event_record_schema_invalid':'event_record_unavailable');
 }
 const rows=index=>results?.[index]?.results??[];
 const verdict=eventRecordSchemaVerdict(rows(0)[0]);
 if(verdict==='invalid')throw fault('event_record_schema_invalid');
 if(verdict==='absent')throw fault('event_record_schema_absent');
 const row=rows(1)[0]??null;
 return row?{row,refs:rows(2),sources:rows(3)}:null;
}
export const SNAPSHOT_PAGE=2000;
export const snapshotCalls=childCount=>1+Math.max(Math.ceil(Number(childCount)/SNAPSHOT_PAGE),1);
const READ_REFS_PAGE="SELECT role,ord,source_kind,source_ref,title,year,tmdb,rating,previous_rating,rating_observed_at,explained_by,film_id FROM event_ref WHERE event_id=? AND gen=? AND (role>? OR (role=? AND ord>?)) ORDER BY role,ord LIMIT ?";
async function snapshotPaged(env,id,budget,head){
 const required=snapshotCalls(head.child_count);
 if(budget.used+required>budget.limit){
  const error=fault('event_stage_in_progress');error.owed=true;error.progress={...(budget.progress??{}),required,pageRows:SNAPSHOT_PAGE};error.calls=budget.used;throw error;
 }
 budget.spend();
 let results;
 try{results=await env.DB.batch([env.DB.prepare(PROBE_SQL).bind(),env.DB.prepare(READ_RECORD).bind(id),env.DB.prepare(READ_SOURCES).bind(id,id)]);}
 catch(error){throw typedTransport(error)??fault('event_record_unavailable');}
 const verdict=eventRecordSchemaVerdict(results?.[0]?.results?.[0]);
 if(verdict==='invalid')throw fault('event_record_schema_invalid');
 if(verdict==='absent')throw fault('event_record_schema_absent');
 const row=results?.[1]?.results?.[0]??null;
 if(!row)return null;
 const sources=results[2].results??[];
 const refs=[];
 let role='',ord=-1;
 while(refs.length<Number(row.child_count)){
  budget.spend();
  const [page,fence]=await env.DB.batch([env.DB.prepare(READ_REFS_PAGE).bind(id,row.gen,role,role,ord,SNAPSHOT_PAGE),env.DB.prepare("SELECT rev,rev_digest FROM event_record WHERE id=?").bind(id)]);
  const parent=fence.results?.[0];
  if(!parent||Number(parent.rev)!==Number(row.rev)||parent.rev_digest!==row.rev_digest)throw fault('event_record_contended');
  const rows=page.results??[];
  if(!rows.length)break;
  refs.push(...rows);
  role=rows[rows.length-1].role;ord=Number(rows[rows.length-1].ord);
 }
 return {row,refs,sources};
}
const storedRef=row=>({
 role:row.role,ord:Number(row.ord),sourceKind:row.source_kind,sourceRef:row.source_ref,title:row.title??null,year:row.year==null?null:row.year,tmdb:row.tmdb??null,
 rating:row.rating==null?null:Number(row.rating),previousRating:row.previous_rating==null?null:Number(row.previous_rating),
 ratingObservedAt:row.rating_observed_at??null,explainedBy:row.explained_by??null,
});
const storedSource=row=>({kind:row.kind,ord:Number(row.ord),ref:row.ref});
const currentBody=({row,refs,sources})=>eventBody({id:row.id,type:row.type,occurredAt:row.occurred_at,phase:row.phase,details:JSON.parse(row.details),refs:refs.map(storedRef),sources:sources.map(storedSource)});
// A stored row is acknowledged only as a complete, self-consistent generation: its sets match the parent's counts and its current body
// reproduces its revision digest. Anything else is a fault and nothing is acknowledged.
async function verified(state){
 if(state.refs.length!==Number(state.row.child_count)||state.sources.length!==Number(state.row.source_count))throw fault('event_record_inconsistent');
 let body;
 try{body=await digestOf(currentBody(state));}catch{throw fault('event_record_inconsistent');}
 if(body!==state.row.rev_digest)throw fault('event_record_inconsistent');
 return state;
}
export async function readEvent(env,id){
 const state=await snapshot(env,String(id));
 return state?await verified(state):null;
}

const ORDERED=new WeakMap();
// The deterministic child order is computed once per input (sorting is CPU, not D1 work).
function orderedOf(event){
 let hit=ORDERED.get(event);
 if(!hit){hit={refs:[...event.refs].sort(refOrder),sources:[...event.sources].sort(sourceOrder)};ORDERED.set(event,hit);}
 return hit;
}
// skip*: the length of the durable PREFIX of the deterministic order already appended to a staged set (resume); `limit`: build ONLY the next unit (at most that many statements), never the whole remainder.
// -> the statements plus how many sources and references they carry, so the caller advances its position without rereading.
function childStatements(env,event,gen,{skipSources=0,skipRefs=0,limit=Infinity}={}){
 const {refs:allRefs,sources:allSources}=orderedOf(event);
 const statements=[];let sourceCount=0,refCount=0;
 for(let at=skipSources;at<allSources.length&&statements.length<limit;at++){const body=sourceOf(allSources[at]);statements.push(env.DB.prepare(SOURCE_STATEMENT).bind(event.id,gen,body.kind,body.ord,body.ref));sourceCount++;}
 // Rows are grouped by the parameter count and by the bytes of bound text, so a statement stays inside the transport budget.
 let part=[],bytes=0;
 const flush=()=>{
  if(!part.length)return;
  const binds=[];
  for(const ref of part){const body=refOf(ref);binds.push(event.id,gen,body.role,body.ord,body.sourceKind,body.sourceRef,body.title,body.year,body.tmdb,body.rating,body.previousRating,body.ratingObservedAt,body.explainedBy,ref.filmId??null);}
  statements.push(env.DB.prepare(refStatement(part.length)).bind(...binds));
  refCount+=part.length;
  part=[];bytes=0;
 };
 if(sourceCount===allSources.length-skipSources)for(let at=skipRefs;at<allRefs.length&&statements.length<limit;at++){
  const ref=allRefs[at],body=refOf(ref);
  const size=[body.sourceRef,body.title,body.tmdb,body.ratingObservedAt,body.explainedBy,ref.filmId].reduce((sum,value)=>sum+(value==null?0:bytesOf(value)),0)+200;
  if(part.length>=REFS_PER_STATEMENT||(part.length&&bytes+size>STATEMENT_BYTES)){flush();if(statements.length>=limit)break;}
  part.push(ref);bytes+=size;
 }
 flush();
 return {statements,sources:sourceCount,refs:refCount};
}
function parentStatement(env,event,gen,archive=null,detailsFrom=null){
 const refs=event.refs,sources=event.sources;
 // A live parent whose details come from a frozen row in the same batch (`detailsFrom` {sql, binds}: one scalar subquery): the same insert with the details bind replaced by the subquery.
 if(detailsFrom&&!archive)return env.DB.prepare(RECORD_INSERT.replace("?,0,?,?,?,?,? FROM n","?,0,?,?,("+detailsFrom.sql+"),?,? FROM n")).bind(event.id,event.type,event.occurred,gen,gen,event.phase,...detailsFrom.binds,refs.length,sources.length);
 return archive
  ?env.DB.prepare(ARCHIVE_INSERT).bind(event.id,event.type,event.occurred,event.occurred,archiveSortKey(event.id,event.occurred),gen,gen,event.phase,event.detailsText,refs.length,sources.length)
  :env.DB.prepare(RECORD_INSERT).bind(event.id,event.type,event.occurred,gen,gen,event.phase,event.detailsText,refs.length,sources.length);
}
const legacyKeyStatement=(env,event,legacyKey,archive)=>env.DB.prepare("INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (?,?,?,?)").bind(legacyKey,event.id,archive?.etag??null,archive?.uploadedAt??null);
// The mapped details a frozen-row parent must hold, proven chunk by chunk AFTER the insert and BEFORE any witness: the stored length in characters and bytes, then every bounded slice equal to the text the digest was computed
// over. Each slice is its own bounded statement (no one oversized bind); the chunks are taken by code point, the unit of SQLite `substr`/`length`.
const DETAILS_CHUNK=20000;
function detailsProof(env,event){
 const points=Array.from(event.detailsText);
 const out=[assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND length(details)=? AND length(CAST(details AS BLOB))=?)",[event.id,points.length,bytesOf(event.detailsText)],'incomplete')];
 for(let at=0;at<points.length;at+=DETAILS_CHUNK)out.push(assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND substr(details,?,?)=?)",[event.id,at+1,Math.min(DETAILS_CHUNK,points.length-at),points.slice(at,at+DETAILS_CHUNK).join('')],'incomplete'));
 return out;
}
function insertStatements(env,event,gen,legacyKey,archive=null,detailsFrom=null){
 const statements=[parentStatement(env,event,gen,archive,detailsFrom),...(detailsFrom?detailsProof(env,event):[]),...childStatements(env,event,gen).statements];
 if(legacyKey)statements.push(legacyKeyStatement(env,event,legacyKey,archive));
 return statements;
}

const RETRYABLE=/event_revision_moved|event_ref_orphan|event_source_orphan|event_stage_closed|event_stage_conflict|event_stage_incomplete/;
const typedTransport=error=>(error?.code==='write_uncertain'||error?.name==='BudgetExceeded')?error:null;
function errorOf(error){
 // A typed budget refusal or an uncertain write of an operator transport is preserved as it is: it is neither retried nor normalized into `event_record_unavailable`.
 if(error?.code==='write_uncertain'||error?.name==='BudgetExceeded')return {error};
 const message=String(error?.message??error);
 if(FENCE_VIOLATION.test(message))return {error:fault('event_authority_stale')};
 if(RETRYABLE.test(message))return {retry:true,error:fault('event_record_contended')};
 if(/event_identity_conflict|event_ref_conflict|event_source_conflict|event_legacy_key_conflict|event_ref_sealed|event_source_sealed|event_record_immutable|event_ref_immutable|event_ref_rating|event_ref_film_id|event_record_phase|event_record_details|event_record_rev/.test(message))return {error:fault('event_identity_conflict')};
 if(/event_witness_unmatched/.test(message))return {error:fault('event_witness_unmatched')};
 if(/event_incomplete/.test(message))return {error:fault('event_record_incomplete')};
 // The database message is kept for the caller's log; the typed code stays the answer.
 return {error:Object.assign(fault('event_record_unavailable'),{cause:error})};
}
// Witness statements join the batch after the event. There is no unchecked escape hatch: every statement carries a transaction-time
// postcondition. `changes` is the exact number of rows the statement must change (default 1). A statement that may legitimately change
// no row (an already delivered acknowledgement) must name the owning domain's `settled` condition {sql, binds}: it is evaluated at commit
// and must prove the intended durable state (the same witness already delivered), else the whole publication aborts with
// `event_witness_unmatched`. A zero-change success without such a proof is impossible.
export function eventWitnessStatements(env,witness){
 const out=[];
 for(const item of witness){
  // A real D1PreparedStatement has its own `statement` field (the SQL string): only a non-string `statement` marks the wrapper form.
  const wrapped=item&&typeof item==='object'&&'statement' in item&&typeof item.statement!=='string';
  const statement=wrapped?item.statement:item;
  const changes=wrapped&&item.changes!==undefined?item.changes:1;
  const settled=wrapped?item.settled:undefined;
  if(!statement||typeof statement!=='object'||!Number.isInteger(changes)||changes<1)throw fault('event_invalid_witness');
  if(wrapped&&Object.keys(item).some(key=>!['statement','changes','settled'].includes(key)))throw fault('event_invalid_witness');
  if(settled!==undefined&&(!settled||typeof settled.sql!=='string'||!settled.sql.trim()||(settled.binds!==undefined&&!Array.isArray(settled.binds))))throw fault('event_invalid_witness');
  out.push(statement);
  const condition=settled?'changes()=? OR (changes()=0 AND coalesce(('+settled.sql+'),0))':'changes()=?';
  out.push(env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT "+condition+", 'witness'").bind(changes,...(settled?.binds??[])));
 }
 return out;
}

// ---- Classification (a plan: the batch re-asserts every premise at commit) ------------------------------------------------
function rankOf(phase){return phase==null?null:PHASE_RANK[phase];}
const sameJSON=(a,b)=>sortedJSON(a)===sortedJSON(b);
const sameSources=(a,b)=>sameJSON(a.map(sourceOf).sort(sourceOrder),b.map(sourceOf).sort(sourceOrder));
// The hourly report graph only (ADR 0240 decision 4): both phases known, the same frozen occurrence, no references and no sources. A row
// with no phase (a non-hour Discovery event: start, resumed, any other body) has no mutation, and a different body is a conflict.
export function discoveryPlan(state,input){
 const {row}=state,current=rankOf(row.phase),next=rankOf(input.phase);
 // The typed source relationships are frozen identities: unchanged ones are allowed in every phase, a changed set is a conflict.
 if(current===null||next===null||input.occurred!==row.occurred_at||Number(row.child_count)!==0||input.refs.length||!sameSources(state.sources.map(storedSource),input.sources))throw fault('event_identity_conflict');
 return next>current?{kind:'mutation'}:{kind:'settled',atLeast:Object.keys(PHASE_RANK).filter(phase=>PHASE_RANK[phase]>=next)};
}
function watchlistPlan(state,input){
 const {row,refs,sources}=state;
 const stored=refs.map(storedRef),incoming=[...input.refs].map(refOf).sort(refOrder);
 if(row.occurred_at!==input.occurred||row.phase!==null||!sameJSON(JSON.parse(row.details),input.details)||stored.length!==incoming.length||!sameSources(sources.map(storedSource),input.sources))throw fault('event_identity_conflict');
 const fills=[],checks=[];
 for(let i=0;i<stored.length;i++){
  const a=stored[i],b=incoming[i];
  for(const key of ['role','ord','sourceKind','sourceRef','title','year','tmdb','previousRating'])if(!sameJSON(a[key],b[key]))throw fault('event_identity_conflict');
  const patch={};
  for(const key of ['rating','ratingObservedAt','explainedBy']){
   if(b[key]==null)continue;
   if(a[key]===b[key]){checks.push({ref:a,key,value:b[key]});continue;}
   // Filled once, never changed or cleared; only a removed film carries a rating tuple.
   if(a[key]!=null||a.role!=='removed')throw fault('event_identity_conflict');
   patch[key]=b[key];
  }
  if(Object.keys(patch).length)fills.push({ref:a,patch});
 }
 return fills.length?{kind:'mutation',fills}:{kind:'settled',checks};
}
const COLUMN={rating:'rating',ratingObservedAt:'rating_observed_at',explainedBy:'explained_by'};

// AIR-789: the READ-ONLY classification of a frozen input against the row that is already visible, by the same rules attemptOnce applies inside its batch (digest of the original or of the current revision,
// then the closed per-type table). It writes nothing and is a plan only: the publish batch re-asserts every premise at commit. -> {kind:'replay'|'settled'|'mutation'|'conflict'}
export async function classifyAgainstVisible(state,event){
 // Classification only (nothing is planned or written here): a WIDE input (decision 7) is classified by the same rules; its writes go through the staged composition.
 const input=event&&event.detailsText!==undefined?event:validate(event,{staged:true});
 const {row}=state;
 if(row.type!==input.type)return {kind:'conflict'};
 const gen=await digestOf(eventBody({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources}));
 if(gen===row.gen||gen===row.rev_digest)return {kind:'replay'};
 if(input.type!=='watchlist')return {kind:'conflict'};
 try{return {kind:watchlistPlan(state,input).kind};}
 catch(error){if(error?.code==='event_identity_conflict')return {kind:'conflict'};throw error;}
}

// ---- Exceptional sealed-generation staging (ADR 0240 decision 7, AIR-720 review P1.4) ----------------------------------------------------
// An Event whose reference or source fan-out is above the inline bound is published as class (b) from its frozen body: (1) an existing Event of that id with
// ANOTHER gen is a conflict and nothing is staged; (2) a set (event_id, gen, expected) is opened; (3) the children append in bounded chunks to the OPEN set
// only (an identical row is a read-only replay, a different row or an extra ordinal aborts the chunk, a chunk on a missing, sealed or claimed set is
// refused); (4) ONE atomic finalization batch verifies the set is open and complete, inserts the parent (whose insertion seals the set) and acknowledges
// the witness; the publisher then READS BACK the parent. An unsealed set is invisible and is not a published Event. No cap and no truncation: the number of
// chunks grows with the Event. Requires the staging schema (migrations/0074_event_generation_staging.sql, prepared and not applied); without it the
// Event is refused whole with the typed `event_inline_bound_exceeded` and the producer's pending mark keeps it owed.
// STAGE_BATCH_STATEMENTS is a PROVISIONAL chunk size (7 references per statement): D1's real batch limits are measured at delivery (docs/reference/domain/events.md).
export const STAGE_BATCH_STATEMENTS=50;
export const STAGING_OBJECTS=Object.freeze(['event_stage','event_stage_open_by_age','event_stage_claimed_by_age','event_stage_insert_guard','event_stage_update_guard','event_stage_no_delete','event_record_stage_seal','event_ref_stage_count','event_source_stage_count']);
const STAGING_PROBE="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+names(STAGING_OBJECTS)+")) AS objects,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('event_record_insert_guard','event_ref_insert_guard','event_source_insert_guard','event_ref_no_delete','event_source_no_delete') AND sql LIKE '%event_stage%') AS guards";
export async function stagingSchemaInstalled(env){
 let row;
 try{row=await env.DB.prepare(STAGING_PROBE).first();}catch(error){throw typedTransport(error)??fault('event_record_unavailable');}
 return Number(row?.objects)===STAGING_OBJECTS.length&&Number(row?.guards)===5;
}
const STAGE_OPEN="INSERT INTO event_stage (event_id,gen,expected_refs,expected_sources,attempt) VALUES (?,?,?,?,?)";
const STAGE_PROGRESS="SELECT state,attempt,expected_refs,expected_sources,refs_appended,sources_appended FROM event_stage WHERE event_id=? AND gen=?";
// Counter-based completeness of a SEALED set (no child count scan, no full reread): the set's own counters equal the parent's declared counts. The counters are a progress witness only a real,
// ordered child append can move (the update guard of the staged carrier), and the seal is bound to the parent of this generation, so this is acknowledged without rereading the children.
const SEALED_COMPLETE="EXISTS (SELECT 1 FROM event_record e JOIN event_stage s ON s.event_id=e.id AND s.gen=e.gen WHERE e.id=? AND e.gen=? AND s.state='sealed' AND s.refs_appended=e.child_count AND s.sources_appended=e.source_count)";
const STAGE_OPEN_COMPLETE="EXISTS (SELECT 1 FROM event_stage WHERE event_id=? AND gen=? AND attempt=? AND state='open' AND refs_appended=expected_refs AND sources_appended=expected_sources)";
// The position premise of ONE append batch, asserted at commit in the same transaction as the rows: THIS incarnation of the set is still OPEN and holds exactly the prefix the batch continues.
const STAGE_POSITION="EXISTS (SELECT 1 FROM event_stage WHERE event_id=? AND gen=? AND attempt=? AND state='open' AND refs_appended=? AND sources_appended=?)";

// A budget bounds the D1 round trips (and, optionally, the wall time) of ONE publication across ALL of its internal retries; exhausting it is the typed, retryable `event_stage_in_progress`, an OWED
// publication (the producer keeps its witness and pending mark), never a failed delivery. `limit` is a call count; the default is finite and provisional (measured at delivery).
export const STAGE_DEFAULT_CALLS=60;
export function makeStageBudget(limit=STAGE_DEFAULT_CALLS,{deadline=null}={}){
 if(limit&&typeof limit==='object'&&typeof limit.spend==='function')return limit;
 if(!Number.isInteger(limit)||limit<1)throw fault('event_stage_budget_invalid');
 const budget={limit,used:0,deadline,progress:null,
  spend(n=1){
   if(budget.used+n>budget.limit||(budget.deadline!==null&&Date.now()>budget.deadline)){
    const error=fault('event_stage_in_progress');error.owed=true;error.progress=budget.progress;error.calls=budget.used;
    throw error;
   }
   budget.used+=n;
  }};
 return budget;
}
const newAttempt=()=>[...crypto.getRandomValues(new Uint8Array(16))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
const schemaCall=(env,budget)=>async()=>{budget.spend();return stagingSchemaInstalled(env);};

// Stage (open and append) the children of an oversize Event: RESUMABLE, FENCED and BOUNDED. The set is opened under a fresh incarnation token (an existing OPEN set is adopted with its own), every
// append batch asserts at commit that THIS incarnation is still open and holds exactly the prefix the batch continues (a delayed writer of a reaped or reopened set, or a concurrent twin that lost the
// race, aborts the whole batch and re-reads; a lost reply costs nothing), and only the NEXT unit of children is built. The call stops with the typed, retryable, owed `event_stage_in_progress` when its budget
// is spent. Returns {gen,complete:true,visible:false,attempt} when the set holds every child, or {gen,visible:true,head} when the Event is already visible (nothing is staged: the composition decides replay,
// settlement or a permitted mutation of the visible Event).
export async function stageEvent(env,event,{budget=null,authority=null}={}){
 const input=event&&event.detailsText!==undefined?event:validate(event,{staged:true});
 if(!input.oversize)throw fault('event_stage_not_required');
 budget=makeStageBudget(budget??STAGE_DEFAULT_CALLS);
 budget.progress={refs:0,sources:0,expectedRefs:input.refs.length,expectedSources:input.sources.length};
 if(!await schemaCall(env,budget)())throw fault('event_inline_bound_exceeded');
 if(input.id.length>LIVE_ID_MAX)throw fault('event_invalid_id');
 const gen=await digestOf(eventBody({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources}));
 const route=authority??await requireD1Route(env);
 const fence=()=>fenceStatement(env,d1BatchCondition(route));
 budget.spend();
 const head=await env.DB.prepare("SELECT gen,rev_digest,child_count FROM event_record WHERE id=?").bind(input.id).first();
 if(head)return {gen,visible:true,head};
 budget.spend();
 let progress=await env.DB.prepare(STAGE_PROGRESS).bind(input.id,gen).first();
 if(!progress){
  budget.spend();
  await runBatch(env,[fence(),env.DB.prepare(STAGE_OPEN).bind(input.id,gen,input.refs.length,input.sources.length,newAttempt())]);
  budget.spend();
  progress=await env.DB.prepare(STAGE_PROGRESS).bind(input.id,gen).first();
 }
 // A claimed set is being removed by the reaper (a new incarnation can only open after its row is gone); a sealed one means the parent became visible meanwhile. Both re-enter through the retry.
 if(!progress||progress.state!=='open')throw fault('event_record_contended');
 const attempt=String(progress.attempt);
 let refs=Number(progress.refs_appended),sources=Number(progress.sources_appended);
 for(;;){
  budget.progress={refs,sources,expectedRefs:input.refs.length,expectedSources:input.sources.length};
  const unit=childStatements(env,input,gen,{skipSources:sources,skipRefs:refs,limit:STAGE_BATCH_STATEMENTS});
  if(!unit.statements.length)break;
  budget.spend();
  await runBatch(env,[fence(),assertStatement(env,STAGE_POSITION,[input.id,gen,attempt,refs,sources],'moved'),...unit.statements]);
  refs+=unit.refs;sources+=unit.sources;
 }
 budget.progress={refs,sources,expectedRefs:input.refs.length,expectedSources:input.sources.length};
 return {gen,complete:true,visible:false,attempt};
}

// The ONE COMPOSITION CONTRACT for a producer whose own durable write (a checkpoint save, an outbox CAS) must share the publication batch of a staged Event. Nothing is executed. The producer passes its
// `witness` (the publishEvent witness items: checked statements with their exact change counts and settled proofs) and receives the statements of ONE atomic batch to run once:
//   first visibility       fence, the set-open-and-complete assertion, the parent insert (its insertion seals the set), the derived legacy key, the counter-based sealed-complete assertion, the witness;
//   replay (original or    fence, the visible-generation / current-revision premise, the counter-based sealed-complete assertion of the visible generation, the witness;
//   current revision)
//   settled / permitted    the verified lifecycle plan of the ONE implementation (existingPlan), with the witness inside it.
//   mutation
// -> {id, gen, outcome ('published'|'replayed' is decided by `outcomeOf(results)`; 'settled'|'mutated' are fixed), statements, insertedIndex, outcomeOf}. A typed defer (`event_stage_in_progress`) leaves the witness owed.
// Bound parameters per D1 statement are limited (the harness sees at most 98 in use); 5 per fill plus 2 shared keeps a grouped fill UPDATE within it.
// AIR-720 (second E2.2 attempt, 15 Dec 2026): D1 allows at most 5 SELECT terms in one compound statement and 100 bound parameters per statement
// (https://developers.cloudflare.com/d1/platform/limits/). A `SELECT ? ... UNION ALL SELECT ? ...` rowset of 18 terms was refused by the provider (HTTP 400, code 7500), so a bound rowset is ONE multi-row `VALUES` list: it is not a compound
// SELECT, and its width is bounded only by the variable limit. `names` become the columns of the derived table.
export const valuesRowset=(names,rows)=>"(SELECT "+names.map((name,i)=>'column'+(i+1)+' AS '+name).join(', ')+" FROM (VALUES "+Array.from({length:rows},()=>'('+names.map(()=>'?').join(',')+')').join(', ')+"))";
export const FILLS_PER_STATEMENT=18;
export const CHECKS_PER_STATEMENT=30;
export async function planStagedFinalization(env,event,{registerLegacyKey=true,authority=null,witness=[],budget=null,head=undefined,attempt=null}={}){
 const input=event&&event.detailsText!==undefined?event:validate(event,{staged:true});
 if(!input.oversize)throw fault('event_stage_not_required');
 budget=makeStageBudget(budget??STAGE_DEFAULT_CALLS);
 if(!await schemaCall(env,budget)())throw fault('event_inline_bound_exceeded');
 const route=authority??await requireD1Route(env);
 const gen=await digestOf(eventBody({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources}));
 const fence=fenceStatement(env,d1BatchCondition(route));
 const acknowledge=eventWitnessStatements(env,witness);
 if(head===undefined){budget.spend();head=await env.DB.prepare("SELECT gen,rev_digest,child_count FROM event_record WHERE id=?").bind(input.id).first();}
 // The batch is a COMMITTING step: the final batch and the read-back are reserved on the SAME budget BEFORE the caller commits, so a budget never expires after a commit. A composed caller calls
 // `reserve()` right before it runs `statements`, and `confirm(env)` afterwards.
 const reserve=()=>budget.spend(2);
 const confirm=env2=>finishLight(env2??env,input.id,null);
 const common={id:input.id,gen,reserve,confirm};
 if(!head){
  // First visibility needs THE incarnation that staged the set: an old incarnation's prepared finalization (reaped, deleted and reopened by another writer of the same digest) must not
  // acknowledge its witness on a different incarnation's set. An already visible Event is proven independently (below and by the SEALED_COMPLETE assertion), never by a token.
  if(!/^[0-9a-f]{32}$/.test(String(attempt??'')))throw fault('event_stage_attempt_required');
  const legacyKey=registerLegacyKey?legacyKeyOf(input.id,input.occurred):null;
  const statements=[fence,assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND gen=?) OR "+STAGE_OPEN_COMPLETE,[input.id,gen,input.id,gen,String(attempt)],'incomplete'),
   parentStatement(env,input,gen),env.DB.prepare('SELECT changes() AS inserted').bind()];
  if(legacyKey)statements.push(legacyKeyStatement(env,input,legacyKey,null));
  statements.push(assertStatement(env,SEALED_COMPLETE,[input.id,gen],'incomplete'),...acknowledge);
  return {...common,statements,insertedIndex:3,outcomeOf:results=>Number(results?.[3]?.results?.[0]?.inserted)===1?'published':'replayed'};
 }
 if(gen===head.gen||gen===head.rev_digest){
  const premise=gen===head.gen?assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND gen=?)",[input.id,gen],'moved'):assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND rev_digest=?)",[input.id,gen],'moved');
  return {...common,statements:[fence,premise,assertStatement(env,SEALED_COMPLETE,[input.id,head.gen],'incomplete'),...acknowledge],insertedIndex:null,outcomeOf:()=>'replayed'};
 }
 // Another body of a visible Event: the verified lifecycle plan. It needs the whole stored Event, read in budgeted pages (exact cost `snapshotCalls(child_count)`, announced before the first read).
 const state=await snapshotPaged(env,input.id,budget,head);
 if(!state)throw fault('event_record_contended');
 const plan=await existingPlan(env,state,input,gen,fence,acknowledge);
 return {...common,statements:plan.statements,insertedIndex:null,outcomeOf:()=>plan.outcome};
}
const finishLight=async(env,id,outcome)=>{
 const row=await env.DB.prepare(READ_RECORD).bind(id).first();
 if(!row)throw fault('event_record_not_read_back');
 return resultOf(row,outcome);
};
async function attemptStaged(env,input,witness,registerLegacyKey,authority,budget){
 const stagedSet=await stageEvent(env,input,{budget,authority});
 for(;;){
  const plan=await planStagedFinalization(env,input,{registerLegacyKey,authority,witness,budget,head:stagedSet.visible?stagedSet.head:null,attempt:stagedSet.attempt??null});
  // Reserved BEFORE the commit (final batch + read-back): the budget can never run out after the commit, so a committed operation is never reported as owed.
  plan.reserve();
  let results;
  try{results=await env.DB.batch(plan.statements);}
  catch(error){
   const mapped=errorOf(error).error;
   // A set that is no longer open, complete and OURS (claimed by the reaper, or reopened by another incarnation) is a lost incarnation: the retry restarts from the durable state, it is not a corrupt Event.
   throw mapped.code==='event_record_incomplete'?fault('event_record_contended'):mapped;
  }
  const outcome=plan.outcomeOf(results);
  // The operation is COMMITTED. A read-back that cannot be confirmed is reported as such, never as a failure: the next call replays and finds the witness acknowledged.
  try{return await plan.confirm(env).then(result=>({...result,outcome}));}
  catch{return {outcome,visible:true,id:input.id,committed:true,readbackUnconfirmed:true};}
 }
}

// The reaper (a NAMED writer, not wired to a schedule by this change). ONE bounded step per call: it finishes a CLAIMED set (children removed in bounded ranges, then the set row), else claims the least recently
// progressed OPEN set whose last progress is older than `olderThan`. The abandonment premise is a TIME heuristic, and it is explicitly safe to be wrong: a claim is a fenced TAKEOVER. The claim asserts at commit
// that the set is still open with the same incarnation and still that old; from then on every append and the finalization of that incarnation is refused (state), a late delete of its children is refused once
// the row is gone or reopened (state and incarnation), and a new incarnation can open only after the claimed row and all its children are gone. A paused live writer therefore loses its work and restarts; it never
// corrupts a fresh incarnation. Candidate selection reads the partial indexes (`event_stage_claimed_by_age`, `event_stage_open_by_age`) with LIMIT 1. Returns {claimed, deleted, done}; call again while `done` is false.
export const REAP_RANGE=200;
export async function reapAbandonedStage(env,{olderThan,authority=null}={}){
 if(!await stagingSchemaInstalled(env))throw fault('event_stage_schema_absent');
 const route=authority??await requireD1Route(env);
 const fence=()=>fenceStatement(env,d1BatchCondition(route));
 let set=(await env.DB.prepare(REAP_CLAIMED).first())??null;
 if(!set){
  const cutoff=String(olderThan??'');
  if(!cutoff)return {claimed:0,deleted:0,done:true};
  const candidate=(await env.DB.prepare(REAP_CANDIDATE).bind(cutoff).first())??null;
  if(!candidate)return {claimed:0,deleted:0,done:true};
  await runBatch(env,[fence(),env.DB.prepare("UPDATE event_stage SET state='claimed' WHERE event_id=? AND gen=? AND attempt=? AND state='open' AND touched_at<?").bind(candidate.event_id,candidate.gen,candidate.attempt,cutoff)]);
  set=(await env.DB.prepare("SELECT event_id,gen,attempt FROM event_stage WHERE event_id=? AND gen=? AND attempt=? AND state='claimed'").bind(candidate.event_id,candidate.gen,candidate.attempt).first())??null;
  if(!set)return {claimed:0,deleted:0,done:false};
 }
 const {event_id:id,gen,attempt}=set;
 for(const [table,columns,keyOf] of [['event_ref','role,ord',row=>[row.role,row.ord]],['event_source','kind,ord',row=>[row.kind,row.ord]]]){
  const group=table==='event_ref'?'role':'kind';
  const page=(await env.DB.prepare("SELECT "+columns+" FROM "+table+" WHERE event_id=? AND gen=? ORDER BY "+columns+" LIMIT "+REAP_RANGE).bind(id,gen).all()).results??[];
  if(!page.length)continue;
  const ranges=[];
  for(const row of page){const [g,o]=keyOf(row),last=ranges[ranges.length-1];if(last&&last.g===g)last.to=o;else ranges.push({g,from:o,to:o});}
  // The premise (this claimed incarnation) is asserted in the same batch as the deletes, so a delayed range delete cannot touch a reopened set.
  await runBatch(env,[fence(),assertStatement(env,"EXISTS (SELECT 1 FROM event_stage WHERE event_id=? AND gen=? AND attempt=? AND state='claimed')",[id,gen,attempt],'moved'),
   ...ranges.map(range=>env.DB.prepare("DELETE FROM "+table+" WHERE event_id=? AND gen=? AND "+group+"=? AND ord>=? AND ord<=?").bind(id,gen,range.g,range.from,range.to))]);
  return {claimed:1,deleted:page.length,done:false};
 }
 await runBatch(env,[fence(),env.DB.prepare("DELETE FROM event_stage WHERE event_id=? AND gen=? AND attempt=? AND state='claimed'").bind(id,gen,attempt)]);
 return {claimed:1,deleted:0,done:true};
}
export const REAP_CLAIMED="SELECT event_id,gen,attempt FROM event_stage WHERE state='claimed' ORDER BY touched_at LIMIT 1";
export const REAP_CANDIDATE="SELECT event_id,gen,attempt FROM event_stage WHERE state='open' AND touched_at<? ORDER BY touched_at LIMIT 1";

// ---- publishEvent ---------------------------------------------------------------------------------------------------------
// event: {id, type, occurredAt, phase?, details, refs:[{role, ord, sourceKind, sourceRef, title?, year?, tmdb?, rating?, previousRating?,
// ratingObservedAt?, explainedBy?, filmId?}], sources:[{kind, ord?, ref}]}. `filmId` is a canonical film.id VERIFIED by the owning domain at
// write (a foreign key refuses an unknown one); it is stored apart from the reference as written and never enters the digest. A source
// reference without a verified film.id leaves it null. An unknown key on a reference is refused: a shape that does not fit has a delivery
// gate, never a silent loss.
export async function publishEvent(env,event,{witness=[],registerLegacyKey=true,archive=null,stageBudget=null,fit=false}={}){
 const input=validate(event,{staged:!archive,fit,archive:!!archive,wide:!!archive});
 const gen=await digestOf(eventBody({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources}));
 // AIR-796: the ONE Events authority gate of every D1 publication (every type, admission and lifecycle mutation alike). Refuses before any write unless the marker proves `d1`; the
 // batch then asserts `d1` at that generation at commit (src/event-authority.js).
 // AIR-793: `archive` ({authority, legacyKey, etag, uploadedAt}) is the history import's entry: a LEGACY-fenced archive admission or lifecycle mutation (the marker must prove `r2`).
 // ONE budget for the whole publication, shared by every internal retry (a retry never resets it) and charged for the authority read too.
 const budget=input.oversize?makeStageBudget(stageBudget??STAGE_DEFAULT_CALLS):null;
 if(budget&&!archive)budget.spend();
 const authority=archive?archive.authority:await requireD1Route(env);
 for(let attempt=1;;attempt++){
  try{return await(input.oversize?attemptStaged(env,input,witness,registerLegacyKey,authority,budget):attemptOnce(env,input,gen,witness,registerLegacyKey,authority,archive));}
  catch(error){
   if(error?.code==='event_record_contended'&&attempt<MAX_ATTEMPTS)continue;
   throw error;
  }
 }
}

// AIR-783: the FIRST-VISIBILITY statements of one Event, for a producer whose own durable write must share the batch (class (a): the Letterboxd
// slot close). Nothing is executed here: the caller puts these statements in ITS batch, together with its own transition and the witness
// postconditions it asserts itself. The statements are the same ones publishEvent() uses for a first publication (parent, sources, children,
// derived legacy-key alias, then the transaction-time completeness assertion). Because the caller's transition and this Event are one
// transaction, a lost compare-and-swap of the caller rolls the Event back with it, and the guard triggers of migration 0059 make a repeat of
// the same body a no-op (RAISE(IGNORE)) and any other body under the same id a whole-batch abort (`event_identity_conflict`). The schema is
// probed here and a missing or partial one is refused before anything is planned (fail-closed). No lifecycle mutation is planned: an
// existing Event of another revision is the publisher's concern (publishEvent), never a slot close's.
export async function planEventInsert(env,event,{registerLegacyKey=true,fit=false,detailsFrom=null}={}){
 const input=validate(event,{fit:fit&&!detailsFrom,external:!!detailsFrom});
 if(input.id.length>LIVE_ID_MAX)throw fault('event_invalid_id');
 const verdict=await readEventRecordSchema(env);
 if(verdict!=='active')throw fault('event_record_schema_absent');
 // AIR-796: the same gate and the same commit-time fence as publishEvent, so a caller that builds its own batch cannot publish outside the marker.
 const authority=await requireD1Route(env);
 const gen=await digestOf(eventBody({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources}));
 const legacyKey=registerLegacyKey?legacyKeyOf(input.id,input.occurred):null;
 const statements=[fenceStatement(env,d1BatchCondition(authority)),...insertStatements(env,input,gen,legacyKey,null,detailsFrom),
  assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND (gen=? OR rev_digest=?)) AND "+COMPLETE,[input.id,gen,gen,input.id],'incomplete')];
 return {id:input.id,gen,statements};
}

async function runBatch(env,statements){
 let results;
 try{results=await env.DB.batch(statements);}
 catch(error){throw errorOf(error).error;}
 return results;
}
async function attemptOnce(env,input,gen,witness,registerLegacyKey,authority,archive=null){
 const state=await snapshot(env,input.id);
 const fence=fenceStatement(env,archive?legacyBatchCondition(authority,{allowClosed:true}):d1BatchCondition(authority));
 const acknowledge=eventWitnessStatements(env,witness);
 if(!state){
  if(!archive&&input.id.length>LIVE_ID_MAX)throw fault('event_invalid_id');
  const legacyKey=archive?archive.legacyKey:registerLegacyKey?legacyKeyOf(input.id,input.occurred):null;
  const inserts=insertStatements(env,input,gen,legacyKey,archive);
  // Index 2 reads the parent insert's own change count: this call inserted the parent (first visibility) or found it already visible. The fence is statement 0.
  const statements=[fence,inserts[0],env.DB.prepare('SELECT changes() AS inserted').bind(),...inserts.slice(1),
   assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND (gen=? OR rev_digest=?)) AND "+COMPLETE,[input.id,gen,gen,input.id],'incomplete'),...acknowledge];
  let results;
  try{results=await env.DB.batch(statements);}
  catch(error){
   const {error:failure}=errorOf(error);
   // The absence premise was read before the batch. A conflict here may only mean another admissible body became visible first: whether
   // that is a legal mutation, a settled outcome or a real conflict is decided by classifying against the visible row, so re-plan. The
   // whole batch (witness included) rolled back, so nothing was announced twice.
   if(failure.code==='event_identity_conflict'){
    let visible=null;
    try{visible=await snapshot(env,input.id);}catch{}
    if(visible)throw fault('event_record_contended');
   }
   throw failure;
  }
  const inserted=Number(results?.[2]?.results?.[0]?.inserted)===1;
  return finish(env,input.id,inserted?'published':'replayed');
 }
 const plan=await existingPlan(env,state,input,gen,fence,acknowledge);
 await runBatch(env,plan.statements);
 return finish(env,input.id,plan.outcome);
}

// The statements of an Event that is ALREADY visible, by the closed per-type table: replay (premise of the original or current revision), settled, or the permitted mutation, each with the commit-time completeness assertion.
// attemptOnce runs them as its own batch; planEventPublication hands the same statements to a caller whose durable write must share the batch (AIR-789). One implementation of the lifecycle.
async function existingPlan(env,state,input,gen,fence,acknowledge){
 const {row}=await verified(state);
 if(row.type!==input.type)throw fault('event_identity_conflict');
 const complete=assertStatement(env,COMPLETE,[input.id],'incomplete');
 // A replay of the ORIGINAL (the generation never changes, also after later revisions) or of the CURRENT revision (asserted at commit).
 if(gen===row.gen||gen===row.rev_digest){
  const premise=gen===row.gen
   ?assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND gen=?)",[input.id,gen],'moved')
   :assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND rev_digest=?)",[input.id,gen],'moved');
  return {outcome:'replayed',statements:[fence,premise,complete,...acknowledge]};
 }
 // Not a replay: a permitted next transition, a stale outcome, or a conflict. The closed per-type table:
 let plan;
 if(input.type==='discovery')plan=discoveryPlan(state,input);
 else if(input.type==='watchlist')plan=watchlistPlan(state,input);
 else throw fault('event_identity_conflict');
 const guard=assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND rev=? AND rev_digest=?)",[input.id,row.rev,row.rev_digest],'moved');
 if(plan.kind==='settled'){
  // A stale outcome is settled only if the row has really passed it, asserted at commit (Discovery: its phase is at or above the incoming
  // one; watchlist: every value the incoming body carries is already stored).
  const statements=[fence,guard];
  if(input.type==='discovery')statements.push(assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND occurred_at=? AND phase IN ("+plan.atLeast.map(()=>'?').join(',')+"))",[input.id,input.occurred,...plan.atLeast],'moved'));
  // Settled subset: grouped by column (at most CHECKS_PER_STATEMENT per statement, three bound values per check plus three shared), each group asserting the EXACT number of matching stored values under the
  // same revision premise (`guard`). A stored value that differs, or a row that is absent, makes the count short and aborts the whole batch.
  for(const key of Object.keys(COLUMN)){
   const mine=(plan.checks??[]).filter(check=>check.key===key);
   for(let at=0;at<mine.length;at+=CHECKS_PER_STATEMENT){
    const group=mine.slice(at,at+CHECKS_PER_STATEMENT);
    const binds=[];for(const check of group)binds.push(check.ref.role,check.ref.ord,check.value);
    statements.push(assertStatement(env,"(SELECT count(*) FROM event_ref r, "+valuesRowset(['role','ord','value'],group.length)+" v WHERE r.event_id=? AND r.gen=? AND r.role=v.role AND r.ord=v.ord AND r."+COLUMN[key]+"=v.value)=?",[...binds,input.id,row.gen,group.length],'moved'));
   }
  }
  return {outcome:'settled',statements:[...statements,complete,...acknowledge]};
 }
 let next,statements=[fence,guard];
 if(input.type==='discovery'){
  next=await digestOf(eventBody({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:[],sources:input.sources}));
  statements.push(env.DB.prepare("UPDATE event_record SET rev=rev+1, rev_digest=?, phase=?, details=? WHERE id=? AND rev=? AND phase=?").bind(next,input.phase,input.detailsText,row.id,row.rev,row.phase));
 }else{
  const body=currentBody(state);
  // ONE atomic revision: every fill, the revision CAS and the caller's acknowledgement share one batch. Fills are written in GROUPS of at most FILLS_PER_STATEMENT per UPDATE (a bound multi-row VALUES list joined on the
  // primary key), each followed by an exact affected-row assertion, so a missing row or a fill that no longer applies aborts the whole batch (`event_revision_moved`).
  const index=new Map(plan.fills.map(item=>[item.ref.role+'\u0000'+item.ref.ord,item]));
  const merged=body.refs.map(ref=>{const fill=index.get(ref.role+'\u0000'+ref.ord);return fill?{...ref,...fill.patch}:ref;});
  next=await digestOf({...body,refs:merged});
  for(let at=0;at<plan.fills.length;at+=FILLS_PER_STATEMENT){
   const group=plan.fills.slice(at,at+FILLS_PER_STATEMENT);
   const binds=[];
   for(const {ref,patch} of group)binds.push(ref.role,ref.ord,patch.rating??null,patch.ratingObservedAt??null,patch.explainedBy??null);
   statements.push(env.DB.prepare("UPDATE event_ref SET rating=coalesce(event_ref.rating,v.rating), rating_observed_at=coalesce(event_ref.rating_observed_at,v.observed), explained_by=coalesce(event_ref.explained_by,v.explained) FROM "+valuesRowset(['role','ord','rating','observed','explained'],group.length)+" AS v WHERE event_ref.event_id=? AND event_ref.gen=? AND event_ref.role=v.role AND event_ref.ord=v.ord").bind(...binds,row.id,row.gen),
    env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=?, 'moved'").bind(group.length));
  }
  statements.push(env.DB.prepare("UPDATE event_record SET rev=rev+1, rev_digest=? WHERE id=? AND rev=?").bind(next,row.id,row.rev));
 }
 statements.push(env.DB.prepare("INSERT INTO event_assert (ok,code) SELECT changes()=1, 'moved'").bind(),assertStatement(env,"EXISTS (SELECT 1 FROM event_record WHERE id=? AND rev=? AND rev_digest=?)",[input.id,Number(row.rev)+1,next],'moved'),complete,...acknowledge);
 return {outcome:'mutated',statements};
}

// AIR-789: the statements of ONE publication of a frozen Event, for a caller whose own checked write (the EPG checkpoint save that clears the pending mark) must share the batch. Nothing is executed. The same Events authority gate and
// commit-time fence as publishEvent; first visibility inserts, an already visible Event is replayed (asserted), settled or mutated by the one lifecycle implementation (existingPlan), each with the complete-generation assertion.
// -> {outcome:'published'|'replayed'|'settled'|'mutated', id, statements}. A conflict or a corrupt/unreadable row throws, as publishEvent does.
export async function planEventPublication(env,event,{registerLegacyKey=true}={}){
 const input=validate(event);
 const gen=await digestOf(eventBody({id:input.id,type:input.type,occurredAt:input.occurred,phase:input.phase,details:input.details,refs:input.refs,sources:input.sources}));
 const authority=await requireD1Route(env);
 const state=await snapshot(env,input.id);
 if(!state){const plan=await planEventInsert(env,event,{registerLegacyKey});return {outcome:'published',id:input.id,statements:plan.statements};}
 await verified(state);
 const fence=fenceStatement(env,d1BatchCondition(authority));
 const plan=await existingPlan(env,state,input,gen,fence,[]);
 return {outcome:plan.outcome,id:input.id,statements:plan.statements};
}

function resultOf(row,outcome){
 return {outcome,visible:true,id:row.id,seq:Number(row.seq),publishedAt:row.published_at,sortKey:row.sort_key,rev:Number(row.rev),gen:row.gen,revDigest:row.rev_digest};
}
// The result is read after the commit only to report it: the identity and times of a row never change, and the acknowledgement was
// already fenced inside the batch.
async function finish(env,id,outcome){
 const state=await snapshot(env,id);
 if(!state)throw fault('event_record_not_read_back');
 return resultOf((await verified(state)).row,outcome);
}
