// AIR-808 (ADR 0243 decision 3, slice S3, first inert slice): the ONE maintenance seam of the derived Film search index.
//
// Every writer of the inventory (tests/film-search-writer-inventory.mjs) calls it in its own fenced batch; with `film_search_term` absent a writer adds nothing (`filmSearchIndexPresent`).
// No reader, route or consumer uses the index yet (ADR 0243): the writers maintain it while the reader stays dark.
//
// It decides no title. The authoritative display title (the output of the canonical title resolution over owner evidence, the reviewed dictionary and the automatic sources,
// ADR 0243 decision 2) is an INPUT, resolved by the caller under its own fence; the index is never read back as an input. It imports no module that writes (no `fenced`, no
// localization source writer), so it can be scoped in front of the canonical writers in the Worker bundle without a circular import: the owner-evidence fence is built by the
// caller with its own `assertSql`, passed in.
//
// One title policy for read, write, receipt, reconcile and index: the active descriptor `ACTIVE_FILM_TITLE_POLICY` (`film_russian_first/v1`). Every receipt or readback of the
// index carries it, so a policy switch changes every consumer at once and is never a silent difference between the writer and the repair. The historical fixed-order
// descriptor `FILM_TITLE_POLICY` stays exported for receipts and digests that still name it.
//
// Provider limits (official D1 limits page, read 2026-12-05): 100 bound parameters per query, 100 000 bytes per SQL statement, 2 000 000 bytes per string, BLOB or row, a
// `db.batch()` counts as ONE query against the per-invocation query limit, and the whole batch is bound by the 30 s query duration plus the Worker CPU and memory limits. The
// project's statement caps (60 for a fenced canonical batch, 950 and 1 000 000 bytes for the owner whole-set replace) are PROJECT caps, not provider limits. This module takes no
// position on them: it plans and MEASURES the index statements only. Each wiring slice must justify the COMPLETE fenced transaction budget (writer statements plus index
// statements) from the real workload shape and the provider limits above, keep every supported edit, and write the index in the writer's own fenced batch, never separately.
import {many,one} from './film-person-authority.js';
import {notRemoved} from './film-removal-sql.js';
import {buildFilmSearchRows,filmSearchUnitExact,planFilmSearchKeepConditions,planFilmSearchReplace,planFilmSearchReplaceMany,D1_MAX_BOUND_PARAMETERS,D1_MAX_ROW_BYTES,D1_MAX_STATEMENT_BYTES} from './domain/film-search-index.js';
export {filmSearchUnitExact};
import {ACTIVE_FILM_TITLE_POLICY,FILM_TITLE_POLICY} from './film-title-policy.js';

// The title policy the index is derived under: the ONE shared descriptor (src/film-title-policy.js), the same object the projection receipts and the localization sources use.
export {ACTIVE_FILM_TITLE_POLICY,FILM_TITLE_POLICY};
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

function schemaStateFromColumns(term,sort){
 if(!term.length&&!sort.length)return 'absent';
 if(!term.length||!sort.length)return 'inconsistent';
 return sameColumns(term,TERM_COLUMNS)&&sameColumns(sort,SORT_COLUMNS)?'present':'inconsistent';
}
// The structural state of the derived tables: 'absent' (neither table: a genuine pre-0060 schema), 'present' (both, with their columns) or 'inconsistent' (one table, or a table
// with other columns: a partial or damaged schema). Read only.
// AIR-903. `pragma_table_info` of a missing table is empty, not an error, so these are bound column probes and never
// scan sqlite_master (~1000 rows_read per Film on the reconciler and the writers).
export async function filmSearchIndexSchemaState(db){
 const term=await many(db,"SELECT name FROM pragma_table_info('film_search_term')");
 const sort=await many(db,"SELECT name FROM pragma_table_info('film_search_sort')");
 return schemaStateFromColumns(term,sort);
}
// The same answer in ONE statement (AIR-877 S4, the reconciler's per-Film read). The two functions are pinned equal in every schema state by tests/film-search-parity-roundtrips.mjs.
export async function filmSearchIndexSchemaStateOnce(db){
 const rows=await many(db,"SELECT 'term' AS k,name FROM pragma_table_info('film_search_term') UNION ALL SELECT 'sort',name FROM pragma_table_info('film_search_sort')");
 const of=kind=>rows.filter(row=>row.k===kind);
 return schemaStateFromColumns(of('term'),of('sort'));
}

// AIR-877 stage 1 (ADR 0243): the AIR-808 static dark maintenance gate and its offline test slot are retired. Every inventory writer (tests/film-search-writer-inventory.mjs) now maintains the
// derived index inside its own fenced batch whenever the 0060 tables are present; a genuinely absent (pre-0060) schema keeps the exact legacy writer behavior, and a partial schema fails closed
// (`film_search_index_schema_inconsistent`). There is no flag, slot or override: the reader, route and consumers stay dark independently of the writers (ADR 0243).

// True when the index exists, false only for a genuinely absent (pre-0060) schema. A partial or inconsistent schema FAILS CLOSED: a writer must not update the authority silently
// without the index it believes it maintains.
export async function filmSearchIndexPresent(db){
 const state=await filmSearchIndexSchemaState(db);
 if(state==='inconsistent')throw new Error('film_search_index_schema_inconsistent');
 return state==='present';
}

// Read only. The stored name inputs of one Film: its original title (null when absent) and every alias value with its kind. `exists` is false for a missing Film. The authoritative
// display title is not here: it comes from the canonical title resolution.
export const FILM_ALIAS_SQL='SELECT kind,value FROM film_alias WHERE film_id=? ORDER BY kind,value';
// AIR-1195 / ADR 0311: `live` is 0 for a removed Film, whose unit is written empty.
export const FILM_ORIGINAL_TITLE_SQL='SELECT original_title,'+notRemoved('film.id')+' AS live FROM film WHERE id=?';
export async function readFilmNameInputs(db,filmId){
 const film=await one(db,FILM_ORIGINAL_TITLE_SQL,[filmId]);
 const aliases=await many(db,FILM_ALIAS_SQL,[filmId]);
 return {exists:!!film,originalTitle:film?.original_title??null,aliases:aliases.map(row=>({kind:row.kind,value:row.value})),...(Number(film?.live)===0?{removed:true}:{})};
}

// PURE. The name set after a write: `pending` is what the writer is about to change (originalTitle replaces the stored one only when it is a non-empty string, like the COALESCE of
// the Film upsert; aliases are added to the stored set, never removed by an upsert). The result feeds buildFilmSearchRows.
export function nameInputsAfter(stored,pending={}){
 // `ownerTitles` (the owner commit) REPLACES the owner's variants: a removed one leaves the index.
 if(pending.ownerTitles)stored={...stored,aliases:[...stored.aliases.filter(item=>item.kind!=='owner_title'),...pending.ownerTitles.map(value=>({kind:'owner_title',value}))]};
 const originalTitle=typeof pending.originalTitle==='string'&&pending.originalTitle!==''?pending.originalTitle:stored.originalTitle;
 const aliases=[...stored.aliases.map(item=>item.value),...(pending.aliases||[]).map(item=>typeof item==='string'?item:item?.value)].filter(value=>typeof value==='string');
 return {originalTitle,aliases};
}

// PURE. The replacement of one Film's index unit from its authoritative name inputs: {rows, statements}. `displayTitle` is the authoritative title or null (title missing, or an owner
// conflict: the conflicting owner values are never indexed as a title and no lower tier replaces them, so the owner-sourced name is absent while the other names stay).
// AIR-808 S3.6: the replacement of the units of SEVERAL Films packed into a few statements (the owner write path); `unitRows` are the `rows` of `planFilmIndexUnit`.
export function planFilmIndexUnitsPacked(unitRows){return planFilmSearchReplaceMany(unitRows);}
export function planFilmIndexUnit({filmId,displayTitle=null,originalTitle=null,aliases=[]}){
 const rows=buildFilmSearchRows({filmId,displayTitle,originalTitle,aliases});
 return {rows,statements:planFilmSearchReplace(rows)};
}

// Read only. The stored term rows and sort row of one Film, in the shape `filmSearchUnitExact` compares.
export async function readFilmSearchStoredUnit(db,filmId){
 const terms=await many(db,'SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id=? ORDER BY kind,term,name_id',[filmId]);
 const sort=await one(db,'SELECT sort_key,unnamed FROM film_search_sort WHERE film_id=?',[filmId]);
 return {terms:terms.map(row=>({kind:row.kind,term:row.term,nameId:Number(row.name_id),srcMask:Number(row.src_mask)})),sort:sort?{sortKey:sort.sort_key,unnamed:Number(sort.unnamed)}:null};
}

// PURE. The in-batch proof that the stored unit is still exactly `rows`. `assertSql` is the calling writer's fence builder.
export function planFilmIndexKeep(rows,assertSql){
 if(typeof assertSql!=='function')throw new TypeError('film_search_index_keep_assert_sql');
 return planFilmSearchKeepConditions(rows).map(item=>({sql:assertSql(item.sql),params:item.params}));
}

// Read only. The maintenance of one Film: keep the stored unit when it is already exact, otherwise replace it. A missing or stale unit is replaced.
// `planFilmIndexUnit` stays the always-replace planner used by restore, backfill and fixtures.
export async function planFilmIndexMaintained(db,{filmId,displayTitle=null,originalTitle=null,aliases=[]},assertSql,stored=null){
 const unit=planFilmIndexUnit({filmId,displayTitle,originalTitle,aliases});
 const image=stored??await readFilmSearchStoredUnit(db,filmId);
 if(filmSearchUnitExact(image,unit.rows))return {rows:unit.rows,statements:planFilmIndexKeep(unit.rows,assertSql),skipped:true};
 return {rows:unit.rows,statements:unit.statements,skipped:false};
}

// PURE. The index statements of a Film that no longer exists (the source of a merge). They run BEFORE the Film delete: the Film foreign key refuses the delete while either row remains.
export function planFilmIndexRemoval(filmId){
 if(typeof filmId!=='string'||!FILM_ID.test(filmId))throw new TypeError('film_search_index_film_id');
 return [
  checked('DELETE FROM film_search_term WHERE film_id = ?',[filmId]),
  checked('DELETE FROM film_search_sort WHERE film_id = ?',[filmId]),
 ];
}

// The merged alias upsert. ONE contribution per statement, appended to the stored provenance TEXTUALLY: the stored text is never parsed and re-serialized, so legacy escapes, numbers
// and booleans survive byte for byte. NULL starts the array; a valid array gets the contribution after its last element; any other valid JSON (object, scalar) becomes the first
// element verbatim; a text that is not JSON becomes {"legacy_text": json_quote(text)}. A contribution that is already a TOP-LEVEL element of a valid stored array (or is the stored legacy object itself) is not appended again (replay is idempotent): membership is tested with json_each on a valid array only, never as a substring, and the stored payload is not reserialized.
const WS=" '||char(9)||char(10)||char(13)||'";
const OLD='film_alias.provenance_json';
const NEW='excluded.provenance_json';
const MERGED_ALIAS_UPSERT="INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(film_id,kind,value) DO UPDATE SET provenance_json=CASE"
 +" WHEN "+OLD+" IS NULL THEN "+NEW
 +" WHEN CASE WHEN json_valid("+OLD+") AND json_type("+OLD+")='array' THEN EXISTS (SELECT 1 FROM json_each("+OLD+") WHERE type='object' AND value=json(?)) ELSE 0 END THEN "+OLD
 +" WHEN CASE WHEN json_valid("+OLD+") AND json_type("+OLD+")='object' THEN json("+OLD+")=json(?) ELSE 0 END THEN "+OLD
 +" WHEN json_valid("+OLD+") AND json_type("+OLD+")='array' THEN CASE WHEN json_array_length("+OLD+")=0 THEN "+NEW
 +" ELSE substr(rtrim("+OLD+",'"+WS+"'),1,length(rtrim("+OLD+",'"+WS+"'))-1)||','||substr("+NEW+",2) END"
 +" WHEN json_valid("+OLD+") THEN '['||trim("+OLD+",'"+WS+"')||','||substr("+NEW+",2)"
 +" ELSE '['||json_object('legacy_text',"+OLD+")||','||substr("+NEW+",2) END";

// PURE. The in-transaction guard of the merged alias rows: after the upserts, in the SAME fenced batch, each touched alias row is measured as the database actually composed it
// (film_id, kind, value and the stored provenance, in UTF-8 bytes) and the batch is refused when one exceeds the provider row limit, so no authority change survives. `assertSql` is the
// fence builder of the calling writer (fenced.assertSql); the seam imports no writer. No JS model of the serialization is involved. A caller maps the refused batch to its typed
// refusal (`film_search_index_row_too_large`).
export function mergedAliasRowGuard(assertSql,{to,aliases}){
 if(typeof assertSql!=='function')throw new TypeError('film_search_index_merge_assert_sql');
 // The failing statement is `abs(-9223372036854775808)`, the one SQLite error ("integer overflow") no fence, revision or owner proof can raise: a rolled-back batch whose cause is
 // this overflow is a row-size refusal and nothing else, while a lost fence, revision or owner race keeps its own refusal. The size is measured by the database on the composed row.
 return aliases.map(({kind,value})=>({sql:'SELECT abs(CASE WHEN EXISTS (SELECT 1 FROM film_alias WHERE film_id=? AND kind=? AND value=? AND LENGTH(CAST(film_id AS BLOB))+LENGTH(CAST(kind AS BLOB))+LENGTH(CAST(value AS BLOB))+LENGTH(CAST(COALESCE(provenance_json,\'\') AS BLOB))>?) THEN -9223372036854775808 ELSE 0 END)',params:[to,kind,value,D1_MAX_ROW_BYTES]}));
}

// True when a failed batch was rolled back by the merged-alias row guard (see above): the error itself or its cause carries the SQLite overflow of the guard statement.
export function isMergedRowOverflow(error){
 return [error,error?.cause].some(item=>/integer overflow/i.test(String(item?.message??'')));
}
export const MERGED_ALIAS_KINDS=Object.freeze([MERGED_TITLE,MERGED_OWNER_CANDIDATE]);

// PURE. The alias facts a merge preserves on the survivor before the source rows are deleted (ADR 0243 decision 3, both merge writers). Inputs are the source's authoritative names:
// `originalTitle` (film.original_title), `displayTitle` (the authoritative display title resolved at merge time, never the possibly stale projection row) and `ownerCandidates`
// (the conflicting owner values of an unresolved owner conflict, kept without electing a winner). The alias VALUE is one searchable name; its provenance is a list of CONTRIBUTIONS
// {source,fromFilmId,at,names,sourceKey?}: the same text in two roles of one source Film is one contribution with both names, and the same text from another source Film or another
// owner source key is ANOTHER contribution (its own statement) on the same alias, never discarded. Returns `{statements, aliases}`: the upserts followed by the whole-row guard of
// every touched alias (`assertSql` is required, so a writer cannot forget it). The final row size is measured by the database inside the transaction, not modelled here.
export function mergedNameStatements({from,to,at,originalTitle=null,displayTitle=null,ownerCandidates=[],copiedAliases=[],assertSql}){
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
 const statements=[];
 for(const fact of facts.values()){
  const contribution=JSON.stringify({source:'merge',fromFilmId:from,at,names:fact.names,...(fact.sourceKey?{sourceKey:fact.sourceKey}:{})});
  statements.push(checked(MERGED_ALIAS_UPSERT,[to,fact.kind,fact.text,'['+contribution+']',contribution,contribution]));
  aliases.set(fact.kind+'\u0000'+fact.text,{kind:fact.kind,value:fact.text});
 }
 // The generated alias rows the merge copies from the retired Film (their provenance is appended on a collision, never dropped) are guarded too: the row is measured as composed.
 for(const item of copiedAliases)if(MERGED_ALIAS_KINDS.includes(item.kind)&&typeof item.value==='string')aliases.set(item.kind+'\u0000'+item.value,{kind:item.kind,value:item.value});
 const touched=[...aliases.values()];
 return {statements:[...statements,...mergedAliasRowGuard(assertSql,{to,aliases:touched})],aliases:touched};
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
// 'exact' is the only proof; 'missing' (no stored term row and no sort row) and 'stale' (any difference) are never a proof. Carries ACTIVE_FILM_TITLE_POLICY so a receipt binds the title policy it was derived under.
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
 return {state,filmId:expected.filmId,terms:have.length,policy:input?.policy??ACTIVE_FILM_TITLE_POLICY};
}
