// ADR 0079, ADR 0162. The published programme generation, its pointer, show rows and
// watchlist membership. The nine tables plus the marker are the authority.
// 0008 runs only after the prediction contract is version 7, and it leaves
// version 8. Only mode d1 with cutover open is served: a marker in mode r2 or with
// cutover held, a partly installed set of tables, a published table below version 8,
// no tables at all, a missing binding and a bound database with no schema_contract all
// fail closed with published_epg_unavailable, never as a read of the R2 generation.
// The explicit local stand-in is the caller setting PUBLISHED_EPG_DB_OPTIONAL to
// standin: it serves the R2 generation when the domain is not installed at all, that is no
// binding, no schema_contract, or a contract below 8 with none of the tables. Mode d1 with cutover open reads and
// writes these tables and does not fall back to a different R2 generation.
// This module does not import. The Worker bundle wraps it.
// The publisher uses the Worker binding's batch. It does not send the offline
// REST body, and it does not write Film, candidate or prediction rows.
import {readSchemaFact} from './schema-fact.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {ACTIVE_PROFILE_SQL} from './prediction-profile-store.js';

export const CHUNK_STATEMENTS=950;
export const CHUNK_BYTES=1000000;
export const MAX_STATEMENT_BYTES=90000;
export const DOCUMENT_BYTES=60000;
export const CLAIM_TTL_MS=15*60*1000;
const POINTER_KEY='epg/published-generation.json';
const PROGRAMME_KEY='programme.json';
const WATCHLIST_KEY='watchlist.json';
const FENCE_SQL='UPDATE published_epg_cas SET ok=changes() WHERE id=1';
// AIR-348 / ADR 0100. An EPG executor or external-path commit carries `epgFence: {revision}`: the revision of the executor
// `mode` document as read at admission (null: no document yet, the default external mode). The commit batch asserts it in
// its own statement, so a commit admitted before the owner closed admission cannot land after it. ok=0 trips CHECK (ok = 1).
function epgFenceStatements(fence){
 if(fence==null)return [];
 if(!(fence.revision===null||(Number.isInteger(fence.revision)&&fence.revision>=1)))throw failed('published_epg_fence');
 return [["UPDATE published_epg_cas SET ok=CASE WHEN (SELECT COUNT(*) FROM epg_orchestration_document WHERE key='mode' AND (? IS NULL OR revision=?))=? THEN 1 ELSE 0 END WHERE id=1",[fence.revision,fence.revision,fence.revision===null?0:1]]];
}
// The optional commit guard of a replace: an array of [sql, params] (at most 8 statements, at most 100 bound values each). Anything else is a fence failure, never silently ignored.
function commitGuards(guards){
 if(guards==null)return [];
 if(!Array.isArray(guards)||guards.length>8||!guards.every(item=>Array.isArray(item)&&typeof item[0]==='string'&&Array.isArray(item[1])&&item[1].length<=100))throw failed('published_epg_fence');
 return guards;
}
const RESERVED_STATEMENTS=3;
const SHOW_SQL='INSERT INTO published_epg_stage_row (programme_run_id,chunk_index,ordinal,kind,item_ordinal,film_id,channel_id,channel,start_ms,end_ms,epg_title,basis,match_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)';
const SHOW_REFS_SQL='INSERT INTO published_epg_stage_row (programme_run_id,chunk_index,ordinal,kind,item_ordinal,film_id,channel_id,channel,start_ms,end_ms,epg_title,basis,match_reason,source_lid,source_tmdb) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
// AIR-851 / ADR 0248. The exact bytes the typed references add to one show statement, derived from the accepted inputs and independent of the setting: the extra SQL text, the source LID (the show's film id when it
// is alphanumeric, exactly `memberSourceRefs`, else NULL = 4 bytes; a bound parameter costs its UTF-8 bytes + 2) and the source TMDB id (at most 12 digits + 2, else NULL). It is an upper bound of the real widening, so a chunk
// packed with it always fits the cap once widened, for every valid LID length. The chunk layout reserves it, so boundaries never depend on the mode.
const encoder=new TextEncoder();
export function showRefsReserve(filmId){
 const id=filmId==null?'':String(filmId);
 const lid=/^[A-Za-z0-9]+$/.test(id)?encoder.encode(id).length+2:4;
 return encoder.encode(SHOW_REFS_SQL).length-encoder.encode(SHOW_SQL).length+lid+14;
}
const TABLES=['published_epg_authority','published_epg_cas','published_epg_generation','published_epg_document','published_epg_member','published_epg_show','published_epg_stage','published_epg_stage_chunk','published_epg_stage_row'];
const MARKER_SQL='SELECT mode, cutover, programme_run_id AS programmeRunId, generation, mirror_programme_run_id AS mirrorProgrammeRunId, mirror_etag AS mirrorEtag, watchlist_generation AS watchlistGeneration, mirror_watchlist_etag AS mirrorWatchlistEtag FROM published_epg_authority WHERE id=1';
const CONTRACT_SQL='SELECT version FROM schema_contract WHERE id=1';
const INVENTORY_SQL="SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'published_epg%'";
const NO_SUCH_TABLE=/no such table/i;

export function generationObjectKey(runId,name){return 'epg/generations/'+runId+'/'+name;}

// A caught storage error is a TEMPORARY outage only when its own text names a transport, timeout or overload failure. An unknown error, a missing table or column,
// a schema, syntax or constraint error is structural and stays a hard refusal. The same function is kept in src/published-epg.js, src/discovery-authority.js and src/film-person-authority.js (tests/mirror-fault-classifier.mjs asserts they agree).
const STRUCTURAL_STORAGE_ERROR=/no such (table|column)|has no column|syntax error|SQLITE_ERROR|SQLITE_CONSTRAINT|constraint failed|datatype mismatch|malformed|no such|not authorized|SQLITE_AUTH|SQLITE_READONLY|SQLITE_CORRUPT/i;
const TRANSIENT_STORAGE_ERROR=/overloaded|timed? ?out|timeout|network connection lost|connection (lost|reset|closed)|temporar|too many requests|try again|SQLITE_BUSY|database is locked|durable object.*(reset|overloaded)|internal error|service unavailable|storage operation exceeded/i;
export function transientStorageCause(cause){
 const text=String(cause?.message??cause??'');
 if(!text||STRUCTURAL_STORAGE_ERROR.test(text))return false;
 return TRANSIENT_STORAGE_ERROR.test(text);
}
function failed(code,cause){const error=new Error(code);error.code=code;if(cause){error.cause=cause;if(transientStorageCause(cause))error.temporary=true;}return error;}
function binding(db){return typeof db?.prepare==='function';}
function database(env){return env&&typeof env.prepare==='function'?env:env?.DB;}
async function one(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).first())??null;
 return (await db.get(sql,params))??null;
}
async function many(db,sql,params=[]){
 if(binding(db))return (await db.prepare(sql).bind(...params).all()).results||[];
 return (await db.all(sql,params))||[];
}
async function fenced(db,statements){
 if(typeof db.batch!=='function')throw failed('published_epg_unavailable');
 if(statements.some(([,params])=>params.length>100))throw failed('published_epg_unavailable');
 const prepared=statements.map(([sql,params])=>db.prepare(sql).bind(...params));
 try{await db.batch(prepared);}
 catch(error){
  const message=String(error?.message||error);
  if(/CHECK constraint failed/i.test(message))throw failed('published_epg_fence',error);
  if(/UNIQUE constraint failed/i.test(message))throw failed('published_epg_conflict',error);
  throw failed('published_epg_unavailable',error);
 }
}
function bytesOf(sql,params){
 let size=new TextEncoder().encode(sql).length;
 for(const value of params)size+=value==null?4:new TextEncoder().encode(String(value)).length+2;
 return size;
}
async function digest(text){
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
 return [...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
function splitText(text,maxBytes){
 const encoded=new TextEncoder().encode(text);
 const parts=[];
 let start=0;
 while(start<encoded.length){
  let end=Math.min(encoded.length,start+maxBytes);
  if(end<encoded.length){while(end>start&&(encoded[end]&0b11000000)===0b10000000)end--;if(end===start)throw failed('published_epg_programme');}
  parts.push(new TextDecoder().decode(encoded.subarray(start,end)));
  start=end;
 }
 if(!parts.length)parts.push('');
 return parts;
}
function requiredId(film,code){
 const id=film?.id==null?'':String(film.id);
 if(!id)throw failed(code);
 return id;
}

// The live programme stores start/end. The repository contract stores startMs/endMs.
// A film with no shows, or shows: [], is an explicit empty list: a member and no show rows.
// AIR-846 / ADR 0248 decisions 2 and 12. The typed source reference of a member's show, only when `withRefs` is true (default false: the result is byte for byte what it was).
// `sourceLid` is the member's Letterboxd id as the page read it (`id: identity.lid`), never derived from a `tmdb_<n>` catalog id; `sourceTmdb` is set only under the page's trust
// rule (`trustedMovieTmdb`: a positive integer id whose `tmdbLink` resolved to that very movie). Nothing is guessed: a member without that evidence gets NULL for that reference.
export function memberSourceRefs(film){
 const id=film?.id==null?'':String(film.id);
 const tmdb=film?.tmdbId==null?'':String(film.tmdbId),link=film?.tmdbLink;
 const trusted=/^[1-9]\d{0,11}$/.test(tmdb)&&link?.status==='resolved'&&link.link?.type==='movie'&&String(link.link.id)===tmdb;
 return {sourceLid:/^[A-Za-z0-9]+$/.test(id)?id:null,sourceTmdb:trusted?tmdb:null};
}
export function programmeShows(films,withRefs=false){
 const shows=[];
 for(const film of films||[]){
  const filmId=requiredId(film,'published_epg_film');
  const seen=new Set();
  for(const show of Array.isArray(film.shows)?film.shows:[]){
   const start=Number(show?.startMs??show?.start);
   const channelId=show?.channelId==null?'':String(show.channelId);
   if(!channelId||!Number.isFinite(start))throw failed('published_epg_show');
   const key=channelId+'\n'+start;
   if(seen.has(key))continue;
   seen.add(key);
   const end=show.endMs??show.end??null;
   shows.push({filmId,channelId,channel:show.channel??null,startMs:start,endMs:end==null||!Number.isFinite(Number(end))?null:Number(end),epgTitle:show.epgTitle??null,basis:show.basis??null,matchReason:show.matchReason??null,...(withRefs?memberSourceRefs(film):{})});
  }
 }
 return shows;
}
function membersOf(kind,films){
 const seen=new Set();
 return (films||[]).map((film,ordinal)=>{
  const filmId=requiredId(film,'published_epg_film');
  if(seen.has(filmId))throw failed('published_epg_conflict');
  seen.add(filmId);
  return {kind,ordinal,filmId};
 });
}
function documentRows(kind,text){
 return splitText(text,DOCUMENT_BYTES).map((part,ordinal)=>({kind:'document',docKind:kind,ordinal,text:part}));
}
function logicalRows(programme,watchlist,programmeText,watchlistText,withRefs=false){
 const programmeFilms=Array.isArray(programme?.films)?programme.films:null;
 const watchFilms=Array.isArray(watchlist?.films)?watchlist.films:null;
 if(!programmeFilms)throw failed('published_epg_programme');
 if(!watchFilms)throw failed('published_epg_watchlist');
 const members=[...membersOf('programme',programmeFilms),...membersOf('watchlist',watchFilms)];
 const shows=programmeShows(programmeFilms,withRefs);
 // ADR 0333 decision 8: the showings the scan read for the owner's live answers.
 const correctionSlots=Array.isArray(programme.correctionSlots)?programme.correctionSlots:[];
 const documents=[...documentRows('programme',programmeText),...documentRows('watchlist',watchlistText)];
 return {members,shows,documents,correctionSlots};
}
function statementFor(stageId,chunk,ordinal,row){
 if(row.kind==='member')return ['INSERT INTO published_epg_stage_row (programme_run_id,chunk_index,ordinal,kind,doc_kind,item_ordinal,film_id) VALUES (?,?,?,?,?,?,?)',[stageId,chunk,ordinal,'member',row.memberKind,row.ordinal,row.filmId]];
 // AIR-846: only a row that carries the typed references (the setting is on AND the columns are present) uses the extended statement; every other row is the statement it always was.
 if(row.kind==='show'&&Object.prototype.hasOwnProperty.call(row,'sourceLid'))return [SHOW_REFS_SQL,[stageId,chunk,ordinal,'show',ordinal,row.filmId,row.channelId,row.channel,row.startMs,row.endMs,row.epgTitle,row.basis,row.matchReason,row.sourceLid??null,row.sourceTmdb??null]];
 if(row.kind==='show')return [SHOW_SQL,[stageId,chunk,ordinal,'show',ordinal,row.filmId,row.channelId,row.channel,row.startMs,row.endMs,row.epgTitle,row.basis,row.matchReason]];
 return ['INSERT INTO published_epg_stage_row (programme_run_id,chunk_index,ordinal,kind,doc_kind,item_ordinal,payload_json) VALUES (?,?,?,?,?,?,?)',[stageId,chunk,ordinal,'document',row.docKind,row.ordinal,row.text]];
}
function pack(stageId,rows,statementCap,byteCap,reserveRefs=true){
 if(statementCap<=RESERVED_STATEMENTS)throw failed('published_epg_unavailable');
 const chunks=[];
 let current=[];
 let bytes=2048;
 const room=statementCap-RESERVED_STATEMENTS;
 const push=()=>{if(current.length)chunks.push(current);current=[];bytes=2048;};
 rows.forEach((row,index)=>{
  const statement=statementFor(stageId,chunks.length,current.length,legacyRow(row));
  const size=bytesOf(statement[0],statement[1]);
  if(size>MAX_STATEMENT_BYTES)throw failed('published_epg_show');
  const reserve=reserveRefs&&row.kind==='show'?showRefsReserve(row.filmId):0;
  if(current.length>=room||bytes+size+reserve>byteCap)push();
  const placed=statementFor(stageId,chunks.length,current.length,legacyRow(row));
  const placedSize=bytesOf(placed[0],placed[1])+reserve;
  current.push({row,statement:placed,index});
  bytes+=placedSize;
 });
 push();
 if(!chunks.length)chunks.push([]);
 return chunks;
}

// AIR-846 (review P1): chunk identity and boundaries come from the legacy projection only (so a stage resumes whatever its mode). The extended statements are wider, so before a stage may carry
// references every statement and chunk is measured as it would really be sent, against the same caps as the legacy layout (MAX_STATEMENT_BYTES per statement, `byteCap` per chunk batch).
// A stage whose layout cannot take them stays reference-less as a whole: reliable publication is never traded for reference coverage. The answer depends only on the rows and the caps.
// AIR-851: returns null when the layout fits, else the bounded reason (`layout_statement` or `layout_bytes`) so a reference-less stage is never silent.
function layoutMisfit(stageId,chunks,byteCap){
 for(let index=0;index<chunks.length;index++){
  const chunk=chunks[index];
  let bytes=2048;
  for(let ordinal=0;ordinal<chunk.length;ordinal++){
   const statement=statementFor(stageId,index,ordinal,chunk[ordinal].row);
   const size=bytesOf(statement[0],statement[1]);
   if(size>MAX_STATEMENT_BYTES)return 'layout_statement';
   bytes+=size;
  }
  if(bytes>byteCap)return 'layout_bytes';
 }
 return null;
}

export function advancedFence(before,after){
 const left=/^d1:(\d+):(.*)$/.exec(String(before??''));
 const right=/^d1:(\d+):(.*)$/.exec(String(after??''));
 if(!left||!right||left[2]!==right[2])return false;
 return Number(right[1])===Number(left[1])+1;
}

function serveOpenMarker(row,version){
 if(!(Number(version)>=8))throw failed('published_epg_unavailable');
 // ADR 0162: only d1 / open is served. The retired cutover left r2 and held states behind; a restored marker in either is refused, not read as the R2 mirrors.
 if(!row||row.mode!=='d1'||row.cutover!=='open')throw failed('published_epg_unavailable');
 return {mode:'d1',cutover:'open',tables:true,version:Number(version),ready:true,programmeRunId:row.programmeRunId??null,generation:Number(row.generation),mirrorProgrammeRunId:row.mirrorProgrammeRunId??null,mirrorEtag:row.mirrorEtag??null,watchlistGeneration:Number(row.watchlistGeneration),mirrorWatchlistEtag:row.mirrorWatchlistEtag??null};
}

export async function readAuthority(db){
 const target=database(db);
 if(!target){
  if(db?.PUBLISHED_EPG_DB_OPTIONAL==='standin')return {mode:'r2',tables:false,version:null,ready:false};
  throw failed('published_epg_unavailable');
 }
 const standin=db?.PUBLISHED_EPG_DB_OPTIONAL==='standin';
 // AIR-903. Consumer GETs pin through currentGeneration → this function. sqlite_master LIKE 'published_epg%'
 // scans the whole catalogue (~1000 rows_read) on every Finds/view GET and is the live wrap of a D1 10s-window
 // overload as published_epg_unavailable. The installed production marker is a bound PK SELECT; missing tables
 // fall through to the inventory so stand-in vs partial-install stays the same. A later document read still
 // fail-closes if a sibling published table is absent. GET writes nothing.
 try{
  const row=await one(target,MARKER_SQL);
  let version;
  try{version=(await one(target,CONTRACT_SQL))?.version??null;}
  catch(error){throw failed('published_epg_unavailable',error);}
  return serveOpenMarker(row,version);
 }catch(error){
  if(error?.code==='published_epg_unavailable')throw error;
  if(!NO_SUCH_TABLE.test(String(error?.message||error?.cause?.message||error)))throw failed('published_epg_unavailable',error);
 }
 // The published tables are inventoried only when the marker table is absent, so that no stand-in path below can
 // serve R2 over a partly installed domain, whatever the contract says.
 let names;
 try{names=(await many(target,INVENTORY_SQL)).map(row=>row.name);}
 catch(error){throw failed('published_epg_unavailable',error);}
 const tables=TABLES.every(name=>names.includes(name));
 if(!tables&&names.length>0)throw failed('published_epg_unavailable');
 let version;
 try{version=(await one(target,CONTRACT_SQL))?.version??null;}
 catch(error){
  if(!tables&&NO_SUCH_TABLE.test(String(error?.message||error))&&standin)return {mode:'r2',tables:false,version:null,ready:false};
  throw failed('published_epg_unavailable',error);
 }
 if(!tables){
  const numeric=Number(version);
  if(!standin)throw failed('published_epg_unavailable');
  if(version==null||!Number.isFinite(numeric))return {mode:'r2',tables:false,version:null,ready:false};
  // A contract at 8 or later declares the domain installed: none of its tables is a broken install, not an uninstalled domain.
  if(numeric>=8)throw failed('published_epg_unavailable');
  return {mode:'r2',tables:false,version:numeric,ready:false};
 }
 if(!(Number(version)>=8))throw failed('published_epg_unavailable');
 let row;
 try{row=await one(target,MARKER_SQL);}
 catch(error){throw failed('published_epg_unavailable',error);}
 return serveOpenMarker(row,version);
}

export async function currentGeneration(env){
 const authority=await readAuthority(env);
 if(!authority.ready)return null;
 const programmeRunId=authority.programmeRunId;
 return {authority:'d1',programmeRunId,phase:programmeRunId?'published':null,generation:authority.generation,fence:'d1:'+authority.generation+':'+(programmeRunId||''),mirrorProgrammeRunId:authority.mirrorProgrammeRunId,mirrorEtag:authority.mirrorEtag,mirrorWatchlistEtag:authority.mirrorWatchlistEtag,watchlistGeneration:authority.watchlistGeneration,mirrors:{aligned:!!programmeRunId&&authority.mirrorProgrammeRunId===programmeRunId&&!!authority.mirrorEtag&&!!authority.mirrorWatchlistEtag}};
}

export async function readDocument(env,programmeRunId,kind){
 if(kind!=='programme'&&kind!=='watchlist')throw failed('published_epg_programme');
 const db=database(env);
 let rows;
 try{rows=await many(db,'SELECT ordinal, payload_json FROM published_epg_document WHERE programme_run_id=? AND kind=? ORDER BY ordinal',[programmeRunId,kind]);}
 catch(error){throw failed('published_epg_unavailable',error);}
 if(!rows.length)return null;
 let text='';
 for(let index=0;index<rows.length;index++){if(Number(rows[index].ordinal)!==index)throw failed('published_epg_unavailable');text+=rows[index].payload_json;}
 try{return JSON.parse(text);}
 catch{throw failed('published_epg_unavailable');}
}
// AIR-976 / ADR 0267. Finds carry-over between the pin and the replay. Until the pinned run has completed its own first Discovery replay lap (the write-once mark
// `published_epg_generation.discovery_replayed_at`), the three readers of discovery rows (the Finds page and its shows, the completed read, the shows signature) also take the
// catalog rows of the newest strictly older MARKED run. A carried row is a `tmdb_<n>` catalog key at a (channel, start) the pinned run does not hold in any basis, and never a Film
// the pinned run holds as a member (by key or by a trusted Letterboxd-TMDB claim). The pinned run always wins an address. A request resolves the pair (pinned, carry or null) ONCE.
// With the column absent, the pinned run marked, or no marked older run, the carry is null and every reader runs the statement it ran before.
const CARRY_PROBE_SQL="SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at'";
const CARRY_PICK_SQL="SELECT CASE WHEN (SELECT discovery_replayed_at FROM published_epg_generation WHERE programme_run_id=?) IS NOT NULL THEN NULL ELSE (SELECT g.programme_run_id FROM published_epg_generation g WHERE g.discovery_replayed_at IS NOT NULL AND (g.created_at,g.programme_run_id)<(SELECT created_at,programme_run_id FROM published_epg_generation WHERE programme_run_id=?) ORDER BY g.created_at DESC,g.programme_run_id DESC LIMIT 1) END AS carry";
export async function resolveCarryOver(env,programmeRunId){
 if(!programmeRunId)return null;
 const db=database(env);
 if(!db)return null;
 try{
  const present=await one(db,CARRY_PROBE_SQL);
  if(Number(present?.n)!==1)return null;
  const row=await one(db,CARRY_PICK_SQL,[programmeRunId,programmeRunId]);
  return typeof row?.carry==='string'&&row.carry&&row.carry!==programmeRunId?row.carry:null;
 }catch(error){throw failed('published_epg_unavailable',error);}
}
const carryOccupied=a=>`NOT EXISTS (SELECT 1 FROM published_epg_show o INDEXED BY published_epg_show_by_generation WHERE o.programme_run_id=? AND o.start_ms=${a}.start_ms AND o.channel_id=${a}.channel_id)`;
const carryNotMember=a=>`${a}.film_id NOT IN (SELECT film_id FROM published_epg_member WHERE programme_run_id=?) AND NOT EXISTS (SELECT 1 FROM film_external_id tmdb CROSS JOIN film_external_id lid ON lid.film_id=tmdb.film_id AND lid.scheme='letterboxd' AND lid.trusted=1 AND lid.conflicting=0 CROSS JOIN published_epg_member m ON m.programme_run_id=? AND m.kind IN ('programme','watchlist') AND m.film_id=lid.value WHERE tmdb.scheme='tmdb' AND tmdb.trusted=1 AND tmdb.conflicting=0 AND tmdb.value=substr(${a}.film_id,6) AND ${a}.film_id='tmdb_'||tmdb.value)`;
// Exported for the by-film relations of the Predictions planner (AIR-854): one rule, no second copy (ADR 0267 decision 1).
// Bound as effectiveParams(run,carry): the pinned run, the carry run, then the pinned run four times (own rows, occupancy, member key, member claim).
// ADR 0333 decision 8: an `owner` row is written by each publication from the scan's slot, so it is never carried from the last replayed run.
export const effectiveRows=a=>`${a}.programme_run_id IN (?,?) AND (${a}.programme_run_id=? OR (${a}.basis IS NOT 'owner' AND substr(${a}.film_id,1,5)='tmdb_' AND ${carryOccupied(a)} AND ${carryNotMember(a)}))`;
export const effectiveParams=(run,carry)=>[run,carry,run,run,run,run];
const withColumns=(sql,columns)=>{let at=0;return sql.replace(/\?/g,()=>columns[at++]);};
// AIR-1041 / ADR 0284: the carry pick and the effective-row rule of ADR 0267 over SQL expressions instead of binds, for a reader whose batch takes the pinned run from the marker inside each statement. Same two texts, no second rule.
export const carryRunSql=run=>'('+withColumns(CARRY_PICK_SQL,[run,run])+')';
export const effectiveRowsOf=(a,run,carry)=>withColumns(effectiveRows(a),effectiveParams(run,carry));
async function showsSignatureOf(rows){
 const text=rows.map(row=>String(row.film_id)+'\u0001'+String(row.channel_id)+'\u0001'+String(row.start_ms)).join('\u0002');
 const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
 return String(rows.length)+':'+Array.from(digest.slice(0,12),byte=>byte.toString(16).padStart(2,'0')).join('');
}
// ADR 0142 decisions 11 and 12. The sealed read (`readDocument`) is the stored document and is internal to publication. The completed read adds the rows Discovery assigned to
// the run (`basis = 'discovery'`, and the owner's choices `basis = 'owner'` of ADR 0333) in ONE statement: the shows of each member are completed (sorted by start and channel, `availableUntil` recomputed) and the Films of the run
// that are not members are listed as `catalogFilms` with identity and shows only. With no assigned row the completed programme is the sealed document, byte for byte.
const ASSIGNED_SHOWS_SQL="SELECT film_id, channel_id, channel, start_ms, end_ms, match_reason, basis, epg_title FROM published_epg_show WHERE programme_run_id=? AND basis IN ('discovery','owner') ORDER BY start_ms, channel_id, film_id";
const AVAILABLE_MS=72*3600000;
export function completeProgramme(sealed,rows){
 if(!sealed||!Array.isArray(sealed.films)||!rows?.length)return sealed;
 const byFilm=new Map();
 for(const row of rows){
  const id=String(row.film_id);
  const list=byFilm.get(id)||[];
  list.push({channelId:row.channel_id,channel:row.channel??null,start:Number(row.start_ms),end:row.end_ms==null?null:Number(row.end_ms),...(row.basis==='owner'?{epgTitle:row.epg_title??null,basis:'owner'}:{epgTitle:null,basis:'discovery'}),matchReason:row.match_reason??null});
  byFilm.set(id,list);
 }
 const members=new Set(sealed.films.map(film=>String(film?.id)));
 const order=(a,b)=>a.start-b.start||String(a.channelId).localeCompare(String(b.channelId));
 const films=sealed.films.map(film=>{
  const extra=byFilm.get(String(film?.id));
  if(!extra)return film;
  const seen=new Set(),shows=[];
  for(const show of [...(Array.isArray(film.shows)?film.shows:[]),...extra]){
   const start=Number(show.start??show.startMs),key=String(show.channelId)+'\n'+start;
   if(seen.has(key))continue;
   seen.add(key);shows.push(show);
  }
  shows.sort((a,b)=>order({start:Number(a.start??a.startMs),channelId:a.channelId},{start:Number(b.start??b.startMs),channelId:b.channelId}));
  const starts=shows.map(show=>Number(show.start??show.startMs)).filter(Number.isFinite);
  return {...film,shows,availableUntil:starts.length?new Date(Math.max(...starts)+AVAILABLE_MS).toISOString():null};
 });
 const catalogFilms=[];
 for(const [id,shows] of byFilm){
  if(members.has(id))continue;
  const tmdb=/^tmdb_(\d+)$/.exec(id)?.[1]??null;
  catalogFilms.push({id,tmdbId:tmdb,canonicalIdentity:tmdb?'tmdb:'+tmdb:null,shows:shows.sort(order)});
 }
 catalogFilms.sort((a,b)=>a.shows[0].start-b.shows[0].start||a.id.localeCompare(b.id));
 return {...sealed,films,catalogFilms};
}
const ASSIGNED_EFFECTIVE_SQL="SELECT s.film_id, s.channel_id, s.channel, s.start_ms, s.end_ms, s.match_reason, s.basis, s.epg_title FROM published_epg_show s WHERE "+effectiveRows('s')+" AND s.basis IN ('discovery','owner') ORDER BY s.start_ms, s.channel_id, s.film_id";
// AIR-946. Which of the two readers of the whole assigned set ran, the rows it returned and the D1 rows_read of the statement (absent on a binding that reports none): one line per statement, numbers only.
// Workers Logs attach the line to its invocation, so the callers are told apart by `$metadata.trigger`, as for `discovery_catalog_read`. It never changes the read.
async function assignedRows(env,source,sql,params){
 const db=database(env);
 let rows,rowsRead;
 if(typeof db?.prepare==='function'){
  const out=await db.prepare(sql).bind(...params).all();
  rows=out.results||[];rowsRead=out.meta?.rows_read;
 }else rows=await many(db,sql,params);
 try{console.log(JSON.stringify({event:'epg_assigned_shows_read',source,rows:rows.length,rowsRead}));}catch{/* a log line is never part of the read */}
 return rows;
}
// ADR 0267 decision 5: the signature of exactly the rows this read merged travels with the programme as a NON-ENUMERABLE property (`assignedShowsSignature`), so the document bytes
// and JSON are unchanged and the Prediction queue pairs its report and its signature from one read. A copy of the object loses it; the queue then reads the signature itself.
// Read cost (owner direction 28 Dec 2026). The page read of the programme (`env.keepAssignedShows`, set by GET /api/programme only) keeps these rows in this isolate under the published run, generation, carry run and Discovery
// generation, which every Discovery write of show rows moves (an owner assign among them), for at most an hour. Without a readable generation nothing is kept. The hour is the backstop for what moves none of them
// (the identity claims a carried row is compared with). Every other reader reads the rows each time.
export const ASSIGNED_ROWS_TTL_MS=3600000;
const assignedRowsMemory=new WeakMap();
const ASSIGNED_MARKS_SQL='SELECT (SELECT generation FROM published_epg_authority WHERE id=1) AS publication,(SELECT generation FROM discovery_authority WHERE id=1) AS discovery';
async function keptAssignedRows(env,programmeRunId,carry){
 const read=()=>carry?assignedRows(env,'completed',ASSIGNED_EFFECTIVE_SQL,effectiveParams(programmeRunId,carry)):assignedRows(env,'completed',ASSIGNED_SHOWS_SQL,[programmeRunId]);
 if(env?.keepAssignedShows!==true)return read();
 let marks=null;
 try{marks=await one(database(env),ASSIGNED_MARKS_SQL);}catch{/* no Discovery authority: nothing is kept */}
 if(marks?.publication==null||marks.discovery==null)return read();
 const press=await airingCorrection()?.newestPress(database(env))??null;
 const owner=env.BUCKET||database(env),key=JSON.stringify([programmeRunId,marks.publication,carry,marks.discovery,press]),at=Date.now(),held=assignedRowsMemory.get(owner);
 if(held&&held.key===key&&at>=held.at&&at-held.at<ASSIGNED_ROWS_TTL_MS)return held.rows;
 const rows=await read();
 assignedRowsMemory.set(owner,{key,at,rows});
 return rows;
}
export async function readCompletedProgramme(env,programmeRunId){
 const stored=await readDocument(env,programmeRunId,'programme');
 if(!stored)return null;
 // ADR 0333 decision 14: the refused showings of the sealed document are left out; the document itself is not rewritten.
 const correction=airingCorrection();
 const sealed=correction?await correction.withoutRefused(database(env),stored):stored;
 const carry=await resolveCarryOver(env,programmeRunId);
 let rows;
 try{rows=await keptAssignedRows(env,programmeRunId,carry);}
 catch(error){throw failed('published_epg_unavailable',error);}
 const programme=completeProgramme(sealed,rows);
 if(programme&&typeof programme==='object'){const signature=await showsSignatureOf(rows);Object.defineProperty(programme,'assignedShowsSignature',{value:signature,enumerable:false,configurable:true,writable:true});}
 return programme;
}
// AIR-867 (audit F8). The completed read of a few storage keys: the shows of `filmIds` (a member's Letterboxd id or a catalog key `tmdb_<n>`) as `readCompletedProgramme` would hold them, without
// the programme document and without the assigned rows of the other Films. The same effective set (ADR 0267): every row of the pinned run, plus the carried discovery rows while a carry-over is on.
// One statement driven by the id list (CROSS JOIN pins the primary-key seek per id), fenced like `readDocumentAt`. This is not the by-film availability reader of ADR 0248: it uses no
// `canonical_film_id`, decides no identity and leaves with the other storage-key readers when the watchlist composition moves to that reader. -> Map filmId -> shows (start, then channel).
const KEYED_SHOWS_COLUMNS='s.film_id, s.channel_id, s.channel, s.start_ms, s.end_ms, s.epg_title, s.basis, s.match_reason';
const KEYED_SHOWS_SQL='SELECT '+KEYED_SHOWS_COLUMNS+' FROM json_each(?) k CROSS JOIN published_epg_show s WHERE s.programme_run_id=? AND s.film_id=k.value ORDER BY s.start_ms, s.channel_id, s.film_id';
const KEYED_EFFECTIVE_SQL='SELECT '+KEYED_SHOWS_COLUMNS+' FROM json_each(?) k CROSS JOIN published_epg_show s WHERE '+effectiveRows('s')+" AND s.film_id=k.value AND (s.programme_run_id=? OR s.basis='discovery') ORDER BY s.start_ms, s.channel_id, s.film_id";
export async function readKeyedShowsAt(env,programmeRunId,generation,filmIds){
 const ids=[...new Set([...(filmIds||[])].map(String))];
 const shows=new Map();
 if(!ids.length)return shows;
 const fence=async()=>{const live=await currentGeneration(env);if(!live||live.programmeRunId!==programmeRunId||live.generation!==generation)throw failed('published_epg_fence');};
 await fence();
 const carry=await resolveCarryOver(env,programmeRunId),keys=JSON.stringify(ids);
 let rows;
 try{rows=carry?await many(database(env),KEYED_EFFECTIVE_SQL,[keys,...effectiveParams(programmeRunId,carry),programmeRunId]):await many(database(env),KEYED_SHOWS_SQL,[keys,programmeRunId]);}
 catch(error){throw failed('published_epg_unavailable',error);}
 await fence();
 for(const row of rows){
  const id=String(row.film_id);
  if(!shows.has(id))shows.set(id,[]);
  shows.get(id).push({channelId:row.channel_id,channel:row.channel??null,start:Number(row.start_ms),end:row.end_ms==null?null:Number(row.end_ms),epgTitle:row.epg_title??null,basis:row.basis??null,matchReason:row.match_reason??null});
 }
 // The completed read orders channels with localeCompare, not with SQLite's binary collation.
 for(const list of shows.values())list.sort((a,b)=>a.start-b.start||String(a.channelId).localeCompare(String(b.channelId)));
 return shows;
}
async function readDocumentCompleted(env,programmeRunId,kind){
 return kind==='programme'?readCompletedProgramme(env,programmeRunId):readDocument(env,programmeRunId,kind);
}
export async function readDocumentAt(env,programmeRunId,kind,generation){
 const opened=await currentGeneration(env);
 if(!opened||opened.programmeRunId!==programmeRunId||opened.generation!==generation)throw failed('published_epg_fence');
 const document=await readDocumentCompleted(env,programmeRunId,kind);
 const closed=await currentGeneration(env);
 if(!closed||closed.generation!==generation||closed.programmeRunId!==programmeRunId)throw failed('published_epg_fence');
 return document;
}
// AIR-903. Sealed programme/watchlist at this generation: members only, no assigned-show dump.
// GET /api/catalog/available uses this plus `readFindsPage` so it never materializes every
// `catalogFilms` row of the run. `readDocumentAt` of programme.json stays the completed read
// for GET /api/programme.
export async function readSealedDocumentAt(env,programmeRunId,kind,generation){
 const opened=await currentGeneration(env);
 if(!opened||opened.programmeRunId!==programmeRunId||opened.generation!==generation)throw failed('published_epg_fence');
 const stored=await readDocument(env,programmeRunId,kind);
 // ADR 0333 decision 14: a read of the sealed programme leaves out the refused showings too.
 const correction=airingCorrection();
 const document=kind==='programme'&&stored&&correction?await correction.withoutRefused(database(env),stored):stored;
 const closed=await currentGeneration(env);
 if(!closed||closed.generation!==generation||closed.programmeRunId!==programmeRunId)throw failed('published_epg_fence');
 return document;
}
// GET /api/catalog/available page: filter (96h window, channel, watchlist member, watched/rated
// or a recorded watchlist fact, Finds floor, optional genre/actor/director) and sort by predicted
// rating in one statement, then LIMIT. Period/lastChance are the film lifecycle over those
// channel-scoped window shows (a ready archive outranks a repeat), not “has a show in that half
// of the window”. D1 returns the page of film_ids; identity SEARCH of those ids is a later
// statement. `findsTitleSuppressor` is the only post-LIMIT uniqueness step. Cross-domain reads of
// `prediction_pointer` / `discovery_admission` / `personal_fact` / `film_external_id` /
// `watchlist_film` do not change those domains' authority. The GET does not dump the Watchlist
// snapshot or the published watchlist JSON. Membership is indexed EXISTS before LIMIT:
// generation `published_epg_member` by `film_id` and by trusted lid↔TMDB claims (ADR 0142 d4:
// members are Watchlist lids, discovery shows are `tmdb_<n>`), the dedup against the cards of
// that generation; Watchlist membership is the show Film's `watchlist_film` row (ADR 0216,
// amendment of 2026-12-23); consumed facts as a PK lookup on the show
// `film_id` plus an indexed claim EXISTS, read from `personal_fact` (watched=1 or a known rating; membership is the Watchlist EXISTS, not a
// Personal watchlist flag). A Stage A that is not recorded and open refuses the page (AIR-1039: there is no other source). Never test the
// claim alias with `alias_id=s.film_id OR EXISTS (...)`: that nested-loop scan of every fact row per window show is the live wrap of a D1
// ~30s timeout as `published_epg_unavailable` after `pinWatchlistForFinds` (Worker 1552 / #1766).
// The caller pins the route (the serving marker): `legacy` (`predictionAuthority` omitted) joins `prediction_pointer`;
// `film_id` joins the show's Film by its trusted TMDB claim to `film_prediction_pointer` and the current version.
// Both apply the same floor before the LIMIT and order by the same keys: the page is the best Films, not the first ids.
// What needs the version payload itself (integrity, currency) is still judged by the caller's scoped read.
export const FINDS_PAGE_LIMIT=16;
export const FINDS_PAGE_CAP=80;
const FINDS_PAGE_TMDB=/^tmdb_([1-9]\d{0,11})$/;
const FINDS_ARCHIVE_MS=72*3600000;
const FINDS_LAST_CHANCE_MS=8*3600000;
const FINDS_TMDB_CLAIM="tmdb.scheme='tmdb' AND tmdb.trusted=1 AND tmdb.conflicting=0 AND tmdb.value=substr(s.film_id,6) AND s.film_id='tmdb_'||tmdb.value";
const FINDS_LID_ON_TMDB="lid.film_id=tmdb.film_id AND lid.scheme='letterboxd' AND lid.trusted=1 AND lid.conflicting=0";
// The `film_id` page: show key -> Film (the trusted TMDB claim) -> current pointer -> its version. Indexed seeks per window show; CROSS JOIN pins that order. The floor columns are those of the legacy `display_json`.
const FINDS_FILM_PREDICTION=" CROSS JOIN film_prediction_pointer p ON p.film_id=pe.film_id AND p.state='present' CROSS JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id";
// AIR-1155 (ADR 0248 decision 14): a show row is a Finds candidate by the Film attached to it (`canonical_film_id`, one redirect hop followed), not by its storage key; the catalog key is the
// Film's trusted TMDB movie id. A row whose own typed reference is no longer a trusted claim of that Film is left out here; the resolver's full verdict is the by-film read of the page's shows.
const FINDS_ROW_FILM="COALESCE((SELECT r.to_film_id FROM film_redirect r WHERE r.from_id=s.canonical_film_id),s.canonical_film_id)";
const findsRef=(column,scheme)=>" AND (s."+column+" IS NULL OR EXISTS (SELECT 1 FROM film_external_id ref WHERE ref.film_id=pe.film_id AND ref.scheme='"+scheme+"' AND ref.value=s."+column+" AND ref.trusted=1 AND ref.conflicting=0))";
const FINDS_FILM=" CROSS JOIN film_external_id pe ON pe.film_id="+FINDS_ROW_FILM+" AND pe.scheme='tmdb' AND pe.trusted=1 AND pe.conflicting=0";
const FINDS_REFS=findsRef('source_tmdb','tmdb')+findsRef('source_lid','letterboxd');
// AIR-993: CROSS JOIN pins the join order tmdb -> lid -> member. Without table statistics (D1 does not always have them) the planner put `m` before `lid` and read every member of the
// generation for each show (about 650 rows read per show, 11.3M for one Finds page, which blocked D1 for seconds and surfaced as d1_overloaded). The set of rows is unchanged.
const FINDS_GENERATION_MEMBER=" AND s.film_id NOT IN (SELECT film_id FROM published_epg_member WHERE programme_run_id=?) AND NOT EXISTS (SELECT 1 FROM film_external_id tmdb CROSS JOIN film_external_id lid ON "+FINDS_LID_ON_TMDB+" CROSS JOIN published_epg_member m ON m.programme_run_id=? AND m.kind IN ('programme','watchlist') AND m.film_id=lid.value WHERE "+FINDS_TMDB_CLAIM+")";
// Watchlist membership is an attribute of the Film (ADR 0216, amendment of 2026-12-23): the claim only recognises the show's Film, the answer is its `watchlist_film` row.
const FINDS_CURRENT_MEMBER=" AND NOT EXISTS (SELECT 1 FROM film_external_id tmdb CROSS JOIN watchlist_film w ON w.film_id=tmdb.film_id WHERE "+FINDS_TMDB_CLAIM+")";
const FINDS_PERSONAL_CONSUMED="((pf.kind='watched' AND CAST(pf.value AS INTEGER)=1) OR (pf.kind='rating' AND pf.value IS NOT NULL))";
const FINDS_CONSUMED_PERSONAL=" AND NOT EXISTS (SELECT 1 FROM personal_fact pf WHERE pf.film_id=s.film_id AND "+FINDS_PERSONAL_CONSUMED+") AND NOT EXISTS (SELECT 1 FROM film_external_id tmdb JOIN personal_fact pf ON pf.film_id=tmdb.film_id AND "+FINDS_PERSONAL_CONSUMED+" WHERE "+FINDS_TMDB_CLAIM+")";
// AIR-996 / AIR-1039: consumed facts are the Stage A relational rows. A missing or unreadable marker, or a flip that is not recorded and open, refuses the page.
async function requireStageAFacts(env){
 const db=database(env);
 if(!db)throw failed('published_epg_unavailable');
 let row;
 try{row=await one(db,"SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='A'");}
 catch(error){throw failed('published_epg_unavailable',error);}
 if(!row||row.flip==null||row.state!=='open'||Number(row.generation)!==Number(row.flip))throw failed('published_epg_unavailable');
}
function findsAdmissionJsonEach(key,field,params,needles){
 params.push(JSON.stringify(needles));
 return ` AND EXISTS (SELECT 1 FROM discovery_admission a, json_each(CASE WHEN json_valid(a.payload_json) AND json_type(a.payload_json,'$.${field}')='array' THEN json_extract(a.payload_json,'$.${field}') ELSE '[]' END) p, json_each(?) n WHERE a.state='current' AND a.film_id=${key} AND (trim(IFNULL(json_extract(p.value,'$.id'),CAST(p.value AS TEXT)))=n.value OR trim(IFNULL(json_extract(p.value,'$.id'),CAST(p.value AS TEXT)))='person:'||n.value OR 'person:'||trim(IFNULL(json_extract(p.value,'$.id'),CAST(p.value AS TEXT)))=n.value OR trim(CAST(p.value AS TEXT))=n.value))`;
}
// ADR 0311 (AIR-1195): the Films the owner removed leave Finds, inside the page statement, so no read is added. While nothing is removed the first arm
// (uncorrelated, evaluated once) answers for every row.
const FINDS_NOT_REMOVED=" AND ("+notRemoved('rm.film_id')+" OR NOT EXISTS (SELECT 1 FROM film_external_id tmdb WHERE "+FINDS_TMDB_CLAIM+" AND NOT "+notRemoved('tmdb.film_id')+"))";
// Read cost (owner direction 28 Dec 2026). The page statement used to join every show of the window to its Film, its prediction and its exclusions on every request. The programme-wide part, which Films
// of the window have a prediction over the floor at all, is now read once per published run, generation, carry run, prediction route, floor and active profile version and kept in this isolate for
// at most an hour; the page statement then seeks only those Films' shows by `canonical_film_id`. The set is a superset on purpose: it applies no user fact, no watchlist, no removal and no query
// filter. All of those, and the floor itself, stay in the live page statement, so a user's action applies at once; the owner's identity corrections widen the set on every request (below). The Discovery
// generation is not part of the key: it moves with every Discovery write (206 times in two hours on 28 Dec 2026), so the set was read again by almost every request. The lag that stays: a Film that newly
// gets a prediction over the floor, or whose first showings an ordinary Discovery write attaches, appears up to an hour later. Nothing is stored: a GET writes nothing (ADR 0107).
export const FINDS_CANDIDATES_TTL_MS=3600000;
const FINDS_CANDIDATES_ENTRIES=8;
const findsCandidatesCache=new WeakMap();
export function findsCandidatesQuery(input,carryRunId){
 const run=input.programmeRunId,filmId=input.predictionAuthority==='film_id';
 const head=carryRunId?effectiveRows('s'):'s.programme_run_id=?',lead=carryRunId?effectiveParams(run,carryRunId):[run];
 const floor=filmId
  ?FINDS_FILM+FINDS_FILM_PREDICTION+' WHERE '+head+' AND s.start_ms>? AND s.start_ms<? AND v.predicted_rating>=? AND v.probability_4plus>=?'
  :FINDS_FILM+" CROSS JOIN prediction_pointer p ON p.film_id='tmdb_'||pe.value WHERE "+head+" AND s.start_ms>? AND s.start_ms<? AND p.predicted_rating>=? AND CAST(json_extract(p.display_json,'$.probability4Plus') AS REAL)>=?";
 // The window reaches one lifetime further, so the shows that slide into it while the set is kept are already counted.
 return {sql:'SELECT DISTINCT s.canonical_film_id AS id FROM published_epg_show s INDEXED BY published_epg_show_by_generation '+floor,params:[...lead,Number(input.from),Number(input.to)+FINDS_CANDIDATES_TTL_MS,Number(input.minRating),Number(input.minProbability)]};
}
// One keyed read: the active profile of the store that serves (the switched store included, AIR-1192).
const FINDS_CANDIDATES_MARKS_SQL='SELECT (SELECT version FROM '+ACTIVE_PROFILE_SQL+' LIMIT 1) AS profile';
// Read live beside the kept set, so the owner's corrections apply at once: the survivors of a kept Film that was redirected (the showings are re-keyed to it) and the Films of the owner's identity assigns
// (`discovery_intent` holds only owner actions). Both only widen the superset; every verdict stays in the page statement.
const FINDS_CANDIDATES_OWNER_SQL="SELECT to_film_id AS id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?)) UNION SELECT e.film_id AS id FROM discovery_intent i CROSS JOIN film_external_id e ON e.scheme='tmdb' AND e.value=CAST(json_extract(i.command_json,'$.tmdbId') AS TEXT) WHERE i.kind='identity_assign'";
async function findsCandidates(env,input,carryRunId){
 const db=database(env),owner=env?.BUCKET||db,now=Number(input.now);
 let marks;
 try{marks=await one(db,FINDS_CANDIDATES_MARKS_SQL);}
 catch(error){throw failed('published_epg_unavailable',error);}
 const key=JSON.stringify([input.programmeRunId,input.generation,carryRunId,input.predictionAuthority||'legacy',Number(input.minRating),Number(input.minProbability),marks?.profile??null,await airingCorrection()?.newestPress(db)??null]);
 const fresh=entry=>now>=entry.at&&now-entry.at<FINDS_CANDIDATES_TTL_MS;
 const held=(findsCandidatesCache.get(owner)||[]).find(entry=>entry.key===key&&fresh(entry));
 const widened=async ids=>{
  let rows;
  try{rows=await many(db,FINDS_CANDIDATES_OWNER_SQL,[JSON.stringify(ids)]);}
  catch(error){throw failed('published_epg_unavailable',error);}
  return [...new Set([...ids,...rows.map(row=>String(row.id))])];
 };
 if(held)return widened(held.ids);
 const query=findsCandidatesQuery(input,carryRunId);
 let rows;
 try{rows=await many(db,query.sql,query.params);}
 catch(error){throw failed('published_epg_unavailable',error);}
 // Only a finished answer is kept: a pending read belongs to its own request.
 const ids=rows.map(row=>String(row.id));
 findsCandidatesCache.set(owner,[...(findsCandidatesCache.get(owner)||[]).filter(entry=>entry.key!==key&&fresh(entry)),{key,at:now,ids}].slice(-FINDS_CANDIDATES_ENTRIES));
 return widened(ids);
}
// The show rows of the page's Films, for the by-film read of their showings: every `canonical_film_id` that holds one of the page's TMDB ids, or redirects to a Film that does.
export function findsShowingsRows(tmdbIds){
 return {sql:" AND s.canonical_film_id IN (WITH page(id) AS (SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value IN (SELECT value FROM json_each(?))) SELECT id FROM page UNION ALL SELECT from_id FROM film_redirect WHERE to_film_id IN (SELECT id FROM page))",params:[JSON.stringify(tmdbIds.map(String))],index:'published_epg_show_by_film'};
}
// The collections condition of the page statement. The unary `+` keeps the id list a filter: without it SQLite seeks `pe` by the list instead of by the show's Film, so every window show is tried
// against every listed Film (rows read grow with shows x members; 3-6M per request live on 2027-01-01, d1_overloaded).
export function findsFilmIdsPredicate(filmIds){
 return {sql:'+pe.film_id IN (SELECT value FROM json_each(?))',params:[JSON.stringify(filmIds)]};
}
export function findsPageQuery(input={}){
 const programmeRunId=input.programmeRunId,from=Number(input.from),to=Number(input.to),now=Number(input.now);
 const clock=Number.isFinite(now)?Math.trunc(now):0;
 const minRating=Number(input.minRating),minProbability=Number(input.minProbability);
 const limit=Math.max(1,Math.min(FINDS_PAGE_CAP,Number.isInteger(input.limit)?input.limit:FINDS_PAGE_LIMIT));
 const channels=Array.isArray(input.channels)&&input.channels.length?input.channels.map(String):null;
 const genreNeedles=Array.isArray(input.genreNeedles)?input.genreNeedles.map(group=>group.map(String)):[];
 const actorNeedles=Array.isArray(input.actorNeedles)&&input.actorNeedles.length?input.actorNeedles.map(String):null;
 const directorNeedles=Array.isArray(input.directorNeedles)&&input.directorNeedles.length?input.directorNeedles.map(String):null;
 const period=input.period==='archive'||input.period==='soon'?input.period:'all';
 const lastChanceOnly=input.lastChanceOnly===true;
 const filmId=input.predictionAuthority==='film_id';
 const consumed=FINDS_CONSUMED_PERSONAL+FINDS_NOT_REMOVED;
 const carry=typeof input.carryRunId==='string'&&input.carryRunId&&input.carryRunId!==programmeRunId?input.carryRunId:null;
 const head=carry?effectiveRows('s'):'s.programme_run_id=?',lead=carry?effectiveParams(programmeRunId,carry):[programmeRunId];
 // AIR-891: versions whose Film's material input has changed are not current (`film_id` only), so they leave before the LIMIT, not after it.
 const stale=filmId&&Array.isArray(input.staleVersions)&&input.staleVersions.length?input.staleVersions:null;
 const notStale=stale?" AND p.film_id||'|'||p.version_id NOT IN (SELECT value FROM json_each(?))":'';
 const candidates=Array.isArray(input.candidates)?input.candidates:null;
 const params=[...(candidates?[JSON.stringify(candidates)]:[]),...lead,from,to,minRating,minProbability,...(stale?[JSON.stringify(stale)]:[]),programmeRunId,programmeRunId];
 // The candidate's catalog key. In the `film_id` page it is written over `p`, so the exclusions still run only for the shows whose prediction passes the floor (AIR-946), not for every show of the window.
 const key=filmId?"'tmdb_'||IIF(p.film_id IS NULL,NULL,pe.value)":"'tmdb_'||pe.value";
 const onKey=sql=>sql.replaceAll('s.film_id',filmId?key:'p.film_id');
 const exclusions=onKey(FINDS_GENERATION_MEMBER+FINDS_CURRENT_MEMBER+consumed);
 const floor=filmId
  ?FINDS_FILM+FINDS_FILM_PREDICTION+" WHERE "+head+" AND s.start_ms>? AND s.start_ms<? AND s.basis IN ('discovery','owner') AND v.predicted_rating>=? AND v.probability_4plus>=? AND v.confidence<>'low' AND json_extract(v.payload_json,'$.stale') IS NOT 1"+notStale+FINDS_REFS+exclusions
  :FINDS_FILM+" CROSS JOIN prediction_pointer p ON p.film_id="+key+" WHERE "+head+" AND s.start_ms>? AND s.start_ms<? AND s.basis IN ('discovery','owner') AND p.predicted_rating>=? AND CAST(json_extract(p.display_json,'$.probability4Plus') AS REAL)>=? AND IFNULL(json_extract(p.display_json,'$.confidence'),'') NOT IN ('','low') AND json_extract(p.display_json,'$.stale') IS NOT 1"+FINDS_REFS+exclusions;
 // The page selects its two sort keys, so the combined statement of `readFindsPage` can order the page Films itself.
 const rating=filmId?'MAX(v.predicted_rating)':'MAX(p.predicted_rating)',chance=filmId?'MAX(v.probability_4plus)':"MAX(CAST(json_extract(p.display_json,'$.probability4Plus') AS REAL))";
 const source=candidates?'json_each(?) cf CROSS JOIN published_epg_show s INDEXED BY published_epg_show_by_film ON s.canonical_film_id=cf.value':'published_epg_show s INDEXED BY published_epg_show_by_generation';
 let sql=`SELECT ${key} AS film_id, ${rating} AS k1, ${chance} AS k2 FROM ${source} ${floor}`;
 // AIR-1051: an explicit set of show Films («Особо жду»); an empty set is an empty page.
 if(Array.isArray(input.showFilmIds)){sql+=' AND '+key+' IN (SELECT value FROM json_each(?))';params.push(JSON.stringify(input.showFilmIds));}
 // Countries are OR and cut before the LIMIT: the show's Film has any selected one; a Film without stored countries matches none.
 if(input.countries?.length){sql+=' AND EXISTS (SELECT 1 FROM film_production_country c WHERE c.film_id=pe.film_id AND c.country_code IN (SELECT value FROM json_each(?)))';params.push(JSON.stringify(input.countries));}
 // AIR-1272: a caller's condition on the Film of the show (`pe.film_id`), built by its owning domain, cut before the LIMIT.
 if(input.filmPredicate){sql+=' AND '+input.filmPredicate.sql;params.push(...input.filmPredicate.params);}
 if(channels){sql+=' AND EXISTS (SELECT 1 FROM json_each(?) ch WHERE s.channel=ch.value OR trim(s.channel)=ch.value)';params.push(JSON.stringify(channels));}
 for(const needles of genreNeedles){sql+=" AND EXISTS (SELECT 1 FROM discovery_admission a, json_each(CASE WHEN json_valid(a.payload_json) AND json_type(a.payload_json,'$.genres')='array' THEN json_extract(a.payload_json,'$.genres') ELSE '[]' END) g, json_each(?) n WHERE a.state='current' AND a.film_id="+key+" AND (trim(CAST(g.value AS TEXT))=n.value OR lower(trim(CAST(g.value AS TEXT)))=n.value))";params.push(JSON.stringify(needles));}
 if(actorNeedles)sql+=findsAdmissionJsonEach(key,'actors',params,actorNeedles);
 if(directorNeedles)sql+=findsAdmissionJsonEach(key,'directors',params,directorNeedles);
 const endExpr='CASE WHEN s.end_ms IS NOT NULL AND s.end_ms>s.start_ms THEN s.end_ms ELSE NULL END';
 const readyExpr=`(${endExpr} IS NOT NULL AND ${endExpr}<=${clock} AND s.start_ms+${FINDS_ARCHIVE_MS}>${clock})`;
 const soonExpr=`(s.start_ms>${clock} OR (s.start_ms<=${clock} AND ${endExpr} IS NOT NULL AND ${endExpr}>${clock}))`;
 const having=[];
 if(period==='archive')having.push(`SUM(CASE WHEN ${readyExpr} THEN 1 ELSE 0 END)>0`);
 if(period==='soon')having.push(`SUM(CASE WHEN ${readyExpr} THEN 1 ELSE 0 END)=0 AND SUM(CASE WHEN ${soonExpr} THEN 1 ELSE 0 END)>0`);
 if(lastChanceOnly)having.push(`SUM(CASE WHEN ${readyExpr} THEN 1 ELSE 0 END)>0 AND MAX(CASE WHEN ${readyExpr} THEN s.start_ms+${FINDS_ARCHIVE_MS} END)-${clock}<${FINDS_LAST_CHANCE_MS}`);
 const grouped=' GROUP BY '+key+(having.length?' HAVING '+having.join(' AND '):'');
 sql+=grouped+` ORDER BY ${rating} DESC, ${chance} DESC, ${key} LIMIT ?`;
 params.push(limit);
 // AIR-1263: a counting reader walks the whole ordered set page by page.
 if(Number.isInteger(input.offset)&&input.offset>0){sql+=' OFFSET ?';params.push(input.offset);}
 return {sql,params,limit,predictionAuthority:filmId?'film_id':'legacy',carryRunId:carry};
}
// `execute(sql, params)`, when given, runs the page statement: Finds runs it in the one batch that also reads the showings by `film.id` (AIR-1155).
export async function readFindsPage(env,input,{execute=null}={}){
 const programmeRunId=input?.programmeRunId,generation=input?.generation;
 const opened=await currentGeneration(env);
 if(!opened||opened.programmeRunId!==programmeRunId||opened.generation!==generation)throw failed('published_epg_fence');
 const carry=await resolveCarryOver(env,programmeRunId);
 await requireStageAFacts(env);
 const candidates=input.cachedCandidates===true?await findsCandidates(env,input,carry):null;
 const query=findsPageQuery({...input,carryRunId:carry,candidates});
 let rows;
 try{rows=await removalAware(text=>execute?execute(text(query.sql),query.params):many(database(env),text(query.sql),query.params));}
 catch(error){throw failed('published_epg_unavailable',error);}
 const closed=await currentGeneration(env);
 if(!closed||closed.generation!==generation||closed.programmeRunId!==programmeRunId)throw failed('published_epg_fence');
 const tmdbIds=[],seen=new Set();
 for(const row of rows){
  const match=FINDS_PAGE_TMDB.exec(String(row.film_id));
  if(!match||seen.has(match[1]))continue;
  seen.add(match[1]);tmdbIds.push(match[1]);
 }
 return {tmdbIds,carryRunId:carry};
}
// AIR-529. The signature of the Discovery-assigned shows of one generation, for the Prediction queue. Discovery adds, and revalidation deletes and re-inserts, assigned rows
// inside a generation whose `programmeRunId` does not move, so the id alone cannot tell the queue that its hot/cold basis is old. An aggregate over the rows is not reliable
// (SQLite reuses a freed rowid and a numeric sum can collide on a reassignment), so the exact (film, channel, start) tuples of the run's `basis='discovery'` rows are read in the order
// of the generation index and hashed with SHA-256: any change of the set changes the signature. Cost: the rows of one generation per call (about 4 columns of text per assigned
// show), made once per batch preflight, never per submit or complete. No new index or schema is used (a revision counter would need an owner decision and an ADR).
export async function assignedShowsSignature(env,programmeRunId){
 if(!programmeRunId)return null;
 // ADR 0267 decision 5: the signature hashes the EFFECTIVE set (the pinned run's rows plus the carried rows while the carry-over is on), so the Prediction queue follows what the readers show.
 const carry=await resolveCarryOver(env,programmeRunId);
 const rows=carry
  ?await assignedRows(env,'signature',"SELECT s.film_id, s.channel_id, s.start_ms FROM published_epg_show s WHERE "+effectiveRows('s')+" AND s.basis IN ('discovery','owner') ORDER BY s.start_ms, s.channel_id, s.film_id",effectiveParams(programmeRunId,carry))
  :await assignedRows(env,'signature',"SELECT film_id, channel_id, start_ms FROM published_epg_show WHERE programme_run_id=? AND basis IN ('discovery','owner') ORDER BY start_ms, channel_id, film_id",[programmeRunId]);
 return showsSignatureOf(rows);
}
export async function readShows(env,programmeRunId){
 const rows=await many(database(env),'SELECT film_id, channel_id, channel, start_ms, end_ms, epg_title, basis, match_reason FROM published_epg_show WHERE programme_run_id=? ORDER BY film_id, start_ms, channel_id',[programmeRunId]);
 return rows.map(row=>({filmId:row.film_id,channelId:row.channel_id,channel:row.channel??null,startMs:Number(row.start_ms),endMs:row.end_ms==null?null:Number(row.end_ms),epgTitle:row.epg_title??null,basis:row.basis??null,matchReason:row.match_reason??null}));
}
// AIR-531: is there a D1 binding to read at all (the worker never names the binding itself).
export function hasDatabase(env){return !!database(env);}
export function hasBucket(env){return !!env?.BUCKET&&typeof env.BUCKET.put==='function'&&typeof env.BUCKET.get==='function';}
export async function readMembers(env,programmeRunId,kind){
 const rows=await many(database(env),'SELECT ordinal, film_id FROM published_epg_member WHERE programme_run_id=? AND kind=? ORDER BY ordinal',[programmeRunId,kind]);
 return rows.map(row=>({ordinal:Number(row.ordinal),filmId:row.film_id}));
}

// AIR-846 (review P1): a chunk's identity (its hash and the chunk boundaries) is a function of the LEGACY row only. The typed references ride along with a row but never change the hash of a
// stored chunk or where a chunk ends, so a stage always resumes across the boundary (schema apply, activation or rollback) without a `published_epg_conflict`, and a lease takeover sees the same chunk count and hashes as the stage it takes over.
// Whether a stage carries references is decided separately, once, by the call that creates it (see stageCommit).
function legacyRow(row){
 if(row?.kind!=='show'||!Object.prototype.hasOwnProperty.call(row,'sourceLid'))return row;
 const {sourceLid,sourceTmdb,...legacy}=row;
 return legacy;
}
async function chunkSha(chunk){
 return digest(chunk.map(item=>JSON.stringify(legacyRow(item.row))).join('\n'));
}
async function ensureClaim(db,stage,now,ttl,owner){
 const nonce=crypto.randomUUID();
 const expires=now+ttl;
 const insert=['INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_nonce,claim_generation,claim_expires_at,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES (?,?,?,?,\'loading\',?,?,1,?,?,?,?,?,?,?)',[stage.id,stage.target,stage.phase,stage.sha,owner,nonce,expires,stage.chunks,stage.members,stage.shows,stage.documents,new Date(now).toISOString(),new Date(now).toISOString()]];
 let created=true;
 try{await db.batch([db.prepare(insert[0]).bind(...insert[1])]);}
 catch(error){if(!/UNIQUE constraint failed/i.test(String(error?.message||error)))throw failed('published_epg_unavailable',error);created=false;}
 let row=await one(db,'SELECT state, owner_token AS owner, claim_nonce AS nonce, claim_generation AS generation, claim_expires_at AS expires, payload_sha256 AS sha, chunk_count AS chunks FROM published_epg_stage WHERE programme_run_id=?',[stage.id]);
 if(!row)throw failed('published_epg_unavailable');
 if(row.sha!==stage.sha||Number(row.chunks)!==stage.chunks)throw failed('published_epg_conflict');
 if(row.state==='published')return {nonce:row.nonce,generation:Number(row.generation),done:true,created};
 if(row.owner===owner&&row.nonce&&Number(row.expires)>now)return {nonce:row.nonce,generation:Number(row.generation),done:false,created};
 if(Number(row.expires)>now)throw failed('published_epg_lease');
 await fenced(db,[
  ['UPDATE published_epg_stage SET owner_token=?, claim_nonce=?, claim_generation=claim_generation+1, claim_expires_at=?, state=\'loading\', updated_at=? WHERE programme_run_id=? AND payload_sha256=? AND state IN (\'loading\',\'validated\') AND (claim_expires_at IS NULL OR claim_expires_at<=?)',[owner,nonce,expires,new Date(now).toISOString(),stage.id,stage.sha,now]],
  [FENCE_SQL,[]],
 ]);
 row=await one(db,'SELECT claim_nonce AS nonce, claim_generation AS generation, owner_token AS owner FROM published_epg_stage WHERE programme_run_id=?',[stage.id]);
 if(!row||row.nonce!==nonce||row.owner!==owner)throw failed('published_epg_lease');
 return {nonce,generation:Number(row.generation),done:false,created};
}
async function writeChunk(db,stage,chunk,index,claim,now,ttl){
 const sha=await chunkSha(chunk);
 const existing=await one(db,'SELECT content_sha256 AS sha FROM published_epg_stage_chunk WHERE programme_run_id=? AND chunk_index=?',[stage.id,index]);
 if(existing){if(existing.sha!==sha)throw failed('published_epg_conflict');return;}
 const expires=now+ttl;
 const statements=[
  ['UPDATE published_epg_stage SET claim_expires_at=?, updated_at=? WHERE programme_run_id=? AND owner_token=? AND claim_nonce=? AND claim_generation=? AND state=\'loading\' AND claim_expires_at>?',[expires,new Date(now).toISOString(),stage.id,stage.owner,claim.nonce,claim.generation,now]],
  [FENCE_SQL,[]],
  ['INSERT INTO published_epg_stage_chunk (programme_run_id,chunk_index,content_sha256) VALUES (?,?,?)',[stage.id,index,sha]],
 ];
 chunk.forEach((item,ordinal)=>statements.push(statementFor(stage.id,index,ordinal,stage.refs===true?item.row:legacyRow(item.row))));
 await fenced(db,statements);
}
async function validate(db,stage,claim,now,ttl){
 const expires=now+ttl;
 await fenced(db,[
  [`UPDATE published_epg_stage SET state='validated', claim_expires_at=?, updated_at=? WHERE programme_run_id=? AND owner_token=? AND claim_nonce=? AND claim_generation=? AND state IN ('loading','validated') AND claim_expires_at>? AND (SELECT COUNT(*) FROM published_epg_stage_chunk WHERE programme_run_id=?)=chunk_count AND (chunk_count=0 OR ((SELECT MIN(chunk_index) FROM published_epg_stage_chunk WHERE programme_run_id=?)=0 AND (SELECT MAX(chunk_index) FROM published_epg_stage_chunk WHERE programme_run_id=?)=chunk_count-1)) AND (SELECT COUNT(*) FROM published_epg_stage_row WHERE programme_run_id=? AND kind='member')=member_count AND (SELECT COUNT(*) FROM published_epg_stage_row WHERE programme_run_id=? AND kind='show')=show_count AND (SELECT COUNT(*) FROM published_epg_stage_row WHERE programme_run_id=? AND kind='document')=document_count`,[expires,new Date(now).toISOString(),stage.id,stage.owner,claim.nonce,claim.generation,now,stage.id,stage.id,stage.id,stage.id,stage.id,stage.id]],
  [FENCE_SQL,[]],
 ]);
}
// AIR-846 / AIR-861: every publication writes the typed source references, which need the additive columns of migration 0069 on both tables. A database without them refuses the publication
// (`published_epg_unavailable`) before anything is staged; references are never silently dropped. Mirrored by `src/discovery-authority.js` (each module is bundled on its own).
export const SOURCE_REFS_PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
async function sourceRefsPresent(db){
 return (await readSchemaFact(db,'published_epg.source_refs',async()=>Number((await one(db,SOURCE_REFS_PROBE_SQL))?.n),n=>n===2))===2;
}
const COPY_SHOW_SQL='INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason) SELECT ?,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason FROM published_epg_stage_row WHERE programme_run_id=? AND kind=\'show\'';
const COPY_SHOW_REFS_SQL='INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb) SELECT ?,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb FROM published_epg_stage_row WHERE programme_run_id=? AND kind=\'show\'';
// AIR-848 (E1b): `attached` is the list of statements that copy the show rows WITH their canonical Film (src/availability-binding.js `attachedCopyStatements`: one statement per plan, then the remainder with NULL).
// Absent (the default, and every stage without references), the third statement is the E1a / legacy copy byte for byte.
function copyStatements(target,stageId,refs=false,attached=null){
 return [
  ['INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) SELECT ?,doc_kind,item_ordinal,payload_json FROM published_epg_stage_row WHERE programme_run_id=? AND kind=\'document\'',[target,stageId]],
  ['INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) SELECT ?,doc_kind,item_ordinal,film_id FROM published_epg_stage_row WHERE programme_run_id=? AND kind=\'member\'',[target,stageId]],
  ...(refs&&Array.isArray(attached)&&attached.length?attached:[[refs?COPY_SHOW_REFS_SQL:COPY_SHOW_SQL,[target,stageId]]]),
 ];
}
// AIR-848 / ADR 0248 decision 3 (E1b). The attachment of the staged show rows to their canonical Film, planned AFTER the stage is validated and BEFORE the commit batch. It resolves every distinct typed reference
// tuple of the stage through the shared resolver (the binding module is bundled as `AvailabilityBinding`, or supplied as `options.availabilityBinding` by an offline caller) and returns the copy statements that
// write `canonical_film_id` only while each tuple's captured read-set is still exactly current. It never throws and never blocks the publish: no module, no tuple, an unreadable resolver, an exhausted budget or a
// refused verdict is NULL for the affected rows (the remainder statement), and the binder attaches them later. Reference-less stages and stages the call did not create have no tuples (E1a).
async function planAttachment(db,spec,options){
 const binding=options?.availabilityBinding||(typeof AvailabilityBinding!=='undefined'?AvailabilityBinding:null);
 if(!binding||typeof binding.resolveAttachments!=='function')return null;
 try{
  const tuples=new Map();
  for(const show of spec.logical.shows){
   if(show.sourceLid==null&&show.sourceTmdb==null)continue;
   tuples.set(JSON.stringify([show.sourceLid??null,show.sourceTmdb??null]),{lid:show.sourceLid??null,tmdb:show.sourceTmdb??null});
  }
  if(!tuples.size)return null;
  const outcome=await binding.resolveAttachments(db,[...tuples.values()]);
  // A tuple that cannot fit a plan even alone is left unattached (its rows go through the remainder statement as NULL); every statement is checked at its ACTUAL size (SQL plus parameters) before it is submitted,
  // and a set of statements that does not fit is not sent at all (the generation then publishes unattached, as without a module).
  const {plans,oversize}=binding.buildPlansDetailed(outcome.attached);
  const statements=plans.length?binding.attachedCopyStatements(spec.target,spec.stageId,plans):null;
  if(statements&&statements.some(statement=>binding.statementBytes(statement)>MAX_STATEMENT_BYTES))return null;
  return {statements,summary:{references:tuples.size,attached:outcome.attached.length-oversize.length,unattached:outcome.unattached.length+oversize.length,oversize:oversize.length,plans:plans.length,statements:outcome.statements,budgetExhausted:outcome.budgetExhausted===true}};
 }catch{return null;}
}
function claimStillHeld(stage,claim,now,ttl){
 const stamp=new Date(now).toISOString();
 return ['UPDATE published_epg_stage SET claim_expires_at=?, updated_at=? WHERE programme_run_id=? AND owner_token=? AND claim_nonce=? AND claim_generation=? AND state=\'validated\' AND claim_expires_at>?',[now+ttl,stamp,stage.id,stage.owner,claim.nonce,claim.generation,now]];
}
// ADR 0135 (AIR-459). With `discovery_epg_priority` absent (migration 0022 not applied) the pointer statement is byte for byte today's. With it present, the same
// UPDATE that moves `programme_run_id` also writes `madrid_run_key` (the sync run's frozen day; NULL when it has none), and the same batch clears the pause row when the
// Discovery pin already names this run and the stamped day is the owed or overridden date. The batch never writes the pin. If the pin is behind, the row stays `paused`
// and a later batch (the replay branch below, or the next Discovery acquire) clears it once both name the run.
const PAUSE_CLEAR_SQL="UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL WHERE id=1 AND (state<>'clear' OR override_day_key IS NOT NULL) AND EXISTS (SELECT 1 FROM published_epg_authority e, discovery_authority a WHERE e.id=1 AND a.id=1 AND e.programme_run_id=? AND a.published_programme_run_id=e.programme_run_id AND e.madrid_run_key IS NOT NULL AND (e.madrid_run_key=discovery_epg_priority.owed_day_key OR e.madrid_run_key=discovery_epg_priority.override_day_key))";
// ADR 0175: the certificate column. With it present the pointer batch no longer clears the pause: only the certify batch does, after `sync.json` is complete.
const PAUSE_CLEAR_CERT_SQL=PAUSE_CLEAR_SQL.replace("AND e.madrid_run_key IS NOT NULL AND","AND e.finalized_run_id=e.programme_run_id AND e.madrid_run_key IS NOT NULL AND");
// AIR-1133. A published stage is never read again (`ensureClaim` answers `done`), so its rows leave in the batch that copied them. The header and `_stage_chunk` stay: they still recognise a repeat of the run.
const DROP_STAGE_ROWS_SQL='DELETE FROM published_epg_stage_row WHERE programme_run_id=?';
async function certPresent(db){
 return readSchemaFact(db,'published_epg.finalized_run_id',async()=>Number((await one(db,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='published_epg_authority' AND sql LIKE '%finalized_run_id%'"))?.n)===1);
}
async function pausePresent(db){
 return readSchemaFact(db,'discovery_epg_priority.table',async()=>!!await one(db,"SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='discovery_epg_priority'"));
}
// ADR 0298 / AIR-1132. One row per broadcast slot, kept indefinitely (nothing deletes from it). The pointer batch copies the OUTGOING run's slots that had started by that run's own `published_at`
// (else `created_at`). A later capture of a slot wins and an unchanged row is not rewritten; a same-film capture without a reference or canonical Film keeps the known one. Inert while the table (0106) is absent.
export const AIRING_HISTORY_COLUMNS='channel_id,start_ms,end_ms,channel,epg_title,basis,film_id,source_lid,source_tmdb,canonical_film_id';
export const AIRING_HISTORY_SELECT='SELECT s.channel_id,s.start_ms,s.end_ms,s.channel,s.epg_title,s.basis,s.film_id,s.source_lid,s.source_tmdb,s.canonical_film_id FROM published_epg_show s INDEXED BY published_epg_show_by_generation';
export const AIRING_HISTORY_CUTOFF="(SELECT CAST(ROUND((julianday(COALESCE(g.published_at,g.created_at))-2440587.5)*86400000) AS INTEGER) FROM published_epg_generation g WHERE g.programme_run_id=?)";
const KEPT=column=>`COALESCE(excluded.${column},CASE WHEN excluded.film_id IS airing_history.film_id THEN airing_history.${column} END)`;
const HISTORY_VALUES=[...['end_ms','channel','epg_title','basis','film_id'].map(column=>[column,'excluded.'+column]),...['source_lid','source_tmdb','canonical_film_id'].map(column=>[column,KEPT(column)])];
export const AIRING_HISTORY_CAPTURE_SQL='INSERT INTO airing_history ('+AIRING_HISTORY_COLUMNS+') '+AIRING_HISTORY_SELECT+' WHERE s.programme_run_id=? AND s.start_ms<='+AIRING_HISTORY_CUTOFF
 +' ORDER BY s.channel_id,s.start_ms,s.film_id ON CONFLICT(channel_id,start_ms) DO UPDATE SET '+HISTORY_VALUES.map(([column,value])=>column+'='+value).join(',')
 +' WHERE ('+HISTORY_VALUES.map(([,value])=>value).join(',')+') IS NOT ('+HISTORY_VALUES.map(([column])=>'airing_history.'+column).join(',')+')';
export const AIRING_HISTORY_PROBE_SQL="SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='airing_history'";
// An unreadable probe omits the statement: the history never blocks a publication.
async function airingHistoryPresent(db){
 try{return await readSchemaFact(db,'airing_history.table',async()=>!!await one(db,AIRING_HISTORY_PROBE_SQL));}catch{return false;}
}
function logHistory(event,fields){try{console.log(JSON.stringify({event,...fields}));}catch{}}
// The pointer batch with its two optional parts. A refused fence or conflict is the ordinary answer and is never retried. Any other failure is retried without the history statement first, then without the
// attachment statements (each batch is one transaction, so nothing of a failed attempt remains): the ordinary publish must survive. Returns what the committed attempt carried.
async function commitPointer(db,stage,claim,authority,expected,now,ttl,attached,history,answers){
 // A batch that fails with the owner's answers is retried without them first (ADR 0333 decision 12): the catch-up applies them after the commit.
 const attempts=answers?[{attached,history,answers},{attached,history,answers:null}]:[{attached,history,answers:null}];
 if(history)attempts.push({attached,history:false,answers:null});
 if(attached)attempts.push({attached:null,history:false,answers:null});
 for(let index=0;;index++){
  const attempt=attempts[index];
  const startedMs=Date.now();
  try{
   await commitPublish(db,{...stage,...attempt},claim,authority,expected,now,ttl);
   if(attempt.history)logHistory('airing_history_capture',{runId:stage.target,outgoingRunId:expected,commitMs:Date.now()-startedMs});
   else if(history)logHistory('airing_history_capture_missed',{runId:stage.target,outgoingRunId:expected});
   return attempt;
  }catch(error){
   if(index===attempts.length-1||error?.code==='published_epg_fence'||error?.code==='published_epg_conflict')throw error;
   // A lost response may hide a committed batch: a retry would then only replace this error with a fence refusal.
   if((attempt.history||attempt.answers)&&await one(db,'SELECT 1 AS ok FROM published_epg_generation WHERE programme_run_id=?',[stage.target]).catch(()=>null))throw error;
  }
 }
}
async function commitPublish(db,stage,claim,authority,expected,now,ttl){
 const stamp=new Date(now).toISOString();
 const generation=stage.expectedGeneration??authority.generation;
 const paused=stage.phase==='published'&&stage.pausePresent===true;
 const cert=paused&&stage.certPresent===true;
 const move=stage.phase==='published'
  ?paused
   ?cert
    // ADR 0175: a different programme run resets the certificate in the same UPDATE (the right side reads the old row); the same run keeps it.
    ?['UPDATE published_epg_authority SET finalized_run_id=CASE WHEN programme_run_id IS NOT ? THEN NULL ELSE finalized_run_id END, finalized_at=CASE WHEN programme_run_id IS NOT ? THEN NULL ELSE finalized_at END, programme_run_id=?, generation=generation+1, watchlist_generation=watchlist_generation+1, madrid_run_key=? WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND programme_run_id IS ?',[stage.target,stage.target,stage.target,stage.madridRunKey??null,generation,expected]]
    :['UPDATE published_epg_authority SET programme_run_id=?, generation=generation+1, watchlist_generation=watchlist_generation+1, madrid_run_key=? WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND programme_run_id IS ?',[stage.target,stage.madridRunKey??null,generation,expected]]
   :['UPDATE published_epg_authority SET programme_run_id=?, generation=generation+1, watchlist_generation=watchlist_generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND programme_run_id IS ?',[stage.target,generation,expected]]
  :['UPDATE published_epg_authority SET generation=generation+1 WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=?',[generation]];
 await fenced(db,[
  ...epgFenceStatements(stage.epgFence),
  claimStillHeld(stage,claim,now,ttl),
  [FENCE_SQL,[]],
  // Before the move, so the fence that follows `move` still reads the pointer statement's own change count.
  ...(stage.history===true?[[AIRING_HISTORY_CAPTURE_SQL,[expected,expected]]]:[]),
  move,
  [FENCE_SQL,[]],
  ...(paused&&!cert?[[PAUSE_CLEAR_SQL,[stage.target]]]:[]),
  ['INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (?,?,?,?,?)',[stage.target,stage.phase,stage.publishedAt,stage.sha,stamp]],
  ...copyStatements(stage.target,stage.id,stage.refs===true,stage.attached),
  // ADR 0333: after the copy and the history capture, so it removes what they wrote.
  ...(stage.answers??[]),
  [DROP_STAGE_ROWS_SQL,[stage.id]],
  ['UPDATE published_epg_stage SET state=\'published\', updated_at=? WHERE programme_run_id=? AND owner_token=? AND claim_nonce=? AND claim_generation=? AND state=\'validated\'',[stamp,stage.id,stage.owner,claim.nonce,claim.generation]],
  [FENCE_SQL,[]],
 ]);
}
async function commitReplace(db,stage,claim,authority,kind,now,ttl){
 const stamp=new Date(now).toISOString();
 const generation=stage.expectedGeneration??authority.generation;
 const clears=kind==='watchlist'
  ?[
   ['DELETE FROM published_epg_document WHERE programme_run_id=? AND kind=\'watchlist\'',[stage.target]],
   ['DELETE FROM published_epg_member WHERE programme_run_id=? AND kind=\'watchlist\'',[stage.target]],
  ]
  :[
   ['DELETE FROM published_epg_document WHERE programme_run_id=? AND kind=\'programme\'',[stage.target]],
   ['DELETE FROM published_epg_member WHERE programme_run_id=? AND kind=\'programme\'',[stage.target]],
   ['DELETE FROM published_epg_show WHERE programme_run_id=?',[stage.target]],
  ];
// A caller-supplied commit guard (AIR-571 rollback export): extra statements that abort the WHOLE commit batch when their own fence row says so (each is an upsert of a CHECK (ok = 1) fence row),
 // asserted in the same transaction as the replacement. Absent for every other caller, whose batch is byte for byte what it was.
 await fenced(db,[
  ...epgFenceStatements(stage.epgFence),
  ...commitGuards(stage.guards),
  claimStillHeld(stage,claim,now,ttl),
  [FENCE_SQL,[]],
  ['UPDATE published_epg_authority SET generation=generation+1, watchlist_generation=CASE WHEN ?=\'watchlist\' THEN watchlist_generation+1 ELSE watchlist_generation END WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND generation=? AND programme_run_id=?',[kind,generation,stage.target]],
  [FENCE_SQL,[]],
  ...clears,
  ...copyStatements(stage.target,stage.id,stage.refs===true,stage.attached),
  ...(stage.answers??[]),
  ['UPDATE published_epg_generation SET payload_sha256=? WHERE programme_run_id=?',[stage.sha,stage.target]],
  [DROP_STAGE_ROWS_SQL,[stage.id]],
  ['UPDATE published_epg_stage SET state=\'published\', updated_at=? WHERE programme_run_id=? AND owner_token=? AND claim_nonce=? AND claim_generation=? AND state=\'validated\'',[stamp,stage.id,stage.owner,claim.nonce,claim.generation]],
  [FENCE_SQL,[]],
 ]);
}
// AIR-851: the chunk layout of a stage. A new stage takes the current layout (room reserved for the references). A stage that already exists keeps the layout it was written with: the one whose chunk count equals the stored
// count and whose every stored chunk hash equals the hash of the same chunk (a stage prepared by the predecessor writer has no reserve; a stage prepared by this writer has it). The two layouts are the only ones ever written, the
// choice reads the stored stage and chunks only and writes nothing, and a stage that matches neither keeps the current layout, so the existing count/hash checks still refuse a true payload conflict.
async function chooseLayout(db,stageId,rows,statementCap,byteCap){
 const current=pack(stageId,rows,statementCap,byteCap,true);
 const stored=await one(db,'SELECT chunk_count AS chunks FROM published_epg_stage WHERE programme_run_id=?',[stageId]);
 if(!stored)return current;
 const previous=pack(stageId,rows,statementCap,byteCap,false);
 const count=Number(stored.chunks);
 const candidates=[current,previous].filter(layout=>layout.length===count);
 if(candidates.length===0)return current;
 if(candidates.length===1)return candidates[0];
 const hashes=await many(db,'SELECT chunk_index AS idx, content_sha256 AS sha FROM published_epg_stage_chunk WHERE programme_run_id=?',[stageId]);
 if(!hashes.length)return current;
 for(const layout of candidates){
  let match=true;
  for(const row of hashes){const chunk=layout[Number(row.idx)];if(!chunk||await chunkSha(chunk)!==row.sha){match=false;break;}}
  if(match)return layout;
 }
 return current;
}
// ADR 0333 decision 12. The live answers of the owner's corrections, applied to the rows a commit writes. The module is bundled as `AiringCorrection`; without it, or without its tables, nothing is planned.
const airingCorrection=options=>options?.airingCorrection||(typeof AiringCorrection!=='undefined'?AiringCorrection:null);
async function stageCommit(db,spec,options){
 let attachment=null,historyMissed=false;
 const now=Number.isFinite(options.now)?options.now:Date.now();
 const ttl=Number.isFinite(options.claimTtlMs)?options.claimTtlMs:CLAIM_TTL_MS;
 if(ttl<1000||ttl>60*60*1000)throw failed('published_epg_lease');
 const owner=options.owner||crypto.randomUUID();
 const authority=await readAuthority(db);
 if(authority.mode!=='d1'||!authority.tables)throw failed('published_epg_not_authoritative');
 if(spec.expectedGeneration!=null&&authority.generation!==spec.expectedGeneration)throw failed('published_epg_fence');
 // AIR-846 (review P1): the mode of a stage is decided once, by the call that CREATES the stage row (the claim insert is the existing stage protocol; nothing is inferred from stored rows).
 // `candidate` is a publication (not a same-run replacement). The stage then carries references only if this call created it and the extended statements fit the existing caps (below).
 // Any call that finds the stage already there (a resume after an interruption, with any number of stored chunks, across a schema apply or a code rollback) cannot prove the mode
 // it began in and publishes reference-less: the copy ignores the stage reference columns, so the generation is never mixed, and the next normal publication restores coverage.
 const candidate=!spec.replace;
 if(candidate&&!await sourceRefsPresent(db))throw failed('published_epg_unavailable');
 const rows=[
  ...spec.logical.members.map(member=>({kind:'member',memberKind:member.kind,ordinal:member.ordinal,filmId:member.filmId})),
  ...spec.logical.shows.map(show=>{const {sourceLid,sourceTmdb,...legacy}=show;return candidate?{kind:'show',...legacy,sourceLid:sourceLid??null,sourceTmdb:sourceTmdb??null}:{kind:'show',...legacy};}),
  ...spec.logical.documents,
 ];
 const chunks=await chooseLayout(db,spec.stageId,rows,options.chunkStatements||CHUNK_STATEMENTS,options.chunkBytes||CHUNK_BYTES);
 const stage={id:spec.stageId,target:spec.target,phase:spec.phase,sha:spec.sha,publishedAt:spec.publishedAt??null,chunks:chunks.length,members:spec.logical.members.length,shows:spec.logical.shows.length,documents:spec.logical.documents.length,owner,expectedGeneration:spec.expectedGeneration??null,madridRunKey:spec.madridRunKey??null,pausePresent:spec.phase==='published'?await pausePresent(db):false,certPresent:false,refs:false};
 stage.certPresent=stage.pausePresent===true?await certPresent(db):false;
 const claim=await ensureClaim(db,stage,now,ttl,owner);
 // AIR-851: the bounded reason a requested stage carries no references (null when it does, and for a replacement): resumed, layout_statement, layout_bytes.
 const misfit=candidate&&claim.created===true?layoutMisfit(spec.stageId,chunks,options.chunkBytes||CHUNK_BYTES):null;
 stage.refs=candidate&&claim.created===true&&misfit===null;
 const refsReason=!candidate||stage.refs?null:claim.created!==true?'resumed':misfit;
 if(!claim.done){
  for(let index=0;index<chunks.length;index++)await writeChunk(db,{...stage,owner},chunks[index],index,claim,now,ttl);
  await validate(db,{...stage,owner},claim,now,ttl);
  if(typeof options.afterValidate==='function')await options.afterValidate({db,stage:{...stage,owner},claim,now});
  // AIR-848: only a stage this call created WITH references (stage.refs) is planned for attachment; the same-run replacement is inert (E1a).
  const planned=stage.refs===true&&!spec.replace?await planAttachment(db,spec,options):null;
  if(planned)attachment=planned.summary;
  const correction=spec.replace==='watchlist'?null:airingCorrection(options);
  let applied=null,answered=false;
  try{
   const history=!spec.replace&&spec.phase==='published'&&spec.expected!=null&&await airingHistoryPresent(db);
   applied=correction?await correction.planPublication(db,{target:stage.target,shows:spec.logical.shows,outgoing:history?spec.expected:null,replaced:!!spec.replace,slots:spec.logical.correctionSlots,members:spec.logical.members.map(member=>member.filmId),now}):null;
   const answers=applied?.statements.length?applied.statements:null;
   if(spec.replace){
    const replacement={...stage,owner,epgFence:options.epgFence??null,guards:options.guards??null};
    try{await commitReplace(db,{...replacement,answers},claim,authority,spec.replace,now,ttl);answered=!!answers;}
    catch(error){
     if(!answers||error?.code==='published_epg_fence'||error?.code==='published_epg_conflict'||(await one(db,'SELECT state FROM published_epg_stage WHERE programme_run_id=?',[stage.id]).catch(()=>null))?.state==='published')throw error;
     await commitReplace(db,replacement,claim,authority,spec.replace,now,ttl);
    }
   }else{
    const committed=await commitPointer(db,{...stage,owner,epgFence:options.epgFence??null},claim,authority,spec.expected,now,ttl,planned?.statements??null,history,answers);
    answered=!!committed.answers;
    if(planned?.statements&&!committed.attached)attachment={...attachment,fallback:true};
    if(history&&!committed.history)historyMissed=true;
   }
  }catch(error){
   if(error?.code==='published_epg_fence'){
    const committed=await one(db,'SELECT 1 AS ok FROM published_epg_generation WHERE programme_run_id=?',[spec.replace?spec.stageId:stage.target]);
    const held=await one(db,'SELECT owner_token AS owner, claim_nonce AS nonce FROM published_epg_stage WHERE programme_run_id=?',[stage.id]);
    if(!committed&&held&&held.owner===owner&&held.nonce===claim.nonce)await db.batch([
     db.prepare('DELETE FROM published_epg_stage_row WHERE programme_run_id=?').bind(stage.id),
     db.prepare('DELETE FROM published_epg_stage_chunk WHERE programme_run_id=?').bind(stage.id),
     db.prepare('DELETE FROM published_epg_stage WHERE programme_run_id=?').bind(stage.id),
    ]).catch(()=>{});
   }
   throw error;
  }
  // ADR 0333 decision 12: after presses newer than those read, or a batch that carried none of the planned statements, the live answers reach the served run by the press path. It never fails the publication.
  if(applied&&(spec.replace||spec.phase==='published')){
   const missed=applied.newest===null||applied.statements.length>0&&!answered;
   if(missed||await correction.newestPress(db)>applied.newest)await correction.catchUp(db,{slots:spec.logical.correctionSlots,slotsRun:stage.target});
  }
 }
 const after=await readAuthority(db);
 return {...after,...(historyMissed?{historyMissed}:{}),...(attachment?{attachment}:{}),...(refsReason?{refsReason}:{})};
}

// ADR 0185. The EPG checkpoint marker is `d1` when the checkpoint rows are the authority of `stage=complete`. Only then the certificate also requires the checkpoint
// to be complete with its queue attempted (`epg_checkpoint_run.queue_attempted`), so no route can certify before its queue attempt. A verified absence of the
// tables (the checkpoint migration is not applied) is false; an unreadable answer throws.
async function checkpointD1(db){
 let row;
 try{row=await one(db,'SELECT mode FROM epg_checkpoint_authority WHERE id=1');}
 catch(error){if(/no such table/i.test(String(error?.message||error)))return false;throw failed('published_epg_unavailable',error);}
 return row?.mode==='d1';
}
const CHECKPOINT_COMPLETE_SQL=" AND EXISTS (SELECT 1 FROM epg_checkpoint_run WHERE id=1 AND run_id=? AND stage='complete' AND queue_attempted=1)";
const CERTIFY_UPDATE_SQL="UPDATE published_epg_authority SET finalized_run_id=?, finalized_at=COALESCE(finalized_at,?) WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id=? AND madrid_run_key IS ? AND (finalized_run_id IS NULL OR finalized_run_id=?)";
// ADR 0185 decision 4. The certificate update and the pause clear WITHOUT their own fences and WITHOUT the abort-on-mismatch statement after the update, for
// the single completion batch of the D1 checkpoint (which carries the mode-revision and step-lease fences itself). The update is conditional: when it matches
// nothing (the pointer is on another run, the Madrid day differs) the batch still commits the completion and the certificate stays owed.
// The caller proves the column is present (`certPresent`) and the pause table (`pause`) before it asks.
export function certifyUpdateStatements(input={}){
 const id=typeof input.programmeRunId==='string'?input.programmeRunId:'';
 if(!id)throw failed('published_epg_programme');
 const day=/^\d{4}-\d{2}-\d{2}$/.test(input.madridRunKey||'')?input.madridRunKey:null;
 if(!day)throw failed('published_epg_certify_day');
 const stamp=new Date(input.now??Date.now()).toISOString();
 return [
  [CERTIFY_UPDATE_SQL+CHECKPOINT_COMPLETE_SQL,[id,stamp,id,day,id,id]],
  ...(input.pause===false?[]:[[PAUSE_CLEAR_CERT_SQL,[id]]]),
 ];
}
export async function certificateColumnPresent(env){const db=database(env);if(!db)throw failed('published_epg_unavailable');try{return await certPresent(db);}catch(error){throw failed('published_epg_unavailable',error);}}
export async function pauseTablePresent(env){const db=database(env);if(!db)throw failed('published_epg_unavailable');try{return await pausePresent(db);}catch(error){throw failed('published_epg_unavailable',error);}}

// ADR 0175. The completion certificate of the published run, read only. `column: 'absent'` is a verified absence (today's behaviour); an unreadable
// answer throws, so no caller reads it as absence.
export async function readCertificate(env){
 const db=database(env);
 if(!db)throw failed('published_epg_unavailable');
 let present;
 try{present=await certPresent(db);}catch(error){throw failed('published_epg_unavailable',error);}
 if(!present)return {column:'absent'};
 let row;
 try{row=await one(db,'SELECT programme_run_id AS programmeRunId, madrid_run_key AS madridRunKey, finalized_run_id AS finalizedRunId, finalized_at AS finalizedAt FROM published_epg_authority WHERE id=1');}
 catch(error){throw failed('published_epg_unavailable',error);}
 return {column:'present',programmeRunId:row?.programmeRunId??null,madridRunKey:row?.madridRunKey??null,finalizedRunId:row?.finalizedRunId??null,finalizedAt:row?.finalizedAt??null};
}
// ADR 0175 decision 4. The one fenced certify batch: the mode revision, the step lease (holder, mode revision, not released, expiry beyond `leaseBound`,
// all inside the batch, not a preceding read), the compare-and-set on the pointer's programme run and Madrid day, and the pause clear. Proof and clear are
// atomic. It refuses a call with no fence or no step: there is no mode-revision-only or fence-less fallback. `leaseBound` is an ISO instant, the
// step's `now` plus the boundary margin that `EpgOrchestration.assertStep` uses. A verified-absent column certifies nothing and writes nothing.
export async function certifyRun(env,input={}){
 const db=database(env);
 if(!db)throw failed('published_epg_unavailable');
 const id=typeof input.programmeRunId==='string'?input.programmeRunId:'';
 if(!id)throw failed('published_epg_programme');
 const fence=input.epgFence===undefined?env?.epgFence:input.epgFence;
 const step=input.step;
 if(fence==null||!step||typeof step.holder!=='string'||!step.holder||typeof input.leaseBound!=='string'||!input.leaseBound)throw failed('published_epg_certify_unfenced');
 if(!await certPresent(db))return {certified:false,column:'absent'};
 const stamp=new Date(input.now??Date.now()).toISOString();
 const day=/^\d{4}-\d{2}-\d{2}$/.test(input.madridRunKey||'')?input.madridRunKey:null;
 if(!day)throw failed('published_epg_certify_day');
 const pause=await pausePresent(db);
 const checkpoint=await checkpointD1(db);
 await fenced(db,[
  ...epgFenceStatements(fence),
  ["UPDATE published_epg_cas SET ok=CASE WHEN (SELECT COUNT(*) FROM epg_orchestration_document WHERE key='lease' AND json_extract(body,'$.holder')=? AND json_extract(body,'$.modeRevision') IS ? AND COALESCE(json_extract(body,'$.released'),0)=0 AND json_extract(body,'$.expiresAt')>?)=1 THEN 1 ELSE 0 END WHERE id=1",[step.holder,step.modeRevision??null,input.leaseBound]],
  [FENCE_SQL,[]],
  [CERTIFY_UPDATE_SQL+(checkpoint?CHECKPOINT_COMPLETE_SQL:''),checkpoint?[id,stamp,id,day,id,id]:[id,stamp,id,day,id]],
  [FENCE_SQL,[]],
  ...(pause?[[PAUSE_CLEAR_CERT_SQL,[id]]]:[]),
 ]);
 const readback=await readCertificate(env);
 return {certified:readback.column==='present'&&readback.finalizedRunId===id,column:readback.column,finalizedAt:readback.finalizedAt??null};
}

// ADR 0314 / AIR-1202. A generation that left the kept set loses its `published_epg_show`, `_member` and `_document` rows; its header, stage rows and `airing_history` stay. INERT unless the Worker
// variable `PUBLISHED_EPG_PRUNE` is exactly `on` (turning it on is a separate owner approval). Kept: the pinned generation and anything newer, the two `published` generations before it, and the newest
// earlier replayed generation. A generation with no show rows is not touched: with its documents it stays readable as "no shows", because a generation without documents reads as PRUNED (the
// notification reconciler then counts it from its header). That is why one batch removes the documents together with the first show rows, so a partly pruned generation already reads as pruned.
export const PRUNE_BATCH_SHOW_ROWS=5000;
export const PRUNE_STEP_SHOW_ROWS=60000;
export const PRUNE_STEP_MS=8000;
export function pruneMode(env){return env?.PUBLISHED_EPG_PRUNE==='on'?'on':'off';}
const PIN_KEY="(SELECT created_at,programme_run_id FROM published_epg_generation WHERE programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1))";
const EARLIER=(where,limit)=>"(SELECT programme_run_id FROM published_epg_generation WHERE "+where+" AND (created_at,programme_run_id)<"+PIN_KEY+" ORDER BY created_at DESC,programme_run_id DESC LIMIT "+limit+")";
// Over the alias `g`. With no pinned generation the comparison is NULL and nothing is outside the kept set.
const NOT_KEPT="(g.created_at,g.programme_run_id)<"+PIN_KEY+" AND g.programme_run_id NOT IN "+EARLIER("phase='published'",2)+" AND g.programme_run_id NOT IN "+EARLIER('discovery_replayed_at IS NOT NULL',1);
const PRUNE_CANDIDATES_SQL="SELECT g.programme_run_id AS run FROM published_epg_generation g WHERE "+NOT_KEPT+" AND EXISTS (SELECT 1 FROM published_epg_show s WHERE s.programme_run_id=g.programme_run_id) ORDER BY g.created_at,g.programme_run_id";
// The proof of ADR 0314 decision 3: every slot that had started by the generation's publication has a history row. An unreadable publication time proves nothing.
const PRUNE_PROOF_SQL="SELECT CASE WHEN "+AIRING_HISTORY_CUTOFF+" IS NULL OR EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? AND s.start_ms<="+AIRING_HISTORY_CUTOFF
 +" AND NOT EXISTS (SELECT 1 FROM airing_history h WHERE h.channel_id=s.channel_id AND h.start_ms=s.start_ms)) THEN 0 ELSE 1 END AS proven";
// The re-check inside the deletion batch: each statement deletes only while the authority is still d1 / open and the generation is still outside the kept set.
const AUTHORITY_OPEN="EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open')";
const STILL_NOT_KEPT=" AND "+AUTHORITY_OPEN+" AND EXISTS (SELECT 1 FROM published_epg_generation g WHERE g.programme_run_id=? AND "+NOT_KEPT+")";
// One bounded step, after a publication. It never throws: a publication must not fail or wait on it. Without a d1 / open authority it deletes nothing (a refused marker reads as 'failed').
// -> {outcome:'off'|'unsupported'|'ok'|'failed', ...counts}
export async function pruneOldGenerations(env,{batchRows=PRUNE_BATCH_SHOW_ROWS,stepRows=PRUNE_STEP_SHOW_ROWS,stepMs=PRUNE_STEP_MS,clock=Date.now,log=line=>console.log(line)}={}){
 if(pruneMode(env)!=='on')return {outcome:'off'};
 const out={outcome:'ok',generations:0,showRows:0,memberRows:0,documentRows:0,unproven:[],remaining:0};
 const started=clock();
 try{
  const db=database(env);
  const authority=await readAuthority(env);
  if(authority.mode!=='d1'||authority.cutover!=='open')return {outcome:'unsupported'};
  if(!await one(db,AIRING_HISTORY_PROBE_SQL)||Number((await one(db,CARRY_PROBE_SQL))?.n)!==1)return {outcome:'unsupported'};
  const candidates=(await many(db,PRUNE_CANDIDATES_SQL)).map(row=>row.run);
  let done=0;
  const full=()=>out.showRows>=stepRows||(out.showRows>0&&clock()-started>=stepMs);
  for(const run of candidates){
   if(full())break;
   if(Number((await one(db,PRUNE_PROOF_SQL,[run,run,run]))?.proven)!==1){out.unproven.push(run);continue;}
   while(!full()){
    const limit=Math.max(1,Math.min(batchRows,stepRows-out.showRows));
    const [documents,members,shows]=(await db.batch([
     db.prepare('DELETE FROM published_epg_document WHERE programme_run_id=?'+STILL_NOT_KEPT).bind(run,run),
     db.prepare('DELETE FROM published_epg_member WHERE programme_run_id=?'+STILL_NOT_KEPT).bind(run,run),
     db.prepare('DELETE FROM published_epg_show WHERE rowid IN (SELECT rowid FROM published_epg_show WHERE programme_run_id=? LIMIT ?)'+STILL_NOT_KEPT).bind(run,limit,run),
    ])).map(result=>Number(result?.meta?.changes||0));
    out.documentRows+=documents;out.memberRows+=members;out.showRows+=shows;
    if(shows<limit){
     // A short batch is either the last one or a refused re-check (the marker or the kept set moved): only an emptied generation counts.
     if(!await one(db,'SELECT 1 AS n FROM published_epg_show WHERE programme_run_id=? LIMIT 1',[run])){out.generations++;done++;}
     break;
    }
   }
  }
  out.remaining=candidates.length-done-out.unproven.length;
 }catch(error){out.outcome='failed';out.reason=String(error?.message||error).slice(0,160);}
 const report={...out,unproven:out.unproven.length,unprovenRuns:out.unproven.slice(0,8),ms:clock()-started};
 try{log(JSON.stringify({event:'published_epg_prune',...report}));}catch{}
 return out;
}

export async function publishGeneration(env,input,options={}){
 if(options.epgFence===undefined&&env?.epgFence!==undefined)options={...options,epgFence:env.epgFence};
 const db=database(env);
 const opened=await readAuthority(db);
 if(opened.mode!=='d1'||opened.cutover!=='open')throw failed('published_epg_not_authoritative');
 const programmeRunId=input?.programmeRunId==null?'':String(input.programmeRunId);
 if(!programmeRunId)throw failed('published_epg_programme');
 const phase=input.phase==='withheld'?'withheld':input.phase==='published'?'published':null;
 if(!phase)throw failed('published_epg_phase');
 if(phase==='published'&&!Object.prototype.hasOwnProperty.call(input,'expectedProgrammeRunId'))throw failed('published_epg_expected');
 const programme=input.programme;
 const watchlist=input.watchlist??{films:[]};
 const programmeText=JSON.stringify(programme);
 const watchlistText=JSON.stringify(watchlist);
 const sha=await digest(phase+'\n'+programmeText+'\n'+watchlistText);
 const existing=await one(db,'SELECT phase, payload_sha256 AS sha FROM published_epg_generation WHERE programme_run_id=?',[programmeRunId]);
 if(existing){
  if(existing.phase!==phase||existing.sha!==sha)throw failed('published_epg_conflict');
  const authority=await readAuthority(db);
  // ADR 0135: a repeated pointer publication is the replay branch, not a second publish. It may still clear a pause the first batch could not (pin behind then).
  if(phase==='published'&&authority.programmeRunId===programmeRunId&&await pausePresent(db)&&!await certPresent(db))await db.batch([db.prepare(PAUSE_CLEAR_SQL).bind(programmeRunId)]);
  return {programmeRunId,phase,replay:true,pointed:authority.programmeRunId===programmeRunId,authoritative:true};
 }
 const logical=logicalRows(programme,watchlist,programmeText,watchlistText,true);
 const authority=await stageCommit(db,{stageId:programmeRunId,target:programmeRunId,phase,sha,publishedAt:input.publishedAt??programme?.updatedAt??null,expected:input.expectedProgrammeRunId??null,madridRunKey:/^\d{4}-\d{2}-\d{2}$/.test(input.madridRunKey||'')?input.madridRunKey:null,logical},options);
 if(phase==='published'&&authority.programmeRunId!==programmeRunId)throw failed('published_epg_fence');
 return {programmeRunId,phase,replay:false,pointed:phase==='published',authoritative:true,generation:authority.generation,...(authority.historyMissed?{historyMissed:true}:{}),...(authority.attachment?{attachment:authority.attachment}:{}),...(authority.refsReason?{refsReason:authority.refsReason}:{})};
}

async function replacePart(env,target,kind,programme,watchlist,options){
 if(options.epgFence===undefined&&env?.epgFence!==undefined)options={...options,epgFence:env.epgFence};
 const db=database(env);
 const authority=await readAuthority(env);
 const current=await currentGeneration(env);
 if(!current)return null;
 if(!current.programmeRunId||current.programmeRunId!==target)return false;
 const expectedGeneration=Number.isInteger(options.expectedGeneration)?options.expectedGeneration:current.generation;
 if(current.generation!==expectedGeneration)return false;
 const storedProgramme=kind==='programme'?programme:await readDocument(env,target,'programme');
 const storedWatchlist=kind==='watchlist'?watchlist:await readDocument(env,target,'watchlist');
 if(!storedProgramme||!storedWatchlist)throw failed('published_epg_unavailable');
 const stageId=target+'#'+kind+'#'+expectedGeneration;
 const programmeText=JSON.stringify(storedProgramme);
 const watchlistText=JSON.stringify(storedWatchlist);
 const generation=await one(db,'SELECT phase FROM published_epg_generation WHERE programme_run_id=?',[target]);
 if(!generation)throw failed('published_epg_unavailable');
 const sha=await digest(generation.phase+'\n'+programmeText+'\n'+watchlistText);
 // AIR-846 (review P2): the same-run replacement is inert for the typed references. It deletes and re-inserts the run's show rows from the document, so it never derives a reference for a run that
 // was published without one (no backfill, ADR 0248 decision 12); a replaced generation reads as reference-less until the next normal publication.
 const logical=logicalRows(storedProgramme,storedWatchlist,programmeText,watchlistText);
 if(kind==='watchlist'){logical.members=logical.members.filter(member=>member.kind==='watchlist');logical.shows=[];logical.documents=logical.documents.filter(row=>row.docKind==='watchlist');}
 else{logical.members=logical.members.filter(member=>member.kind==='programme');logical.documents=logical.documents.filter(row=>row.docKind==='programme');}
 try{
  await stageCommit(db,{stageId,target,phase:generation.phase,sha,publishedAt:null,replace:kind,expectedGeneration,logical},{...options,owner:options.owner||crypto.randomUUID()});
 }catch(error){
  if(error?.code==='published_epg_fence'||error?.code==='published_epg_lease')return false;
  throw error;
 }
 const after=await currentGeneration(env);
 if(!after||after.generation!==expectedGeneration+1||after.programmeRunId!==target)return false;
 const body=kind==='watchlist'?storedWatchlist:storedProgramme;
 const key=kind==='watchlist'?WATCHLIST_KEY:PROGRAMME_KEY;
 if(env.BUCKET&&typeof env.BUCKET.put==='function'&&typeof env.BUCKET.get==='function'){
  // The root watchlist goes through the guarded writer; the programme root and the generation-addressed copies are independent of the Watchlist marker, and of each other: a failure of the root (which may
  // belong to another workflow) never skips the generation copy.
  try{
   if(key===WATCHLIST_KEY)await putWatchlistRoot(env,body);
   else await putStable(env.BUCKET,key,body);
  }catch{/* The D1 commit stands. A later read repairs the mirror. */}
  try{await putStable(env.BUCKET,generationObjectKey(target,key),body);}catch{/* same */}
 }
 return true;
}
export async function patchProgramme(env,programmeRunId,programme,options={}){
 if(!programme||!Array.isArray(programme.films))throw failed('published_epg_programme');
 return replacePart(env,programmeRunId,'programme',programme,null,options);
}
export async function saveWatchlist(env,watchlist,options={}){
 const authority=await readAuthority(env);
 const current=await currentGeneration(env);
 if(!current)return null;
 if(!watchlist||!Array.isArray(watchlist.films))throw failed('published_epg_watchlist');
 if(!current.programmeRunId)return false;
 return replacePart(env,current.programmeRunId,'watchlist',null,watchlist,options);
}

const JSON_PUT={httpMetadata:{contentType:'application/json'}};
async function objectText(object){
 if(!object)return null;
 if(typeof object.text==='function')return object.text();
 return JSON.stringify(await object.json());
}
async function putStable(bucket,key,value){
 const text=JSON.stringify(value);
 const current=await bucket.get(key);
 if(current){
  if(await objectText(current)===text)return current.etag??null;
  if(!current.etag)return null;
  const saved=await bucket.put(key,text,{...JSON_PUT,onlyIf:{etagMatches:current.etag}});
  return saved?.etag??null;
 }
 const saved=await bucket.put(key,text,{...JSON_PUT,onlyIf:{etagDoesNotMatch:'*'}});
 return saved?.etag??null;
}
// The root watchlist mirror matches when the stored list equals the wanted one; the suffix token is not part of the comparison.
async function mirrorRoot(bucket,value){
 const object=await bucket.get(WATCHLIST_KEY);
 if(!object)return {match:false,etag:null};
 const stored=rootSemantic(await objectText(object));
 return {match:stored!==null&&stored===rootSemantic(value),etag:object.etag??null};
}
async function mirrorObject(bucket,key,value){
 const object=await bucket.get(key);
 if(!object)return {match:false,etag:null};
 const text=await objectText(object);
 return {match:text===JSON.stringify(value),etag:object.etag??null};
}
// ADR 0186 (AIR-569): once the Watchlist is its own D1 authority (marker `d1`) the root `watchlist.json` mirror belongs to the Letterboxd Sync and its reconcile, and the EPG must never overwrite it with an
// EPG-pinned copy. The generation-addressed copy `epg/generations/<run>/watchlist.json` stays EPG-owned. Absent tables (`no such table`) mean the marker does not exist: the EPG owns the root mirror, as before.
// Any other storage error fails closed (the root write is skipped; the next repair retries).
// AIR-571 (C3). The root `watchlist.json` mirror and its writer contract.
//
// Who may write it: an EPG-side writer only while the Watchlist marker is POSITIVELY `epg` and `open` (a verified singleton row with a valid mode, writes, generation and its fence row), or while the schema
// that has the marker is positively absent (a database below 0031: `no such table` for `watchlist_authority`). Everything else blocks, fail closed: `d1`, `held`, a missing singleton row, an unexpected or
// contradicting value, an unreadable marker. `watchlistRootOwned` is the negation of that predicate.
//
// The representation fence. A conditional put by etag is only as strong as the etag: the etag is a content digest, so two writers could produce the same bytes again and a stale writer holding the first etag
// would win after an ABA. Every root write therefore carries a token that no JSON reader can see: a trailing whitespace suffix after the document (`\n`, an optional run of tabs naming the held generation of a
// fence, `\n`, then a 64-symbol space/tab nonce, a FRESH one for each write on every side: the EPG writer here, the cutover operator's fence, and any future Letterboxd-side writer). A write is skipped only when the stored
// list is SEMANTICALLY equal (the parsed document, the suffix ignored). No representation is ever restored, so an etag a stale writer read before a fence can never match again, and `activate` accepts only a fence
// written for its own generation. Parsers, the API and every other reader see the same document as before: JSON allows whitespace after the top-level value.
const ROOT_NONCE_SYMBOLS=64;
function rootNonce(){
 const bytes=crypto.getRandomValues(new Uint8Array(ROOT_NONCE_SYMBOLS/8));
 let bits='';
 for(const byte of bytes)for(let shift=7;shift>=0;shift--)bits+=(byte>>shift)&1?'\t':' ';
 return bits;
}
// The bytes of a root write: the compact document and the suffix. `fenceGeneration` (an integer) marks a fence of that held generation.
export function serializeRoot(document,{fenceGeneration=null,nonce=rootNonce()}={}){
 return JSON.stringify(document)+'\n'+(fenceGeneration==null?'':'\t'.repeat(fenceGeneration+1))+'\n'+nonce;
}
// The semantic content of a root: the parsed document, the suffix ignored. -> string | null
export function rootSemantic(input){
 try{const document=typeof input==='string'?JSON.parse(input):input;return document&&typeof document==='object'&&!Array.isArray(document)?JSON.stringify(document):null;}catch{return null;}
}
// The fence of a root text, or null when it is not a fence: {generation, nonce}.
export function rootFence(text){
 const match=/\n(\t+)\n([ \t]{64})$/.exec(String(text));
 return match?{generation:match[1].length-1,nonce:match[2]}:null;
}
// -> true when an EPG-side root write may proceed. The same contract as `WatchlistD1.readAuthority` (src/watchlist-d1.js): the legacy case is the schema BELOW the Watchlist migration (a stored schema_contract version under 31)
// with NONE of its tables; a partial table set, a schema at or above 31 without the tables, a missing or invalid marker row, a missing fence row and any unreadable answer are all closed. A test pins these two constants
// to the ones of src/watchlist-d1.js.
export const WATCHLIST_ROOT_SCHEMA_VERSION=31;
export const WATCHLIST_ROOT_TABLES=Object.freeze(['watchlist_authority','watchlist_cas','watchlist_current','watchlist_staging','watchlist_snapshot','watchlist_member','watchlist_change','watchlist_effect','watchlist_admission_pending']);
async function watchlistRootWritable(env){
 const db=database(env);
 // The explicit local stand-in (no D1 at all, as WatchlistD1.readAuthority) keeps today's behavior.
 const standin=env?.WATCHLIST_DB_OPTIONAL==='standin';
 if(!db||typeof db.prepare!=='function')return standin;
 let present;
 try{
  const rows=await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+WATCHLIST_ROOT_TABLES.map(name=>"'"+name+"'").join(',')+')');
  present=rows.map(row=>row.name);
 }catch{return false;}
 if(!present.length){
  // No Watchlist table at all: legacy ONLY when the stored schema is below the Watchlist migration; at or above it the tables are missing, which is a contradiction and closed.
  if(standin)return true;
  try{const version=Number((await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version);return Number.isFinite(version)&&version<WATCHLIST_ROOT_SCHEMA_VERSION;}catch{return false;}
 }
 if(WATCHLIST_ROOT_TABLES.some(name=>!present.includes(name)))return false;
 let row;
 try{row=await one(db,'SELECT mode, writes, generation, (SELECT COUNT(*) FROM watchlist_cas WHERE id=1) AS cas FROM watchlist_authority WHERE id=1');}catch{return false;}
 return !!row&&row.mode==='epg'&&row.writes==='open'&&Number.isInteger(Number(row.generation))&&Number(row.cas)===1;
}
export async function watchlistRootOwned(env){return !(await watchlistRootWritable(env));}
// The ONE writer of the root `watchlist.json` on the EPG side (every EPG-side path goes through it: the part replacement, the mirror writer and its repair, and the Worker's fallback tail).
// A state that is already known not to be writable is refused BEFORE the object is touched (the root then belongs to another workflow and its errors are not this writer's). On a write path the order is the
// fence: (1) read the object and take its etag, (2) read the marker AGAIN after that read, (3) put only if the etag is still the one read, with a fresh token. A writer that read before a fence fails (3);
// one that reads after it finds the marker `held` or `d1` at (2).
// -> {blocked:true} (not writable: nothing was read or written) | {blocked:false,etag} (written, or semantically equal) | {blocked:false,etag:null} (a lost compare-and-swap, an object without an etag, or no bucket)
export async function putWatchlistRoot(env,value){
 const bucket=env?.BUCKET;
 if(!bucket||typeof bucket.put!=='function'||typeof bucket.get!=='function')return {blocked:false,etag:null};
 if(!(await watchlistRootWritable(env)))return {blocked:true,etag:null};
 const wanted=rootSemantic(value);
 const current=await bucket.get(WATCHLIST_KEY);
 if(!(await watchlistRootWritable(env)))return {blocked:true,etag:null};
 if(current){
  const stored=rootSemantic(await objectText(current));
  if(stored!==null&&stored===wanted)return {blocked:false,etag:current.etag??null};
  if(!current.etag)return {blocked:false,etag:null};
  const saved=await bucket.put(WATCHLIST_KEY,serializeRoot(value),{...JSON_PUT,onlyIf:{etagMatches:current.etag}});
  return {blocked:false,etag:saved?.etag??null};
 }
 const saved=await bucket.put(WATCHLIST_KEY,serializeRoot(value),{...JSON_PUT,onlyIf:{etagDoesNotMatch:'*'}});
 return {blocked:false,etag:saved?.etag??null};
}
// AIR-571 (M1). The ONE writer of the standalone root `watchlist.json` once the Watchlist is its own authority (marker `d1`/`open`): the Letterboxd mirror reconcile. It is the mirror image of putWatchlistRoot: the EPG-side
// writer refuses a `d1` marker, this one refuses everything else. The document is the standalone mirror of the current snapshot (`source: watchlist_authority`, `snapshotId`, `snapshotVersion`, `lastSuccessAt`).
// Order, the fence: (1) the guard (marker positively `d1`/`open` at the generation the caller read, the Letterboxd mode `cloudflare` at the caller's epoch, the current pointer equal to the target being delivered, all in ONE read) BEFORE any object I/O; (2) read the object and its etag;
// (3) the guard AGAIN after that read; (4) a stored list that is already semantically equal is delivered without a write; (5) a put conditional on the etag read, with a fresh token (nonce) so no representation is
// ever reused; (6) a PROOF: the object is read back and must be semantically the wanted document, because the answer of a put is not proof (a lost reply may be a committed write or not). A put that threw, a
// refused condition or an unreadable readback is `proven: false`: the caller records a failed attempt and never acknowledges delivery.
// -> {blocked:true} | {blocked:false,proven:true,etag,wrote} | {blocked:false,proven:false,reason}
// ONE read decides ownership and the target: the marker (`d1`/`open` at the generation read, fence row present), the Letterboxd mode (`cloudflare` at the epoch) and the CURRENT pointer (snapshot id and success time
// equal to the target this pass is delivering). -> 'ok' | 'target_moved' | 'not_owner' | 'unreadable'
async function standaloneRootState(env,{generation,epoch,target}){
 const db=database(env);
 if(!db||typeof db.prepare!=='function')return 'not_owner';
 let row;
 try{
  row=await one(db,"SELECT (SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?) AS marker, (SELECT COUNT(*) FROM watchlist_cas WHERE id=1) AS cas, (SELECT COUNT(*) FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=?) AS mode, (SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND snapshot_id=? AND last_success_at=?) AS target",[generation,epoch,target.snapshotId,target.lastSuccessAt]);
 }catch{return 'unreadable';}
 if(!row||Number(row.marker)!==1||Number(row.cas)!==1||Number(row.mode)!==1)return 'not_owner';
 return Number(row.target)===1?'ok':'target_moved';
}
export async function putStandaloneWatchlistRoot(env,document,{generation,epoch,target}){
 const bucket=env?.BUCKET;
 if(!bucket||typeof bucket.put!=='function'||typeof bucket.get!=='function'||!Number.isInteger(generation)||!Number.isInteger(epoch)||typeof target?.snapshotId!=='string'||typeof target?.lastSuccessAt!=='string')return {blocked:false,proven:false,reason:'bucket_unavailable'};
 const wanted=rootSemantic(document);
 if(wanted===null)return {blocked:false,proven:false,reason:'document_invalid'};
 const before=await standaloneRootState(env,{generation,epoch,target});
 if(before==='not_owner')return {blocked:true};
 if(before!=='ok')return {blocked:false,proven:false,reason:before};
 let current;
 try{current=await bucket.get(WATCHLIST_KEY);}catch{return {blocked:false,proven:false,reason:'root_unreadable'};}
 // The guard AFTER the etag read asserts the exact current target together with ownership (ONE read): a pass that resumed after a newer target was delivered finds it moved and writes nothing, so it can never
 // overwrite a newer root with an older list that D1 would then claim as delivered.
 const guard=await standaloneRootState(env,{generation,epoch,target});
 if(guard==='not_owner')return {blocked:true};
 if(guard!=='ok')return {blocked:false,proven:false,reason:guard};
 if(current){
  let stored=null;
  try{stored=rootSemantic(await objectText(current));}catch{return {blocked:false,proven:false,reason:'root_unreadable'};}
  if(stored!==null&&stored===wanted)return {blocked:false,proven:true,etag:current.etag??null,wrote:false};
  if(!current.etag)return {blocked:false,proven:false,reason:'root_without_etag'};
 }
 let putFailed=false;
 try{
  const saved=await bucket.put(WATCHLIST_KEY,serializeRoot(document),{...JSON_PUT,onlyIf:current?{etagMatches:current.etag}:{etagDoesNotMatch:'*'}});
  if(saved==null)putFailed=true;
 }catch{putFailed=true;}
 // The proof, whatever the put said.
 let after;
 try{after=await bucket.get(WATCHLIST_KEY);}catch{return {blocked:false,proven:false,reason:'readback_unreadable'};}
 if(!after)return {blocked:false,proven:false,reason:putFailed?'put_refused':'readback_absent'};
 let text=null;
 try{text=await objectText(after);}catch{return {blocked:false,proven:false,reason:'readback_unreadable'};}
 if(rootSemantic(text)!==wanted)return {blocked:false,proven:false,reason:putFailed?'put_refused':'readback_mismatch'};
 return {blocked:false,proven:true,etag:after.etag??null,wrote:!putFailed};
}
export async function writeMirrors(env,input){
 const db=database(env);
 const authority=await readAuthority(db);
 if(!authority.ready||authority.programmeRunId!==input.programmeRunId)return false;
 const bucket=env.BUCKET;
 if(!bucket||typeof bucket.put!=='function'||typeof bucket.get!=='function')return false;
 try{
  const programmeCopy=await putStable(bucket,generationObjectKey(input.programmeRunId,'programme.json'),input.programme);
  const rootProgramme=await putStable(bucket,PROGRAMME_KEY,input.programme);
  if(!programmeCopy||!rootProgramme)return false;
  let watchlistEtag=null;
  if(input.watchlist){
   const root=await putWatchlistRoot(env,input.watchlist);
   if(!root.blocked)watchlistEtag=root.etag;
   const watchlistCopy=await putStable(bucket,generationObjectKey(input.programmeRunId,'watchlist.json'),input.watchlist);
   if((!root.blocked&&!watchlistEtag)||!watchlistCopy)return false;
  }
  let pointerEtag=authority.mirrorEtag;
  if(input.phase!=='withheld'){
   pointerEtag=await putStable(bucket,POINTER_KEY,{programmeRunId:input.programmeRunId,phase:'published'});
  }
  if(!pointerEtag)return false;
  await fenced(db,[
   ['UPDATE published_epg_authority SET mirror_programme_run_id=?, mirror_etag=?, mirror_watchlist_etag=COALESCE(?, mirror_watchlist_etag) WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND programme_run_id=? AND generation=?',[input.programmeRunId,pointerEtag,watchlistEtag,input.programmeRunId,authority.generation]],
   [FENCE_SQL,[]],
  ]);
  const after=await readAuthority(db);
  return after.mirrorProgrammeRunId===input.programmeRunId&&after.mirrorEtag===pointerEtag&&(watchlistEtag==null||after.mirrorWatchlistEtag===watchlistEtag);
 }catch{return false;}
}
export async function repairMirrors(env){
 const authority=await readAuthority(env);
 const current=await currentGeneration(env);
 if(!current?.programmeRunId)return current?{mirrored:false,aligned:false,wrote:false,authority:current}:{mirrored:false,aligned:false,wrote:false};
 const bucket=env?.BUCKET;
 if(!bucket||typeof bucket.get!=='function')return {mirrored:false,aligned:false,wrote:false,authority:current};
 const programme=await readCompletedProgramme(env,current.programmeRunId);
 const watchlist=await readDocument(env,current.programmeRunId,'watchlist');
 if(!programme||!watchlist)return {mirrored:false,aligned:false,wrote:false,authority:current};
 const run=current.programmeRunId;
 const pointer=await mirrorObject(bucket,POINTER_KEY,{programmeRunId:run,phase:'published'});
 const programmeMirror=await mirrorObject(bucket,PROGRAMME_KEY,programme);
 // The root watchlist is compared only while the EPG may own it (a state that is not writable is never read: its errors belong to another workflow), and semantically (the token ignored).
 const rootOwned=await watchlistRootOwned(env);
 const watchlistMirror=rootOwned?{match:true,etag:null}:await mirrorRoot(bucket,watchlist);
 const programmeCopy=await mirrorObject(bucket,generationObjectKey(run,'programme.json'),programme);
 const watchlistCopy=await mirrorObject(bucket,generationObjectKey(run,'watchlist.json'),watchlist);
 const aligned=pointer.match&&pointer.etag===current.mirrorEtag&&programmeMirror.match&&(rootOwned||(watchlistMirror.match&&watchlistMirror.etag===current.mirrorWatchlistEtag))&&programmeCopy.match&&watchlistCopy.match;
 if(aligned)return {mirrored:true,aligned:true,wrote:false,authority:current};
 const mirrored=await writeMirrors(env,{programmeRunId:run,programme,watchlist,phase:'published'});
 return {mirrored,aligned:false,wrote:!!mirrored,authority:await readAuthority(env)};
}
