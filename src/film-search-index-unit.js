// AIR-808 S3.2b (ADR 0243 decision 3): the fenced index unit of ONE canonical Film write, planned for the writer that is about to commit.
//
// WRITER-FREE and INERT while the index tables are absent: the caller passes its own fence builder (`assertSql`, canonical-mutations' `fenced.assertSql`), so this module imports no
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
import {filmSearchIndexMaintenanceActive,filmSearchIndexSchemaState,nameInputsAfter,planFilmIndexUnit,readFilmNameInputs} from './film-search-index-writer.js';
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
 const after=nameInputsAfter(names,pending);
 // `film.original_title=COALESCE(excluded,stored)` replaces the stored title by ANY non-null incoming value, an empty string included (nameInputsAfter keeps only non-empty ones).
 if(pending.originalTitle==='')after.originalTitle='';
 const {title,tier}=displayTitleOf(id,rowsAfter(id,{dimensions,sources},localization),token);
 let unit;
 try{unit=planFilmIndexUnit({filmId:id,displayTitle:title,originalTitle:after.originalTitle,aliases:after.aliases});}
 catch(error){throw failed('film_search_index_unplannable',error);}
 return {statements:[...(proven?[]:ownerEvidenceStatements(token,assertSql)),...unit.statements.map(item=>[item.sql,item.params])],rows:unit.rows,tier,token};
}
