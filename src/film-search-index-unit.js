// AIR-808 S3.2b (ADR 0243 decision 3): the fenced index unit of ONE canonical Film write, planned for the writer that is about to commit.
//
// WRITER-FREE and INERT while the maintenance gate is closed or the index tables are absent: the caller passes its own fence builder (`assertSql`, canonical-mutations' `fenced.assertSql`), so this module imports no
// writer and can be scoped in front of the canonical writers in the Worker bundle. It composes only existing pieces: the schema state and the unit planner of the seam
// (src/film-search-index-writer.js), the owner-review evidence read and its batch predicates (src/film-owner-evidence.js, the one implementation the projection also uses) and the
// existing canonical title resolution (src/localization-resolution.js, policy `fixed_order/v1`).
//
// Contract (Coordinator decisions of the AIR-808 S3.2a review):
//  - both index tables ABSENT (a genuine pre-0060 schema): nothing is read and nothing is added, the writer path is byte for byte the old one (`null`);
//  - tables PRESENT: the owner domain must be provably D1-authoritative (`readOwnerReviewToken` fails closed with the typed `localization_owner_unavailable`); the evidence is read WITHOUT the projection-only bounds (any number of retired ids and owner rows, chunked and paged) and proved in the batch by `ownerEvidenceStatements`; the unit is replaced
//    in the writer's OWN fenced batch together with the owner-review predicates (marker generation, consumed owner rows, redirect closure), so an owner commit, a re-link or a merge
//    between plan and commit refuses the whole batch. A lower tier is NEVER indexed on missing proof and freshness is not deferred to a reconciler;
//  - a PARTIAL or damaged schema FAILS CLOSED (`film_search_index_schema_inconsistent`): a writer must not change the authority silently without the index it believes it maintains.
// The Film's own name inputs (original title, aliases) and the localization rows are covered by the Film revision CAS of the same batch: every Film writer bumps `canonical_revision`.
//
// Resolution: the owner decision is the verified `owner_review_entry` evidence of the Film and its redirect ancestors (more than one distinct value is an OWNER CONFLICT: the
// display title is absent, the conflicting values are indexed nowhere as a title and no lower tier replaces them); otherwise the stored reviewed/automatic inputs of the Film plus the
// rows THIS write adds (`localization`: the written automatic sources and the written dimension row) go through the same `resolveLocalization` the projection and the writers use.
import {database,failed,many} from './film-person-authority.js';
import {filmSearchIndexMaintenanceActive,filmSearchIndexSchemaState,isMergedRowOverflow,mergedNameStatements,nameInputsAfter,planFilmIndexRemoval,planFilmIndexUnit,readFilmNameInputs} from './film-search-index-writer.js';
import {localizationInputsFromRows,resolveLocalization} from './localization-resolution.js';
import {ownerEvidenceStatements,readOwnerReviewToken} from './film-owner-evidence.js';

const DIMENSION_SQL="SELECT film_id AS id,status,source,source_version,provenance_json,value,authority,updated_at FROM film_dimension WHERE dimension='localization' AND film_id=?";
const SOURCE_SQL='SELECT film_id AS id,source,value,source_version,provenance_json,observed_at FROM film_localization_source WHERE film_id=?';

// The localization rows after this write: the stored dimension row (or the one this write replaces it with) and the stored source rows overlaid by the sources this write writes.
function rowsAfter(id,stored,localization){
 let dimensions=stored.dimensions,sources=stored.sources;
 if(localization?.dimension){
  const row=localization.dimension;
  dimensions=[{id,status:row.status,source:row.source??null,source_version:row.sourceVersion??null,provenance_json:row.provenanceJson??null,value:row.value??null,authority:row.authority??null,updated_at:row.updatedAt}];
 }
 if(localization?.sources?.length){
  const written=new Map(localization.sources.map(item=>[item.source,{id,source:item.source,value:item.value,source_version:item.sourceVersion,provenance_json:item.provenanceJson!==undefined?item.provenanceJson:JSON.stringify(item.provenance??null),observed_at:item.observedAt}]));
  sources=[...sources.filter(row=>!written.has(row.source)),...written.values()];
 }
 return {dimensions,sources};
}

// PURE. The authoritative display title from the rows and the owner evidence, or null (no title, or an owner conflict).
export function displayTitleOf(id,rows,token){
 const owners=[...new Set(token.values.map(item=>item.value))];
 if(owners.length>1)return {title:null,tier:'owner_conflict'};
 const ownerValues=owners.length?{[id]:{value:owners[0],at:token.values.map(item=>item.at).filter(Boolean).sort().at(-1)??null}}:null;
 const input=localizationInputsFromRows([id],rows.dimensions,rows.sources,{ownerValues,ownerRead:true}).get(id);
 const resolved=resolveLocalization(input);
 return {title:typeof resolved.value==='string'&&resolved.value.trim()?resolved.value:null,tier:resolved.tier};
}

// input: {id, assertSql, pending?:{originalTitle?, aliases?}, localization?:{sources?:[{source,value,sourceVersion,provenance|provenanceJson,observedAt}], dimension?:{status,source,sourceVersion,provenanceJson,value,authority,updatedAt}}, token?}
// `provenanceJson` is the text a writer binds as it is (recordLocalizationSources binds the canonical text); `provenance` is an object stringified like writeFilmFacts does.
// `token` (the projection write): the owner-review token the CALLER already read and already proves in its own batch (src/film-localization-projection.js binds it with its
// bounded predicates). It is used as is, nothing is read again and no second proof is added; the unit statements follow.
// Returns null when the index is absent, else {statements, rows, tier, token}: `statements` are the owner-review predicates followed by the unit replacement, to be appended to the
// writer's fenced batch. Read only. Throws typed `failed` codes: `film_search_index_schema_inconsistent`, `localization_owner_unavailable`, `film_person_bounded` (only a redirect CYCLE in the
// evidence read: the evidence itself is unbounded), `film_search_index_unplannable` (a unit the seam cannot plan within the provider limits).
export async function planFilmSearchIndexUnit(env,{id,assertSql,pending={},localization=null,token:proven=null}){
 if(typeof assertSql!=='function')throw new TypeError('film_search_index_unit_assert_sql');
 // The dark compatibility gate (film-search-index-writer.js): closed means the exact legacy writer path, whatever the schema state, before anything is read.
 if(!filmSearchIndexMaintenanceActive())return null;
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let state;
 try{state=await filmSearchIndexSchemaState(db);}catch(error){throw failed('film_person_unavailable',error);}
 if(state==='absent')return null;
 if(state!=='present')throw failed('film_search_index_schema_inconsistent');
 // UNBOUNDED evidence: the projection-only fan-in, entry and depth bounds are not Film invariants, so a general writer never refuses an unrelated edit because of them.
 const token=proven||await readOwnerReviewToken(env,id,{bounded:false});
 let names,dimensions,sources;
 try{
  [names,dimensions,sources]=await Promise.all([readFilmNameInputs(db,id),many(db,DIMENSION_SQL,[id]),many(db,SOURCE_SQL,[id])]);
 }catch(error){throw failed('film_person_unavailable',error);}
 // `pending.keepOriginalTitle` (AIR-808 S3.5, the admission writers): `original_title=COALESCE(film.original_title,excluded.original_title)` keeps ANY stored non-null title, an exact empty string
 // included, and only fills a missing one; the other writers replace the stored title (`COALESCE(excluded,stored)`).
 const after=pending.keepOriginalTitle===true?{...nameInputsAfter(names,{aliases:pending.aliases}),originalTitle:names.originalTitle??(typeof pending.originalTitle==='string'?pending.originalTitle:null)}:nameInputsAfter(names,pending);
 // `film.original_title=COALESCE(excluded,stored)` replaces the stored title by ANY non-null incoming value, an empty string included (nameInputsAfter keeps only non-empty ones).
 if(pending.keepOriginalTitle!==true&&pending.originalTitle==='')after.originalTitle='';
 const {title,tier}=displayTitleOf(id,rowsAfter(id,{dimensions,sources},localization),token);
 let unit;
 try{unit=planFilmIndexUnit({filmId:id,displayTitle:title,originalTitle:after.originalTitle,aliases:after.aliases});}
 catch(error){throw failed('film_search_index_unplannable',error);}
 return {statements:[...(proven?[]:ownerEvidenceStatements(token,assertSql)),...unit.statements.map(item=>[item.sql,item.params])],rows:unit.rows,tier,token};
}


// ---- AIR-808 S3.3: the merge (src/canonical-mutations.js mergeFilms) ------------------------------------------------------------------------------------------------------------------------------
const encoder=new TextEncoder();
// SQLite compares TEXT bytewise (BINARY collation): the survivor keeps its source row unless the retired Film observed that source STRICTLY later.
const bytewiseGreater=(left,right)=>{
 if(typeof left!=='string'||typeof right!=='string')return false;
 const a=encoder.encode(left),b=encoder.encode(right);
 for(let i=0;i<Math.min(a.length,b.length);i++)if(a[i]!==b[i])return a[i]>b[i];
 return a.length>b.length;
};

// PURE. The automatic source rows of the survivor AFTER the merge: exactly the upsert of the merge (`ON CONFLICT(film_id,source) DO UPDATE ... WHERE excluded.observed_at>stored.observed_at`).
export function mergedSourceRows(to,fromSources,toSources){
 const rows=new Map(toSources.map(row=>[row.source,row]));
 for(const row of fromSources){
  const held=rows.get(row.source);
  if(!held||bytewiseGreater(row.observed_at,held.observed_at))rows.set(row.source,{...row,id:to});
 }
 return [...rows.values()];
}

// The merge unit of ONE merge of `from` into `to`, planned for mergeFilms before it commits. Returns null while the maintenance gate is closed or the index tables are absent (the batch is then exactly the old one); a partial schema
// fails closed (`film_search_index_schema_inconsistent`); the owner domain must be provably D1-authoritative (`localization_owner_unavailable`).
//   proof     owner evidence of BOTH Films (the survivor's closure and the source's closure, each unbounded and proved set-wise) plus the marker generation: placed BEFORE the first mutation, so a closure that
//             moved, a re-linked owner row or an owner commit between plan and commit refuses the whole batch before anything is written;
//   names     the source's authoritative names preserved as alias FACTS of the survivor (mergedNameStatements: original title, the authoritative display title RESOLVED from the source's own rows and owner
//             evidence, never its possibly stale projection row, and, for an owner conflict of the source, every candidate separately, no winner) and the whole-row size guard of each touched alias;
//   removal   the source's index rows, BEFORE the Film delete (the foreign key refuses the delete while a row remains);
//   unit      the survivor's replacement, built from the actual post-merge inputs: its own original title, ALL aliases (its own, the source's copied ones and the preserved names), the merged localization
//             sources and the localization dimension row the merge leaves, and the owner evidence over the UNION of both closures. An owner conflict (more than one distinct value) indexes no title.
// `localizationRow` is the raw film_dimension row of the source that the merge moves to the survivor (or null when the survivor keeps its own): the caller's reconcile decision, not re-derived here.
export async function planFilmSearchMergeUnit(env,{from,to,at,assertSql,localizationRow=null}){
 if(typeof assertSql!=='function')throw new TypeError('film_search_index_unit_assert_sql');
 // AIR-808 dark gate (ADR 0243): closed means the exact legacy merge, whatever the schema state: no schema probe, no owner read, no merged-name statement.
 if(!filmSearchIndexMaintenanceActive())return null;
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let state;
 try{state=await filmSearchIndexSchemaState(db);}catch(error){throw failed('film_person_unavailable',error);}
 if(state==='absent')return null;
 if(state!=='present')throw failed('film_search_index_schema_inconsistent');
 const [tokenFrom,tokenTo]=await Promise.all([readOwnerReviewToken(env,from,{bounded:false}),readOwnerReviewToken(env,to,{bounded:false})]);
 let namesFrom,namesTo,dimensionsFrom,dimensionsTo,sourcesFrom,sourcesTo;
 try{
  [namesFrom,namesTo,dimensionsFrom,dimensionsTo,sourcesFrom,sourcesTo]=await Promise.all([readFilmNameInputs(db,from),readFilmNameInputs(db,to),many(db,DIMENSION_SQL,[from]),many(db,DIMENSION_SQL,[to]),many(db,SOURCE_SQL,[from]),many(db,SOURCE_SQL,[to])]);
 }catch(error){throw failed('film_person_unavailable',error);}
 const source=displayTitleOf(from,{dimensions:dimensionsFrom,sources:sourcesFrom},tokenFrom);
 const preserved=mergedNameStatements({from,to,at,originalTitle:namesFrom.originalTitle,displayTitle:source.title,ownerCandidates:source.tier==='owner_conflict'?tokenFrom.values:[],copiedAliases:namesFrom.aliases,assertSql});
 const dimensions=localizationRow?[{id:to,status:localizationRow.status,source:localizationRow.source??null,source_version:localizationRow.source_version??null,provenance_json:localizationRow.provenance_json??null,value:localizationRow.value??null,authority:localizationRow.authority??null,updated_at:localizationRow.updated_at}]:dimensionsTo;
 const union={...tokenTo,values:[...tokenTo.values,...tokenFrom.values]};
 const {title,tier}=displayTitleOf(to,{dimensions,sources:mergedSourceRows(to,sourcesFrom,sourcesTo)},union);
 const aliases=[...namesTo.aliases,...namesFrom.aliases].map(item=>item.value).concat(preserved.aliases.map(item=>item.value));
 let unit;
 try{unit=planFilmIndexUnit({filmId:to,displayTitle:title,originalTitle:namesTo.originalTitle,aliases});}
 catch(error){throw failed('film_search_index_unplannable',error);}
 const pair=item=>[item.sql,item.params];
 return {
  proof:[...ownerEvidenceStatements(tokenFrom,assertSql),...ownerEvidenceStatements(tokenTo,assertSql)],
  names:preserved.statements.map(pair),
  touched:preserved.aliases,
  removal:planFilmIndexRemoval(from).map(pair),
  unit:unit.statements.map(pair),
  rows:unit.rows,tier,tokens:{from:tokenFrom,to:tokenTo},
 };
}

// The typed refusal of a merge batch the database rolled back. The whole-row guard of the merged alias rows (src/film-search-index-writer.js) measures the composed row inside the
// transaction and fails with the SQLite overflow of its own statement; only that rollback is `film_search_index_row_too_large`. A lost fence, revision or owner proof keeps its own
// refusal. Nothing here models the row in JS.
export async function mergeIndexRefusal(error,index){
 // Only the guard's own rollback is a row-size refusal; a lost fence, revision or owner proof keeps its real refusal (the database measured the composed row in the transaction).
 return index&&isMergedRowOverflow(error)?failed('film_search_index_row_too_large',error):error;
}
