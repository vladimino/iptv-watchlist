// AIR-782 / ADR 0240 decisions 3 and 6 (Accepted, option A). The READ side of the D1-owned Event schema (migration 0059).
// AIR-797 / ADR 0240 decision 10: GET /api/events (`eventPage`) calls this and only this. The merged R2 reader of src/event-publication.js is retired.
//
// Contract:
//  - SELECTs only. Nothing here writes, repairs or retries (ADR 0107); there is no external call and no R2 read.
//  - FEED: ascending immutable `sort_key`, cursor `sort_key > last` (never `seq`), optional type filter on (type, sort_key). A page is
//    PAGE_SIZE parents plus one probe row (exact "more"), then ONE batch of per-parent child reads, each a primary-key range by
//    (event_id, gen) in (role, ord) order limited to CHILD_PAGE.
//  - SHAPE: an ARCHIVE row is served in the legacy shape (no `seq`: the client's id-boundary and page-gap contract applies to imported
//    history exactly as to a legacy R2 object). A LIVE row carries `seq`. `at` is `published_at`, except for a live `canonical_producer` row, whose `at` is
//    the time of the outcome (`occurred_at`, ADR 0208 amendment of 2026-12-26); a live row also carries `occurredAt`.
//    `head.seq` and `after` are defined over origin = 'live' only (partial index), so the toast watermark never sees archive rows.
//  - CHILDREN: no fact is dropped by the page bound. An Event with more than CHILD_PAGE references returns the first CHILD_PAGE and
//    `refsMore: {role, ord}`; readEventRefs() continues strictly after that primary-key position. CHILD_PAGE is a transport bound, not a product
//    cap, and covers the complete capped legacy shapes (FILM_CAP = 100 applies to `added` and `removed` separately, so 200 for a slot Watchlist Event), so no capped legacy Event changes its list view.
//  - TITLE: the current display title is derived at read by the INJECTED canonical resolver (`titles(filmIds) -> Map(filmId -> {title, year})`),
//    asked only for references that carry a verified `film_id`. No match, an unavailable Film or a failing resolver keeps the historical text
//    as written (`title`); a differing resolved title is shown as `title` and the stored one stays in `snapshotTitle`. This module owns no
//    resolver and no title authority, and an Event never depends on a Film being resolvable.
//  - AUTHORITY (AIR-796, migration 0062): every read first proves the ONE Events authority marker is `d1` (src/event-authority.js). While it is `r2` (or the marker migration is
//    absent) every exported reader refuses with `event_authority_legacy` and an unreadable or inconsistent marker is `event_authority_unavailable`, so a D1 failure never becomes a
//    legacy R2 answer. After AIR-797 `eventPage` does not fall through to R2 either. `d1` is terminal, so one proof per request is permanent.
//  - FAIL-CLOSED: an absent, partial or unreadable schema, a failing query or an inconsistent generation is `event_record_unavailable`
//    (an explicit degraded error); there is no fallback to a legacy list in D1 mode.
//  - "Events of a Film" is the DISTINCT (event_id, gen) set of the covering index event_ref_by_film joined to the parent; its order is a sort
//    of that film's references (a temp B-tree over one film, never over the feed). That is a measurement gate, not a proven bound, and no per-Film
//    projection is added speculatively (ADR 0240 decision 6).
import {eventRecordSchemaVerdict,PROBE_SQL,INLINE_MAX_REFS} from './event-record-store.js';
import {requireD1Route} from './event-authority.js';

export const PAGE_SIZE=20;
const OUTCOME_TIMED_TYPES=Object.freeze(['canonical_producer']);
export const CHILD_PAGE=250;
export const TITLE_BATCH_MAX=PAGE_SIZE*CHILD_PAGE;
const SORT_KEY=/^\d{13}[01][A-Za-z0-9_.:-]{1,160}$/;
const FILM_ID=/^film:.{1,200}$/;
const TYPE=/^[a-z][a-z0-9_]{0,39}$/;
const ROLE=/^[a-z][a-z0-9_]{0,39}$/;

const fault=code=>{const error=new Error(code);error.code=code;return error;};
const unavailable=()=>fault('event_record_unavailable');

// ---- cursor ---------------------------------------------------------------------------------------------------------------
// Opaque to clients: base64url JSON {k: sort_key of the last emitted row}. A malformed one is `invalid_cursor` (400 at the route).
export function encodeEventCursor(sortKey){
 const bytes=new TextEncoder().encode(JSON.stringify({k:String(sortKey)}));
 let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);
 return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
export function decodeEventCursor(cursor){
 if(cursor==null||cursor==='')return null;
 let parsed;
 try{
  const padded=String(cursor).replace(/-/g,'+').replace(/_/g,'/');
  const binary=atob(padded+'==='.slice((padded.length+3)%4));
  parsed=JSON.parse(new TextDecoder().decode(Uint8Array.from(binary,char=>char.charCodeAt(0))));
 }catch{throw fault('invalid_cursor');}
 if(!parsed||typeof parsed.k!=='string'||!SORT_KEY.test(parsed.k)||Object.keys(parsed).length!==1)throw fault('invalid_cursor');
 return parsed.k;
}

// ---- database -------------------------------------------------------------------------------------------------------------
// One primary session per request, so the head and the page of one request share one snapshot.
function sessionOf(env){
 const db=env?.DB;
 if(!db)throw unavailable();
 if(typeof db.withSession!=='function')return db;
 try{return db.withSession('first-primary');}catch{throw unavailable();}
}
async function batch(db,build){
 let results,count;
 try{const statements=build();count=statements.length;results=await db.batch(statements);}catch{throw unavailable();}
 if(!Array.isArray(results)||results.length!==count)throw unavailable();
 return results.map(result=>{
  if(!result||result.success===false||result.error||!Array.isArray(result.results))throw unavailable();
  return result.results;
 });
}
function requireActive(probeRows){
 let verdict;
 try{verdict=eventRecordSchemaVerdict(probeRows[0]);}catch{throw unavailable();}
 if(verdict!=='active')throw unavailable();
}

const PARENT_COLUMNS='seq,id,type,origin,occurred_at,published_at,sort_key,gen,rev,phase,details,child_count';
const REF_COLUMNS='role,ord,source_kind,source_ref,title,year,tmdb,rating,previous_rating,rating_observed_at,explained_by,film_id';
const HEAD_SQL="SELECT max(seq) AS head_seq FROM event_record WHERE origin='live'";
// One probe row beyond the page: it proves a continuation exists, and an Event that holds more rows than it declares is never silently cut.
const REFS_SQL="SELECT "+REF_COLUMNS+" FROM event_ref WHERE event_id=? AND gen=? ORDER BY role,ord LIMIT "+(CHILD_PAGE+1);
const REFS_BEFORE_SQL="SELECT count(*) AS n FROM event_ref WHERE event_id=? AND gen=? AND (role,ord)<=(?,?)";
const REFS_AFTER_SQL="SELECT "+REF_COLUMNS+" FROM event_ref WHERE event_id=? AND gen=? AND (role,ord)>(?,?) ORDER BY role,ord LIMIT "+(CHILD_PAGE+1);

const headOf=rows=>{const seq=rows[0]?.head_seq;return seq==null?0:Number(seq);};

// ---- shaping --------------------------------------------------------------------------------------------------------------
function jsonOf(text){
 try{return JSON.parse(text);}catch{throw fault('event_record_inconsistent');}
}
function refOf(row){
 const out={role:String(row.role),ord:Number(row.ord),id:String(row.source_ref),sourceKind:String(row.source_kind),title:row.title??null,
  year:row.year==null?null:row.year,tmdb:row.tmdb??null,filmId:row.film_id??null};
 if(row.rating!=null)out.rating=Number(row.rating);
 if(row.previous_rating!=null)out.previousRating=Number(row.previous_rating);
 if(row.rating_observed_at!=null)out.ratingObservedAt=String(row.rating_observed_at);
 if(row.explained_by!=null)out.explainedBy=jsonOf(row.explained_by);
 return out;
}
// A parent in its served shape. Details are spread first, so a stored key never overrides identity or time.
// Fields the reader alone owns. A stored details key of one of these names is never served: an archive row must not gain a `seq` or
// `occurredAt` (the legacy observation boundary), and no `phase` or continuation can be invented. Every other historical key is preserved. A
// non-object details value (an array or a scalar; null carries nothing) is kept whole under the envelope key `details`, never silently dropped.
// An OBJECT body's own `details` key is business data (the Ratings contract carries one, null included) and is preserved like any other.
export const RESERVED_FIELDS=Object.freeze(['id','type','at','rev','seq','occurredAt','phase','refs','refsMore','origin']);
// Own-property copy: assigning a parsed `__proto__` key would set the prototype and bring inherited observation fields back.
const put=(target,key,value)=>Object.defineProperty(target,key,{value,enumerable:true,writable:true,configurable:true});
function eventOf(row,refs,more){
 const stored=jsonOf(row.details),event={};
 if(stored&&typeof stored==='object'&&!Array.isArray(stored)){for(const key of Object.keys(stored))if(!RESERVED_FIELDS.includes(key))put(event,key,stored[key]);}
 else if(stored!==null)put(event,'details',stored);
 Object.assign(event,{id:String(row.id),type:String(row.type),at:String(row.origin==='live'&&OUTCOME_TIMED_TYPES.includes(row.type)?row.occurred_at:row.published_at),rev:Number(row.rev)});
 if(row.origin==='live'){event.seq=Number(row.seq);event.occurredAt=String(row.occurred_at);}
 if(row.phase!=null)event.phase=String(row.phase);
 event.refs=refs;
 if(more)event.refsMore=more;
 return event;
}
const positionOf=ref=>ref?{role:ref.role,ord:ref.ord}:{role:'',ord:-1};

// The first CHILD_PAGE references of EVERY parent (a declared-zero one included, so damage there is found too): one batch of primary-key range reads with one probe row each (one query for the per-invocation
// limit) and, per parent, the CURRENT revision read in the SAME transaction. The parent row was read in the preceding batch; a fill-once mutation (a revision bump that changes child data in place under the same
// generation) between the two reads would serve a small Event with children of another revision and no continuation to refuse it, so a moved revision is refused here too (`event_record_moved`).
async function readChildren(db,parents){
 const sets=parents.length?await batch(db,()=>parents.flatMap(row=>[db.prepare(REFS_SQL).bind(String(row.id),String(row.gen)),db.prepare("SELECT rev FROM event_record WHERE id=?").bind(String(row.id))])):[];
 const byId=new Map();
 parents.forEach((row,index)=>{
  const rows=sets[index*2],count=Number(row.child_count);
  if(Number(sets[index*2+1][0]?.rev)!==Number(row.rev))throw fault('event_record_moved');
  // Complete or a fault: a count of at most one page must match exactly (a short set, an extra row, damage under a declared zero), and a larger
  // one must fill the page and the probe. A set is never served as if it were whole.
  if(count<=CHILD_PAGE?rows.length!==count:rows.length!==CHILD_PAGE+1)throw fault('event_record_inconsistent');
  const refs=rows.slice(0,CHILD_PAGE).map(refOf);
  byId.set(String(row.id),{refs,more:count>CHILD_PAGE?positionOf(refs[refs.length-1]):null});
 });
 return byId;
}

// Titles: the injected canonical resolver by verified film_id only. Failure or no answer is presentation, never an error.
async function presentTitles(events,titles){
 if(typeof titles!=='function')return;
 const ids=new Set();
 for(const event of events)for(const ref of event.refs)if(ref.filmId&&FILM_ID.test(ref.filmId))ids.add(ref.filmId);
 if(!ids.size||ids.size>TITLE_BATCH_MAX)return;
 let resolved;
 try{resolved=await titles([...ids]);}catch{return;}
 if(!(resolved instanceof Map))return;
 for(const event of events)for(const ref of event.refs){
  const hit=ref.filmId?resolved.get(ref.filmId):null;
  if(!hit||typeof hit.title!=='string'||!hit.title)continue;
  if(hit.title!==ref.title){ref.snapshotTitle=ref.title;ref.title=hit.title;}
  if(Number.isInteger(hit.year))ref.year=hit.year;
 }
}

async function assemble(db,parents,titles){
 const children=await readChildren(db,parents);
 const events=parents.map(row=>{
  const set=children.get(String(row.id));
  return eventOf(row,set?.refs??[],set?.more??null);
 });
 await presentTitles(events,titles);
 return events;
}

function pageOf(parents,limit){
 const rows=parents.slice(0,limit);
 return {rows,more:parents.length>limit};
}
function cursorOf(rows,more){
 return more&&rows.length?encodeEventCursor(rows[rows.length-1].sort_key):null;
}
const limitOf=value=>{
 if(value==null)return PAGE_SIZE;
 const number=Number(value);
 if(!Number.isInteger(number)||number<1||number>PAGE_SIZE)throw fault('invalid_limit');
 return number;
};

// ---- the feed ---------------------------------------------------------------------------------------------------------------
// readEventFeed(env, {cursor, type, limit, titles}) -> {events, cursor, head:{seq}}. cursor null when exhausted.
export async function readEventFeed(env,{cursor=null,type=null,limit=null,titles=null,filmIds=null}={}){
 const after=decodeEventCursor(cursor),size=limitOf(limit);
 if(type!=null&&!TYPE.test(String(type)))throw fault('invalid_type');
 await requireD1Route(env);
 const db=sessionOf(env);
 const where=[],binds=[];
 if(after!==null){where.push('sort_key > ?');binds.push(after);}
 if(type!=null){where.push('type = ?');binds.push(String(type));}
 // AIR-1087: only Events that reference one of these canonical Films (any role) in their current generation.
 if(filmIds!==null){where.push('EXISTS (SELECT 1 FROM event_ref r WHERE r.event_id=event_record.id AND r.gen=event_record.gen AND r.film_id IN (SELECT value FROM json_each(?)))');binds.push(JSON.stringify(filmIds));}
 const sql="SELECT "+PARENT_COLUMNS+" FROM event_record"+(where.length?' WHERE '+where.join(' AND '):'')+" ORDER BY sort_key LIMIT "+(size+1);
 const [probe,head,parents]=await batch(db,()=>[db.prepare(PROBE_SQL).bind(),db.prepare(HEAD_SQL).bind(),db.prepare(sql).bind(...binds)]);
 requireActive(probe);
 const {rows,more}=pageOf(parents,size);
 return {events:await assemble(db,rows,titles),cursor:cursorOf(rows,more),head:{seq:headOf(head)}};
}

// ---- live catch-up -----------------------------------------------------------------------------------------------------------
// readEventsAfter(env, {after, limit, titles}) -> {events, head:{seq}, more}. Ascending live seq above `after`, never past this request's head.
// Archive rows are not in it. A row with a lower seq than `after` is not returned, and a seq gap is not a defect.
export async function readEventsAfter(env,{after,limit=null,titles=null}={}){
 if(!/^\d{1,15}$/.test(String(after??'')))throw fault('invalid_cursor');
 const size=limitOf(limit);
 await requireD1Route(env);
 const db=sessionOf(env);
 const [probe,head]=await batch(db,()=>[db.prepare(PROBE_SQL).bind(),db.prepare(HEAD_SQL).bind()]);
 requireActive(probe);
 const top=headOf(head);
 if(top<=Number(after))return {events:[],head:{seq:top},more:false};
 const [parents]=await batch(db,()=>[db.prepare("SELECT "+PARENT_COLUMNS+" FROM event_record WHERE origin='live' AND seq > ? AND seq <= ? ORDER BY seq LIMIT "+(size+1)).bind(Number(after),top)]);
 const {rows,more}=pageOf(parents,size);
 return {events:await assemble(db,rows,titles),head:{seq:top},more};
}

// ---- Events of a Film ---------------------------------------------------------------------------------------------------------
// readFilmEvents(env, {filmId, cursor, limit, titles}): the distinct Events that reference the canonical film.id, in the feed order. An Event
// that references the film in several roles or ordinals counts once. The cursor is the feed's sort_key keyset, applied after the dedup.
export const FILM_EVENTS_SQL=(after)=>"SELECT "+PARENT_COLUMNS.split(',').map(column=>'e.'+column).join(',')
 +" FROM (SELECT DISTINCT event_id,gen FROM event_ref WHERE film_id=?) r JOIN event_record e ON e.id=r.event_id AND e.gen=r.gen"
 +(after?" WHERE e.sort_key > ?":"")+" ORDER BY e.sort_key LIMIT ";
export async function readFilmEvents(env,{filmId,cursor=null,limit=null,titles=null}={}){
 if(!FILM_ID.test(String(filmId??'')))throw fault('invalid_film');
 const after=decodeEventCursor(cursor),size=limitOf(limit);
 await requireD1Route(env);
 const db=sessionOf(env);
 const binds=after===null?[String(filmId)]:[String(filmId),after];
 const [probe,head,parents]=await batch(db,()=>[db.prepare(PROBE_SQL).bind(),db.prepare(HEAD_SQL).bind(),db.prepare(FILM_EVENTS_SQL(after!==null)+(size+1)).bind(...binds)]);
 requireActive(probe);
 const {rows,more}=pageOf(parents,size);
 return {events:await assemble(db,rows,titles),cursor:cursorOf(rows,more),head:{seq:headOf(head)}};
}

// ---- child continuation -------------------------------------------------------------------------------------------------------
// readEventRefs(env, {id, role, ord, titles}) -> {refs, more}: the references of the CURRENT generation of one Event strictly after the primary-key
// position (role, ord) a page returned as `refsMore`; `more` is the next position or null. Start with {role:'', ord:-1}.
export async function readEventRefs(env,{id,role='',ord=-1,titles=null,expectRev=null}={}){
 if(!/^[A-Za-z0-9_.:-]{1,160}$/.test(String(id??''))||(role!==''&&!ROLE.test(String(role)))||!Number.isInteger(ord)||ord<-1)throw fault('invalid_cursor');
 await requireD1Route(env);
 const db=sessionOf(env);
 const [probe,parent]=await batch(db,()=>[db.prepare(PROBE_SQL).bind(),db.prepare("SELECT id,gen,rev,child_count FROM event_record WHERE id=?").bind(String(id))]);
 requireActive(probe);
 if(!parent.length)return null;
 // AIR-720 (second review, P1.1a): a caller that pinned the revision of the page it holds refuses a MOVED revision (a fill-once mutation changed child data in place under the same generation) instead of joining pages of two revisions.
 if(expectRev!==null&&Number(parent[0].rev)!==Number(expectRev))throw fault('event_record_moved');
 // The parent is read first; its revision is the pin when the caller supplied none. The page, the revision and the completeness evidence are then read in ONE batch (one transaction), so a fill-once mutation
 // between the parent read and the child read can never mix two revisions.
 // Completeness: an inline set (declared within the inline bound) is verified by the count before the position, a primary-key range inside one generation bounded by that bound. A STAGED set (declared above
 // the bound) is verified by the sealed set's own counters (the parent's insertion sealed it with every declared child appended), so a deep page costs the page, never the prefix.
 const gen=String(parent[0].gen),declared=Number(parent[0].child_count),pin=expectRev!==null?Number(expectRev):Number(parent[0].rev),stagedSet=declared>INLINE_MAX_REFS;
 const [before,rows,fence,seal]=await batch(db,()=>[
  stagedSet?db.prepare("SELECT 0 AS n").bind():db.prepare(REFS_BEFORE_SQL).bind(String(id),gen,String(role),Number(ord)),
  db.prepare(REFS_AFTER_SQL).bind(String(id),gen,String(role),Number(ord)),
  db.prepare("SELECT rev FROM event_record WHERE id=?").bind(String(id)),
  stagedSet?db.prepare("SELECT refs_appended,state FROM event_stage WHERE event_id=? AND gen=?").bind(String(id),gen):db.prepare("SELECT 1 AS skip WHERE 0").bind()]);
 if(Number(fence[0]?.rev)!==pin)throw fault('event_record_moved');
 if(stagedSet){
  if(!seal.length||seal[0].state!=='sealed'||Number(seal[0].refs_appended)!==declared)throw fault('event_record_inconsistent');
 }
 const prior=Number(before[0]?.n);
 if(!Number.isInteger(prior))throw unavailable();
 const total=prior+rows.length;
 if(!stagedSet&&(rows.length>CHILD_PAGE?total>declared:total!==declared))throw fault('event_record_inconsistent');
 const page=rows.slice(0,CHILD_PAGE),refs=page.map(refOf);
 const more=rows.length>CHILD_PAGE?positionOf(refs[refs.length-1]):null;
 const holder=[{refs}];
 await presentTitles(holder,titles);
 return {refs,more};
}
