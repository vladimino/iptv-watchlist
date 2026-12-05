// AIR-808 (ADR 0243 decision 3, slice S3, first inert slice): the ONE maintenance seam of the derived Film search index.
//
// INERT: no Worker, browser or Admin path imports this module yet and the build does not bundle it. It is the single place that turns the authoritative name inputs of ONE
// Film into the statements that replace that Film's term rows and sort row as one unit (the pure builder `src/domain/film-search-index.js`, S2), that preserves the names of a
// merged Film as alias facts, and that proves the stored rows against the authority (exact readback). Every writer of the inventory (tests/film-search-writer-inventory.mjs) will
// call it in its own fenced batch in the slices that follow; none does yet, and with `film_search_term` absent a writer would add nothing (`filmSearchIndexPresent`).
//
// It decides no title. The authoritative display title (the output of the canonical title resolution over owner evidence, the reviewed dictionary and the automatic sources,
// ADR 0243 decision 2) is an INPUT, resolved by the caller under its own fence; the index is never read back as an input. It imports no module that writes (no `fenced`, no
// localization source writer), so it can be scoped in front of the canonical writers in the Worker bundle without a circular import: the owner-evidence fence is built by the
// caller with its own `assertSql`, passed in.
//
// One title policy for read, write, receipt, reconcile and index: `FILM_TITLE_POLICY` is the resolver identity of the active fixed-order policy (AIR-781 delivered the opt-in
// Russian-first policy; it is NOT activated here). Every receipt or readback of the index carries it, so a later policy switch changes every consumer at once and is never a
// silent difference between the writer and the repair.
//
// Provider limits (official D1 limits page, read 2026-12-05): 100 bound parameters per query, 100 000 bytes per SQL statement, 2 000 000 bytes per string, BLOB or row, and a
// `db.batch()` counts as ONE query against the 1000 queries per Worker invocation (Workers Paid); the limits of one statement apply to each statement of a batch. The project's
// statement caps (60 for a fenced canonical batch, 950 and 1 000 000 bytes for the owner whole-set replace) are project caps, not provider limits: the index statements ride
// OUTSIDE them (`INDEX_STATEMENTS_OUTSIDE_WRITER_CAP`), so a supported write is never refused because its index unit grew, and no new product cap is introduced.
import {many,one} from './film-person-authority.js';
import {buildFilmSearchRows,planFilmSearchReplace,D1_MAX_BOUND_PARAMETERS,D1_MAX_ROW_BYTES,D1_MAX_STATEMENT_BYTES} from './domain/film-search-index.js';

export const INDEX_STATEMENTS_OUTSIDE_WRITER_CAP=true;
// The resolver identity of the title policy the index is derived under. Same shape and values as PROJECTION_RESOLVER of src/film-localization-projection.js (a deepEqual test binds them),
// so the receipts of the projection writer keep their digests.
export const FILM_TITLE_POLICY=Object.freeze({version:1,order:Object.freeze(['letterboxd','tmdb','wikidata','epg','discovery'])});
// Alias kinds written by a merge. They are alias FACTS of the survivor (authority), so the terms are derived from them like from any other alias and a rebuild from authority
// reproduces the same rows.
export const MERGED_TITLE='merged_title';
export const MERGED_OWNER_CANDIDATE='merged_owner_candidate';
const encoder=new TextEncoder();
const bytes=text=>encoder.encode(text).length;
const FILM_ID=/^film:./;

// True only when BOTH derived tables exist. An absent schema (version below 60, or the tables dropped) means the writer keeps its current statements byte for byte.
export async function filmSearchIndexPresent(db){
 const row=await one(db,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('film_search_term','film_search_sort')");
 return Number(row?.n)===2;
}

// Read only. The stored name inputs of one Film: its original title (null when absent) and every alias value with its kind. `exists` is false for a missing Film. The authoritative
// display title is not here: it comes from the canonical title resolution.
export async function readFilmNameInputs(db,filmId){
 const film=await one(db,'SELECT original_title FROM film WHERE id=?',[filmId]);
 const aliases=await many(db,'SELECT kind,value FROM film_alias WHERE film_id=? ORDER BY kind,value',[filmId]);
 return {exists:!!film,originalTitle:film?.original_title??null,aliases:aliases.map(row=>({kind:row.kind,value:row.value}))};
}

// PURE. The name set after a write: `pending` is what the writer is about to change (originalTitle replaces the stored one only when it is a non-empty string, like the COALESCE of
// the Film upsert; aliases are added to the stored set, never removed by an upsert). The result feeds buildFilmSearchRows.
export function nameInputsAfter(stored,pending={}){
 const originalTitle=typeof pending.originalTitle==='string'&&pending.originalTitle!==''?pending.originalTitle:stored.originalTitle;
 const aliases=[...stored.aliases.map(item=>item.value),...(pending.aliases||[]).map(item=>typeof item==='string'?item:item?.value)].filter(value=>typeof value==='string');
 return {originalTitle,aliases};
}

// PURE. The replacement of one Film's index unit from its authoritative name inputs: {rows, statements}. `displayTitle` is the authoritative title or null (title missing, or an owner
// conflict: the conflicting owner values are never indexed as a title and no lower tier replaces them, so the owner-sourced name is absent while the other names stay).
export function planFilmIndexUnit({filmId,displayTitle=null,originalTitle=null,aliases=[]}){
 const rows=buildFilmSearchRows({filmId,displayTitle,originalTitle,aliases});
 return {rows,statements:planFilmSearchReplace(rows)};
}

// PURE. The index statements of a Film that no longer exists (the source of a merge). They run BEFORE the Film delete: the Film foreign key refuses the delete while either row remains.
export function planFilmIndexRemoval(filmId){
 if(typeof filmId!=='string'||!FILM_ID.test(filmId))throw new TypeError('film_search_index_film_id');
 return [
  checked('DELETE FROM film_search_term WHERE film_id = ?',[filmId]),
  checked('DELETE FROM film_search_sort WHERE film_id = ?',[filmId]),
 ];
}

// PURE. The alias facts a merge preserves on the survivor before the source rows are deleted (ADR 0243 decision 3, both merge writers). Inputs are the source's authoritative names:
// `originalTitle` (film.original_title), `displayTitle` (the authoritative display title resolved at merge time, never the possibly stale projection row) and `ownerCandidates`
// (the conflicting owner values of an unresolved owner conflict, kept without electing a winner). Each fact carries provenance (source film, merge time, which name). Statements are
// idempotent (`ON CONFLICT DO NOTHING`) and a blank or duplicate value gives none.
export function mergedNameStatements({from,to,at,originalTitle=null,displayTitle=null,ownerCandidates=[]}){
 for(const [label,id] of [['from',from],['to',to]])if(typeof id!=='string'||!FILM_ID.test(id))throw new TypeError('film_search_index_merge_'+label);
 if(typeof at!=='string'||!at)throw new TypeError('film_search_index_merge_at');
 const facts=[];
 const seen=new Set();
 const add=(kind,name,value,extra={})=>{
  if(typeof value!=='string')return;
  const text=value.trim();
  if(!text)return;
  const key=kind+'\u0000'+text;
  if(seen.has(key))return;
  seen.add(key);
  facts.push([kind,text,JSON.stringify({source:'merge',fromFilmId:from,at,name,...extra})]);
 };
 add(MERGED_TITLE,'original_title',originalTitle);
 add(MERGED_TITLE,'display_title',displayTitle);
 for(const item of ownerCandidates){
  const value=typeof item==='string'?item:item?.value;
  add(MERGED_OWNER_CANDIDATE,'owner_candidate',value,item&&typeof item==='object'&&item.sourceKey?{sourceKey:item.sourceKey}:{});
 }
 return facts.map(([kind,value,provenance])=>checked('INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(film_id,kind,value) DO NOTHING',[to,kind,value,provenance]));
}

function checked(sql,params){
 if(params.length>D1_MAX_BOUND_PARAMETERS)throw new RangeError('film_search_index_too_many_parameters');
 if(bytes(sql)>D1_MAX_STATEMENT_BYTES)throw new RangeError('film_search_index_statement_too_large');
 for(const value of params)if(typeof value==='string'&&bytes(value)>D1_MAX_ROW_BYTES)throw new RangeError('film_search_index_row_too_large');
 return {sql,params};
}

// PURE. What a statement list costs against the provider limits, for the tests and for a writer that wants to report it: statement count, encoded bytes (SQL text plus bound
// values, the way owner-review-d1 counts a batch), the largest statement, the largest bound-parameter list and the largest single bound string. The ACTUAL encoded size, not
// only the length of one string.
export function measureStatements(statements){
 let total=0,maxStatement=0,maxParams=0,maxString=0;
 for(const {sql,params} of statements){
  let size=bytes(sql);
  for(const value of params){
   const text=value==null?'null':String(value);
   size+=bytes(text)+2;
   if(typeof value==='string')maxString=Math.max(maxString,bytes(value));
  }
  total+=size;
  maxStatement=Math.max(maxStatement,size);
  maxParams=Math.max(maxParams,params.length);
 }
 return {statements:statements.length,bytes:total,maxStatementBytes:maxStatement,maxParams,maxStringBytes:maxString};
}

// Read only. The exact readback of one Film's unit against its authority: the stored term rows and the sort row against the rows the builder gives for the same inputs.
// 'exact' is the only proof; 'missing' (no stored term row and no sort row) and 'stale' (any difference) are never a proof. Carries FILM_TITLE_POLICY so a receipt binds the title policy it was derived under.
export async function filmSearchIndexReadback(db,input){
 const expected=buildFilmSearchRows(input);
 const stored=await many(db,'SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id=? ORDER BY kind,term,name_id',[expected.filmId]);
 const sort=await one(db,'SELECT sort_key,unnamed FROM film_search_sort WHERE film_id=?',[expected.filmId]);
 const key=row=>row.kind+'\u0000'+row.term+'\u0000'+row.nameId+'\u0000'+row.srcMask;
 const want=expected.terms.map(row=>key(row)).sort();
 const have=stored.map(row=>key({kind:row.kind,term:row.term,nameId:Number(row.name_id),srcMask:Number(row.src_mask)})).sort();
 const sortSame=!!sort&&sort.sort_key===expected.sort.sortKey&&Number(sort.unnamed)===expected.sort.unnamed;
 let state='exact';
 if(!stored.length&&!sort)state='missing';
 else if(want.length!==have.length||want.some((item,index)=>item!==have[index])||!sortSame)state='stale';
 return {state,filmId:expected.filmId,terms:have.length,policy:FILM_TITLE_POLICY};
}
