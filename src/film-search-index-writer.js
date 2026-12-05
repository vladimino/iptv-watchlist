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
// Provider limits (official D1 limits page, read 2026-12-05): 100 bound parameters per query, 100 000 bytes per SQL statement, 2 000 000 bytes per string, BLOB or row, a
// `db.batch()` counts as ONE query against the per-invocation query limit, and the whole batch is bound by the 30 s query duration plus the Worker CPU and memory limits. The
// project's statement caps (60 for a fenced canonical batch, 950 and 1 000 000 bytes for the owner whole-set replace) are PROJECT caps, not provider limits. This module takes no
// position on them: it plans and MEASURES the index statements only. Each wiring slice must justify the COMPLETE fenced transaction budget (writer statements plus index
// statements) from the real workload shape and the provider limits above, keep every supported edit, and write the index in the writer's own fenced batch, never separately.
import {many,one} from './film-person-authority.js';
import {buildFilmSearchRows,planFilmSearchReplace,D1_MAX_BOUND_PARAMETERS,D1_MAX_ROW_BYTES,D1_MAX_STATEMENT_BYTES} from './domain/film-search-index.js';
import {FILM_TITLE_POLICY} from './film-title-policy.js';

// The title policy the index is derived under: the ONE shared descriptor (src/film-title-policy.js), the same object the projection receipts and the localization sources use.
export {FILM_TITLE_POLICY};
// Alias kinds written by a merge. They are alias FACTS of the survivor (authority), so the terms are derived from them like from any other alias and a rebuild from authority
// reproduces the same rows.
export const MERGED_TITLE='merged_title';
export const MERGED_OWNER_CANDIDATE='merged_owner_candidate';
const encoder=new TextEncoder();
const bytes=text=>encoder.encode(text).length;
const FILM_ID=/^film:./;

const TERM_COLUMNS=['kind','term','film_id','name_id','src_mask'];
const SORT_COLUMNS=['film_id','sort_key','unnamed'];
const sameColumns=(rows,want)=>rows.length===want.length&&want.every(name=>rows.some(row=>row.name===name));

// The structural state of the derived tables: 'absent' (neither table: a genuine pre-0060 schema), 'present' (both, with their columns) or 'inconsistent' (one table, or a table
// with other columns: a partial or damaged schema). Read only.
export async function filmSearchIndexSchemaState(db){
 const tables=await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('film_search_term','film_search_sort')");
 if(!tables.length)return 'absent';
 if(tables.length!==2)return 'inconsistent';
 const term=await many(db,"SELECT name FROM pragma_table_info('film_search_term')");
 const sort=await many(db,"SELECT name FROM pragma_table_info('film_search_sort')");
 return sameColumns(term,TERM_COLUMNS)&&sameColumns(sort,SORT_COLUMNS)?'present':'inconsistent';
}

// True when the index exists, false only for a genuinely absent (pre-0060) schema. A partial or inconsistent schema FAILS CLOSED: a writer must not update the authority silently
// without the index it believes it maintains.
export async function filmSearchIndexPresent(db){
 const state=await filmSearchIndexSchemaState(db);
 if(state==='inconsistent')throw new Error('film_search_index_schema_inconsistent');
 return state==='present';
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

// The merged alias upsert. A first merge inserts the contributions as a JSON array; a later merge of the same (kind,value) APPENDS its contributions to the stored provenance (a
// legacy object becomes the first element, legacy text or an invalid JSON text becomes {legacy_text}, NULL becomes empty), exact duplicates collapse, so a replay is idempotent
// and no earlier evidence is overwritten.
const MERGED_ALIAS_UPSERT="INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(film_id,kind,value) DO UPDATE SET provenance_json=(SELECT json_group_array(CASE WHEN t IN ('object','array') THEN json(v) ELSE v END) FROM (SELECT DISTINCT t,v FROM (SELECT type AS t,value AS v FROM json_each(CASE WHEN film_alias.provenance_json IS NULL THEN '[]' WHEN NOT json_valid(film_alias.provenance_json) THEN json_array(json_object('legacy_text',film_alias.provenance_json)) WHEN json_type(film_alias.provenance_json)='array' THEN film_alias.provenance_json ELSE json_array(json(film_alias.provenance_json)) END) UNION ALL SELECT type,value FROM json_each(excluded.provenance_json)) ORDER BY v))";

// Read only. The stored provenance TEXT of the survivor's aliases (null stays null), the input of the whole-row check of mergedNameStatements.
export async function readAliasProvenance(db,filmId){
 const rows=await many(db,'SELECT kind,value,provenance_json FROM film_alias WHERE film_id=?',[filmId]);
 return rows.map(row=>({kind:row.kind,value:row.value,provenanceJson:row.provenance_json??null}));
}

// PURE. The provenance elements a stored text becomes under the upsert above (the model of its CASE): NULL is empty, an invalid text is wrapped, an array is itself, any other
// JSON value becomes the first element.
function storedElements(text){
 if(text==null)return [];
 let parsed;
 try{parsed=JSON.parse(text);}catch{return [{legacy_text:String(text)}];}
 return Array.isArray(parsed)?parsed:[parsed];
}

// PURE. The alias facts a merge preserves on the survivor before the source rows are deleted (ADR 0243 decision 3, both merge writers). Inputs are the source's authoritative names:
// `originalTitle` (film.original_title), `displayTitle` (the authoritative display title resolved at merge time, never the possibly stale projection row) and `ownerCandidates`
// (the conflicting owner values of an unresolved owner conflict, kept without electing a winner). The alias VALUE is one searchable name and gets ONE statement; its provenance is a
// list of CONTRIBUTIONS {source,fromFilmId,at,names,sourceKey?}: the same text in two roles of one source Film is one contribution with both names, and the same text from another
// source Film or another owner source key is ANOTHER contribution on the same alias, never discarded. `existing` ({kind,value,provenanceJson}, from readAliasProvenance) is the stored
// state: the COMPLETE final provenance of each alias (stored elements after the legacy conversion plus every new contribution, exact duplicates once) is serialized and the whole
// row (film_id, kind, value, final provenance) is checked against the provider row limit with a typed RangeError. Nothing is truncated and no other cap exists. An alias missing from
// `existing` is taken as new, so the caller must read the survivor's aliases under its own fence.
export function mergedNameStatements({from,to,at,originalTitle=null,displayTitle=null,ownerCandidates=[],existing=[]}){
 for(const [label,id] of [['from',from],['to',to]])if(typeof id!=='string'||!FILM_ID.test(id))throw new TypeError('film_search_index_merge_'+label);
 if(typeof at!=='string'||!at)throw new TypeError('film_search_index_merge_at');
 const facts=new Map();
 const add=(kind,name,value,sourceKey=null)=>{
  if(typeof value!=='string')return;
  const text=value.trim();
  if(!text)return;
  const key=kind+'\u0000'+text+'\u0000'+(sourceKey??'');
  const fact=facts.get(key)||{kind,text,sourceKey,names:[]};
  if(!fact.names.includes(name))fact.names.push(name);
  facts.set(key,fact);
 };
 add(MERGED_TITLE,'original_title',originalTitle);
 add(MERGED_TITLE,'display_title',displayTitle);
 for(const item of ownerCandidates){
  const value=typeof item==='string'?item:item?.value;
  add(MERGED_OWNER_CANDIDATE,'owner_candidate',value,item&&typeof item==='object'&&typeof item.sourceKey==='string'?item.sourceKey:null);
 }
 const aliases=new Map();
 for(const fact of facts.values()){
  const key=fact.kind+'\u0000'+fact.text;
  const group=aliases.get(key)||{kind:fact.kind,text:fact.text,contributions:[]};
  group.contributions.push({source:'merge',fromFilmId:from,at,names:fact.names,...(fact.sourceKey?{sourceKey:fact.sourceKey}:{})});
  aliases.set(key,group);
 }
 const stored=new Map(existing.map(item=>[item.kind+'\u0000'+item.value,item.provenanceJson??null]));
 return [...aliases.entries()].map(([key,group])=>{
  const statement=checked(MERGED_ALIAS_UPSERT,[to,group.kind,group.text,JSON.stringify(group.contributions)]);
  // The final provenance the upsert leaves: stored elements, then the new contributions not already present (exact duplicates collapse, so a replay adds nothing).
  const final=storedElements(stored.get(key)??null);
  const seen=new Set(final.map(item=>JSON.stringify(item)));
  for(const contribution of group.contributions)if(!seen.has(JSON.stringify(contribution))){seen.add(JSON.stringify(contribution));final.push(contribution);}
  const row=bytes(to)+bytes(group.kind)+bytes(group.text)+bytes(JSON.stringify(final));
  if(row>D1_MAX_ROW_BYTES)throw new RangeError('film_search_index_row_too_large');
  return statement;
 });
}

// The columns of one row of a statement, from its SQL: a term insert binds five columns per row, a sort insert three, an alias insert four; anything else is one row of all params.
const rowWidthOf=(sql,count)=>/^INSERT INTO film_search_term/.test(sql)?5:/^INSERT INTO film_search_sort/.test(sql)?3:/^INSERT[ ]INTO[ ]film_alias/.test(sql)?4:count||1;
const valueBytes=value=>typeof value==='string'?bytes(value):value==null?0:8;

// PURE. The ACTUAL encoded size of every row a statement writes (all of its bound columns, UTF-8), not the size of one string.
export function maxRowBytes(statement){
 const width=rowWidthOf(statement.sql,statement.params.length);
 let max=0;
 for(let start=0;start<statement.params.length;start+=width)max=Math.max(max,statement.params.slice(start,start+width).reduce((sum,value)=>sum+valueBytes(value),0));
 return max;
}

function checked(sql,params){
 if(params.length>D1_MAX_BOUND_PARAMETERS)throw new RangeError('film_search_index_too_many_parameters');
 if(bytes(sql)>D1_MAX_STATEMENT_BYTES)throw new RangeError('film_search_index_statement_too_large');
 for(const value of params)if(typeof value==='string'&&bytes(value)>D1_MAX_ROW_BYTES)throw new RangeError('film_search_index_row_too_large');
 if(maxRowBytes({sql,params})>D1_MAX_ROW_BYTES)throw new RangeError('film_search_index_row_too_large');
 return {sql,params};
}

// PURE. What a statement list costs against the provider limits: statement count, SQL text bytes (the 100 000 byte statement limit applies to this) and bound-value bytes
// (serialized request size) reported SEPARATELY, their sum, the largest single statement, the largest bound-parameter list, the largest single bound string and the largest
// encoded ROW (all columns of one row).
export function measureStatements(statements){
 let sqlBytes=0,boundBytes=0,maxStatement=0,maxParams=0,maxString=0,maxRow=0,maxSql=0;
 for(const statement of statements){
  const {sql,params}=statement;
  const sqlSize=bytes(sql);
  let bound=0;
  for(const value of params){
   bound+=bytes(value==null?'null':String(value))+2;
   if(typeof value==='string')maxString=Math.max(maxString,bytes(value));
  }
  sqlBytes+=sqlSize;
  boundBytes+=bound;
  maxSql=Math.max(maxSql,sqlSize);
  maxStatement=Math.max(maxStatement,sqlSize+bound);
  maxParams=Math.max(maxParams,params.length);
  maxRow=Math.max(maxRow,maxRowBytes(statement));
 }
 return {statements:statements.length,bytes:sqlBytes+boundBytes,sqlBytes,boundBytes,maxSqlBytes:maxSql,maxStatementBytes:maxStatement,maxParams,maxStringBytes:maxString,maxRowBytes:maxRow};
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
