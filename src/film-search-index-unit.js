// AIR-808 S3.2b (ADR 0243 decision 3): the fenced index unit of ONE canonical Film write, planned for the writer that is about to commit.
//
// WRITER-FREE and INERT while the index tables are absent: the caller passes its own fence builder (`assertSql`, canonical-mutations' `fenced.assertSql`), so this module imports no
// writer and can be scoped in front of the canonical writers in the Worker bundle. It composes only existing pieces: the schema state and the unit planner of the seam
// (src/film-search-index-writer.js), the owner-review evidence read and its batch predicates (src/film-owner-evidence.js, the one implementation the projection also uses) and the
// existing canonical title resolution (src/localization-resolution.js, active policy `film_russian_first/v1`).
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
import {database,failed,many,readAuthority} from './film-person-authority.js';
import {filmSearchIndexSchemaState,isMergedRowOverflow,mergedNameStatements,nameInputsAfter,planFilmIndexMaintained,planFilmIndexRemoval,planFilmIndexUnitsPacked,readFilmNameInputs,readFilmSearchStoredUnit} from './film-search-index-writer.js';
import {localizationInputsFromRows,ownerCandidatesFromEntries,resolveFilmTitle} from './localization-resolution.js';
import {EVIDENCE_PROOF_EDGES,EVIDENCE_PROOF_LINKS,EVIDENCE_READ_IDS,EVIDENCE_READ_PAGE,ownerEvidenceStatements,readOwnerReviewToken} from './film-owner-evidence.js';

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
export function displayTitleOf(id,rows,token,policy){
 const owners=[...new Set(token.values.map(item=>item.value))];
 if(owners.length>1)return {title:null,tier:'owner_conflict'};
 const ownerValues=owners.length?{[id]:{value:owners[0],at:token.values.map(item=>item.at).filter(Boolean).sort().at(-1)??null}}:null;
 const input=localizationInputsFromRows([id],rows.dimensions,rows.sources,{ownerValues,ownerRead:true}).get(id);
 const resolved=resolveFilmTitle(input,policy);
 return {title:typeof resolved.value==='string'&&resolved.value.trim()?resolved.value:null,tier:resolved.tier};
}

// input: {id, assertSql, pending?:{originalTitle?, aliases?}, localization?:{sources?:[{source,value,sourceVersion,provenance|provenanceJson,observedAt}], dimension?:{status,source,sourceVersion,provenanceJson,value,authority,updatedAt}}, token?}
// `provenanceJson` is the text a writer binds as it is (recordLocalizationSources binds the canonical text); `provenance` is an object stringified like writeFilmFacts does.
// `token` (the projection write): the owner-review token the CALLER already read and already proves in its own batch (src/film-localization-projection.js binds it with its
// bounded predicates). It is used as is, nothing is read again and no second proof is added; the unit statements follow.
// Returns null when the index is absent, else {statements, rows, tier, token}: `statements` are the owner-review predicates followed by the unit replacement, to be appended to the
// writer's fenced batch. Read only. Throws typed `failed` codes: `film_search_index_schema_inconsistent`, `localization_owner_unavailable`, `film_person_bounded` (only a redirect CYCLE in the
// evidence read: the evidence itself is unbounded), `film_search_index_unplannable` (a unit the seam cannot plan within the provider limits).
export async function planFilmSearchIndexUnit(env,{id,assertSql,pending={},localization=null,token:proven=null,facts=null,schemaState=null,policy,removed=null}){
 if(typeof assertSql!=='function')throw new TypeError('film_search_index_unit_assert_sql');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let state=schemaState;
 if(state===null){try{state=await filmSearchIndexSchemaState(db);}catch(error){throw failed('film_person_unavailable',error);}}
 if(state==='absent')return null;
 if(state!=='present')throw failed('film_search_index_schema_inconsistent');
 // UNBOUNDED evidence: the projection-only fan-in, entry and depth bounds are not Film invariants, so a general writer never refuses an unrelated edit because of them.
 const token=proven||await readOwnerReviewToken(env,id,{bounded:false});
 let names,dimensions,sources,stored=null;
 try{
  // `facts` (AIR-877 S4, the reconciler's read-only classification and apply planning): the stored original title, aliases, localization dimension row and source rows of THIS Film the
  // CALLER already read in the same unit (one batch next to the stored index image), so they are not read a second time. The caller owns their freshness exactly as it owns `token`:
  // the apply batch re-asserts the pre-image and the revision, and nothing is carried between units. Rows keep the DIMENSION_SQL / SOURCE_SQL shape (an `id` column).
  // `facts.storedUnit` (AIR-966): the stored term rows and sort row the caller already read, so the skip decision does not read them again.
  if(facts){
   names={exists:true,removed:facts.removed===true,originalTitle:facts.originalTitle??null,aliases:facts.aliases.map(row=>({kind:row.kind,value:row.value}))};dimensions=facts.dimensions;sources=facts.sources;
   stored=facts.storedUnit??await readFilmSearchStoredUnit(db,id);
  }else [names,dimensions,sources,stored]=await Promise.all([readFilmNameInputs(db,id),many(db,DIMENSION_SQL,[id]),many(db,SOURCE_SQL,[id]),readFilmSearchStoredUnit(db,id)]);
 }catch(error){throw failed('film_person_unavailable',error);}
 // `pending.keepOriginalTitle` (AIR-808 S3.5, the admission writers): `original_title=COALESCE(film.original_title,excluded.original_title)` keeps ANY stored non-null title, an exact empty string
 // included, and only fills a missing one; the other writers replace the stored title (`COALESCE(excluded,stored)`).
 const after=pending.keepOriginalTitle===true?{...nameInputsAfter(names,{aliases:pending.aliases}),originalTitle:names.originalTitle??(typeof pending.originalTitle==='string'?pending.originalTitle:null)}:nameInputsAfter(names,pending);
 // `film.original_title=COALESCE(excluded,stored)` replaces the stored title by ANY non-null incoming value, an empty string included (nameInputsAfter keeps only non-empty ones).
 if(pending.keepOriginalTitle!==true&&pending.originalTitle==='')after.originalTitle='';
 const {title,tier}=displayTitleOf(id,rowsAfter(id,{dimensions,sources},localization),token,policy);
 // AIR-1195 / ADR 0311: a removed Film has an empty unit, whatever is being written. `removed` is the state the caller's own batch is about to record.
 const named=(removed??names.removed)?{filmId:id}:{filmId:id,displayTitle:title,originalTitle:after.originalTitle,aliases:after.aliases};
 let unit;
 try{unit=await planFilmIndexMaintained(db,named,assertSql,stored);}
 catch(error){throw failed(error instanceof TypeError||error instanceof RangeError?'film_search_index_unplannable':'film_person_unavailable',error);}
 return {statements:[...(proven?[]:ownerEvidenceStatements(token,assertSql)),...unit.statements.map(item=>[item.sql,item.params])],rows:unit.rows,tier,token,skipped:unit.skipped};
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

// The merge unit of ONE merge of `from` into `to`, planned for mergeFilms before it commits. Returns null while the index tables are absent (the batch is then exactly the old one); a partial schema
// fails closed (`film_search_index_schema_inconsistent`); the owner domain must be provably D1-authoritative (`localization_owner_unavailable`).
//   proof     owner evidence of BOTH Films (the survivor's closure and the source's closure, each unbounded and proved set-wise) plus the marker generation: placed BEFORE the first mutation, so a closure that
//             moved, a re-linked owner row or an owner commit between plan and commit refuses the whole batch before anything is written;
//   names     the source's authoritative names preserved as alias FACTS of the survivor (mergedNameStatements: original title, the authoritative display title RESOLVED from the source's own rows and owner
//             evidence, never its possibly stale projection row, and, for an owner conflict of the source, every candidate separately, no winner) and the whole-row size guard of each touched alias;
//   removal   the source's index rows, BEFORE the Film delete (the foreign key refuses the delete while a row remains);
//   unit      the survivor's replacement, built from the actual post-merge inputs: its own original title, ALL aliases (its own, the source's copied ones and the preserved names), the merged localization
//             sources and the localization dimension row the merge leaves, and the owner evidence over the UNION of both closures. An owner conflict (more than one distinct value) indexes no title.
// `localizationRow` is the raw film_dimension row of the source that the merge moves to the survivor (or null when the survivor keeps its own): the caller's reconcile decision, not re-derived here.
export async function planFilmSearchMergeUnit(env,{from,to,at,assertSql,localizationRow=null,policy}){
 if(typeof assertSql!=='function')throw new TypeError('film_search_index_unit_assert_sql');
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
 const source=displayTitleOf(from,{dimensions:dimensionsFrom,sources:sourcesFrom},tokenFrom,policy);
 const preserved=mergedNameStatements({from,to,at,originalTitle:namesFrom.originalTitle,displayTitle:source.title,ownerCandidates:source.tier==='owner_conflict'?tokenFrom.values:[],copiedAliases:namesFrom.aliases,assertSql});
 const dimensions=localizationRow?[{id:to,status:localizationRow.status,source:localizationRow.source??null,source_version:localizationRow.source_version??null,provenance_json:localizationRow.provenance_json??null,value:localizationRow.value??null,authority:localizationRow.authority??null,updated_at:localizationRow.updated_at}]:dimensionsTo;
 const union={...tokenTo,values:[...tokenTo.values,...tokenFrom.values]};
 const {title,tier}=displayTitleOf(to,{dimensions,sources:mergedSourceRows(to,sourcesFrom,sourcesTo)},union,policy);
 const aliases=[...namesTo.aliases,...namesFrom.aliases].map(item=>item.value).concat(preserved.aliases.map(item=>item.value));
 let unit;
 try{unit=await planFilmIndexMaintained(db,{filmId:to,displayTitle:title,originalTitle:namesTo.originalTitle,aliases},assertSql);}
 catch(error){throw failed(error instanceof TypeError||error instanceof RangeError?'film_search_index_unplannable':'film_person_unavailable',error);}
 const pair=item=>[item.sql,item.params];
 return {
  proof:[...ownerEvidenceStatements(tokenFrom,assertSql),...ownerEvidenceStatements(tokenTo,assertSql)],
  names:preserved.statements.map(pair),
  touched:preserved.aliases,
  removal:planFilmIndexRemoval(from).map(pair),
  unit:unit.statements.map(pair),
  rows:unit.rows,tier,tokens:{from:tokenFrom,to:tokenTo},skipped:unit.skipped,
 };
}

// The typed refusal of a merge batch the database rolled back. The whole-row guard of the merged alias rows (src/film-search-index-writer.js) measures the composed row inside the
// transaction and fails with the SQLite overflow of its own statement; only that rollback is `film_search_index_row_too_large`. A lost fence, revision or owner proof keeps its own
// refusal. Nothing here models the row in JS.
export async function mergeIndexRefusal(error,index){
 // Only the guard's own rollback is a row-size refusal; a lost fence, revision or owner proof keeps its real refusal (the database measured the composed row in the transaction).
 return index&&isMergedRowOverflow(error)?failed('film_search_index_row_too_large',error):error;
}


// ---- AIR-808 S3.6 (ADR 0243 decision 3): the owner apply, revoke and conflict path (src/owner-review-d1.js commit) -----------------------------------------------------------------------------
// The owner write replaces the whole owner set in ONE batch. The index units of the Films whose OWNER EVIDENCE actually changes are planned here, from the rows the batch is about to write (never the
// stale projection, never a chosen winner of an owner conflict: `displayTitleOf` is the one resolver) and ride in that same batch, so an owner edit is searchable when it commits. Read only.
//  - affected Films: the verified Film owner rows before and after are compared per LINK (a row is its source key and exact payload); every link whose set differs is resolved through the redirect chain
//    to its canonical Film. Removed, re-linked and redirected links, a held to verified move and its reverse are all just a differing set; Person rows and unchanged Film rows are never looked at again;
//  - proofs, placed BEFORE the first mutation by the caller: the Film authority marker, per affected Film the Film row and its revision (the name inputs and localization rows are covered by the Film
//    revision CAS of every Film writer) and the redirect closure of every consumed link (counts into the links and the edges themselves, in provider-safe chunks). The owner marker generation CAS of the
//    commit proves that the owner rows read here are the ones replaced; a concurrent owner, Film or merge write moves one of these facts and the whole batch is refused.
// Input: {assertSql, rows: the post-write owner rows [{kind, sourceKey, payload, link, state}], generation: the NEW marker generation}.
// Returns null while the index tables are absent; else {proofs, units, films}. Throws typed `failed` codes of the planner.
const ownerChunks=(list,size)=>{const out=[];for(let at=0;at<list.length;at+=size)out.push(list.slice(at,at+size));return out;};
const ownerMarks=list=>list.map(()=>'?').join(',');
const OWNER_FILM_ROWS_SQL="SELECT source_key,identity_link,payload_json FROM owner_review_entry WHERE kind='film' AND identity_state='verified' AND source_key>? ORDER BY source_key LIMIT "+EVIDENCE_READ_PAGE;
const FILM_AUTHORITY_CONDITION="EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)";
const PROOF_FILMS=40;

async function storedOwnerRows(db){
 const out=[];
 let after='';
 for(;;){
  const page=await many(db,OWNER_FILM_ROWS_SQL,[after]);
  out.push(...page);
  if(page.length<EVIDENCE_READ_PAGE)return out;
  after=page[page.length-1].source_key;
 }
}
// The links whose verified row set differs. A row is identified by its source key and its exact payload text (the evidence the resolver reads).
function changedLinks(before,after){
 const sets=rows=>{const out=new Map();for(const row of rows){if(!out.has(row.identity_link))out.set(row.identity_link,new Set());out.get(row.identity_link).add(row.source_key+'\u0000'+row.payload_json);}return out;};
 const a=sets(before),b=sets(after),links=[];
 for(const link of new Set([...a.keys(),...b.keys()])){
  const x=a.get(link)||new Set(),y=b.get(link)||new Set();
  if(x.size!==y.size||[...x].some(key=>!y.has(key)))links.push(link);
 }
 return links;
}
// The canonical Film each link belongs to: the Film row itself, or the end of its redirect chain; null when no Film row is there. A redirect cycle is refused. Chunked per level, never per link.
async function survivorsOf(db,links){
 const out=new Map();
 let frontier=new Map(links.map(link=>[link,link]));
 const seen=new Map(links.map(link=>[link,new Set([link])]));
 while(frontier.size){
  const ids=[...new Set(frontier.values())];
  const films=new Set(),redirects=new Map();
  for(const part of ownerChunks(ids,EVIDENCE_READ_IDS))for(const row of await many(db,`SELECT id FROM film WHERE id IN (${ownerMarks(part)})`,part))films.add(row.id);
  for(const part of ownerChunks(ids.filter(id=>!films.has(id)),EVIDENCE_READ_IDS))for(const row of await many(db,`SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (${ownerMarks(part)})`,part))redirects.set(row.from_id,row.to_film_id);
  const next=new Map();
  for(const [origin,id] of frontier){
   if(films.has(id)){out.set(origin,id);continue;}
   const to=redirects.get(id);
   if(typeof to!=='string'){out.set(origin,null);continue;}
   if(seen.get(origin).has(to))throw failed('film_person_bounded');
   seen.get(origin).add(to);
   next.set(origin,to);
  }
  frontier=next;
 }
 return out;
}

// The classification fence. The owner rows the batch writes carry the identity link and state that `classify` read from the identity facts (the Film row, a redirect, a trusted external id) BEFORE the planner
// sampled any Film revision, so those later proofs cannot certify them. This proof re-derives, INSIDE the commit transaction, the very resolution of src/owner-review-d1.js `classify` for every Film key of the
// document and refuses the batch unless it still equals what the rows carry: a verified key still resolves to exactly its link (one distinct Film among the Film row, the redirect target and the trusted,
// non-conflicting external id), a held key still resolves to no Film or to more than one. One bound JSON text per statement (the keys, their external-id lookup and their expected link), packed by bytes.
// It adds no read: the entries come from the rows the caller already holds.
const CLASSIFICATION_BYTES=40000;
const RESOLVED=entry=>`(SELECT id FROM film WHERE id='film:'||json_extract(${entry},'$[0]') UNION SELECT to_film_id FROM film_redirect WHERE from_id='film:'||json_extract(${entry},'$[0]') UNION SELECT film_id FROM film_external_id WHERE scheme=json_extract(${entry},'$[1]') AND value=json_extract(${entry},'$[2]') AND trusted=1 AND conflicting=0)`;
const CLASSIFICATION_CONDITION=`NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE CASE WHEN json_extract(j.value,'$[3]') IS NULL THEN (SELECT COUNT(*) FROM ${RESOLVED('j.value')})=1 ELSE NOT ((SELECT COUNT(*) FROM ${RESOLVED('j.value')})=1 AND (SELECT COUNT(*) FROM ${RESOLVED('j.value')} WHERE id=json_extract(j.value,'$[3]'))=1) END)`;
export function classificationProofs(rows,assertSql){
 const proofs=[];
 let part=[],size=0;
 const emit=()=>{if(part.length)proofs.push([assertSql(CLASSIFICATION_CONDITION),[JSON.stringify(part)]]);part=[];size=0;};
 for(const row of rows){
  if(row.kind!=='film')continue;
  const movie=/^tmdb_(\d+)$/.exec(row.sourceKey),series=/^tmdb_tv:(\d+)$/.exec(row.sourceKey);
  const scheme=movie?'tmdb':series?'tmdb_tv':row.sourceKey.startsWith('tmdb_')?null:'letterboxd';
  const entry=[row.sourceKey,scheme,movie?movie[1]:series?series[1]:scheme?row.sourceKey:null,row.state==='verified'&&typeof row.link==='string'&&row.link?row.link:null];
  const bytes=new TextEncoder().encode(JSON.stringify(entry)).length+1;
  if(part.length&&size+bytes>CLASSIFICATION_BYTES)emit();
  part.push(entry);size+=bytes;
 }
 emit();
 return proofs;
}

// ADR 0273, amendment of 25 December 2026 (AIR-1122): a title variant the owner added is also a `film_alias` of kind `owner_title`, written and removed by the owner commit only, so catalogue search, the Film page
// and both merge writers read it like any other name. The rows of one Film are exactly the variants of its verified owner entries (the Film and every id redirected to it): a variant removed from them is deleted.
export const OWNER_ALIAS_KIND='owner_title';
function ownerVariants(row){
 let payload;try{payload=JSON.parse(row.payload_json);}catch{return [];}
 return (Array.isArray(payload?.aliases)?payload.aliases:[]).filter(alias=>alias?.provenance?.authority==='owner'&&alias.provenance.added==='alias'&&typeof alias.value==='string'&&alias.value.trim()).map(alias=>({value:alias.value,provenance:alias.provenance}));
}
// -> {statements, films, names}: the alias upserts and deletes with the revision bump of every changed Film, and the variant list of every Film whose owner rows carry one. No variant before or after: no read.
async function planOwnerVariants(env,db,before,after,survivors){
 const statements=[],films=[],names=new Map();
 for(const id of [...new Set([...survivors.values()].filter(id=>typeof id==='string'&&id.startsWith('film:')))].sort()){
  const own=[...survivors].filter(([,film])=>film===id).map(([link])=>link);
  if(![...before,...after].some(row=>own.includes(row.identity_link)&&ownerVariants(row).length))continue;
  const closure=new Set((await readOwnerReviewToken(env,id,{bounded:false})).links);
  const wanted=new Map(after.filter(row=>closure.has(row.identity_link)).flatMap(ownerVariants).map(item=>[item.value,item.provenance]));
  const stored=(await many(db,'SELECT value FROM film_alias WHERE film_id=? AND kind=?',[id,OWNER_ALIAS_KIND])).map(row=>row.value);
  names.set(id,[...wanted.keys()]);
  const added=[...wanted].filter(([value])=>!stored.includes(value)),removed=stored.filter(value=>!wanted.has(value));
  if(!added.length&&!removed.length)continue;
  films.push(id);
  for(const [value,provenance] of added)statements.push(['INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES (?,?,?,?) ON CONFLICT(film_id,kind,value) DO NOTHING',[id,OWNER_ALIAS_KIND,value,JSON.stringify(provenance)]]);
  for(const value of removed)statements.push(['DELETE FROM film_alias WHERE film_id=? AND kind=? AND value=?',[id,OWNER_ALIAS_KIND,value]]);
  statements.push(['INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES (?,?,1,?) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at',['film',id,new Date().toISOString()]]);
 }
 return {statements,films,names};
}
// The revision of each Film as read, proved inside the batch.
async function revisionProofs(db,films,assertSql){
 const revisions=new Map();
 for(const part of ownerChunks(films,EVIDENCE_READ_IDS))for(const row of await many(db,`SELECT id,revision FROM canonical_revision WHERE kind='film' AND id IN (${ownerMarks(part)})`,part))revisions.set(row.id,Number(row.revision));
 const proofs=[];
 for(const part of ownerChunks(films,PROOF_FILMS)){
  proofs.push([assertSql(`(SELECT COUNT(*) FROM film WHERE id IN (${ownerMarks(part)}))=?`),[...part,part.length]]);
  const revised=part.filter(id=>(revisions.get(id)||0)>0),unrevised=part.filter(id=>!((revisions.get(id)||0)>0));
  if(revised.length)proofs.push([assertSql(`(SELECT COUNT(*) FROM canonical_revision WHERE kind='film' AND (id,revision) IN (VALUES ${revised.map(()=>'(?,?)').join(',')}))=?`),[...revised.flatMap(id=>[id,revisions.get(id)]),revised.length]]);
  if(unrevised.length)proofs.push([assertSql(`NOT EXISTS (SELECT 1 FROM canonical_revision WHERE kind='film' AND id IN (${ownerMarks(unrevised)}))`),unrevised]);
 }
 return proofs;
}

export async function planOwnerIndexUnits(env,{assertSql,rows,generation,policy}){
 if(typeof assertSql!=='function')throw new TypeError('film_search_index_unit_assert_sql');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let state;
 try{state=await filmSearchIndexSchemaState(db);}catch(error){throw failed('film_person_unavailable',error);}
 if(state!=='present'&&state!=='absent')throw failed('film_search_index_schema_inconsistent');
 const classification=classificationProofs(rows,assertSql);
 const after=rows.filter(row=>row.kind==='film'&&row.state==='verified'&&typeof row.link==='string'&&row.link).map(row=>({source_key:row.sourceKey,identity_link:row.link,payload_json:row.payload,identity_state:'verified'}));
 let before;
 try{before=await storedOwnerRows(db);}catch(error){throw failed('localization_owner_unavailable',error);}
 const changed=changedLinks(before,after);
 if(!changed.length)return state==='absent'?null:{proofs:classification,units:[],films:[]};
 let survivors;
 try{survivors=await survivorsOf(db,changed);}catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
 const films=[...new Set([...survivors.values()].filter(id=>typeof id==='string'&&id.startsWith('film:')))].sort();
 if(!films.length)return state==='absent'?null:{proofs:classification,units:[],films:[]};
 let variants;
 try{variants=await planOwnerVariants(env,db,before,after,survivors);}catch(error){if(error?.code)throw error;throw failed('film_person_unavailable',error);}
 if(state==='absent'&&!variants.statements.length)return null;
 const authority=await readAuthority(env);
 if(authority.state!=='open')throw failed('film_person_unavailable');
 if(state==='absent'){
  const proofs=[...classification,[assertSql(FILM_AUTHORITY_CONDITION),[authority.generation]],...await revisionProofs(db,variants.films,assertSql)];
  return {proofs,units:variants.statements,films:variants.films};
 }
 // The Film revisions are read BEFORE the name and localization rows of each Film, so a Film write between the two reads moves the revision the batch proves.
 let revised;
 try{revised=await revisionProofs(db,films,assertSql);}catch(error){throw failed('film_person_unavailable',error);}
 const unitRows=[],plannedUnits=[],links=[],edges=[];
 for(const id of films){
  // the closure and the CURRENT (before) rows come from the one unbounded reader; the token the resolver sees carries the AFTER rows of the same links at the new generation
  const current=await readOwnerReviewToken(env,id,{bounded:false});
  const inClosure=new Set(current.links);
  const rowsAfter=after.filter(row=>inClosure.has(row.identity_link)).sort((x,y)=>x.source_key<y.source_key?-1:x.source_key>y.source_key?1:0);
  const byLink=ownerCandidatesFromEntries(rowsAfter);
  const token={generation,links:current.links,rows:rowsAfter.map(row=>({sourceKey:row.source_key,link:row.identity_link,payload:row.payload_json})),values:current.links.flatMap(link=>byLink.get(link)||[]),edges:current.edges};
  const planned=await planFilmSearchIndexUnit(env,{id,assertSql,token,policy,pending:variants.names.has(id)?{ownerTitles:variants.names.get(id)}:{}});
  unitRows.push(planned.rows);
  plannedUnits.push(planned);
  links.push(...current.links);
  edges.push(...current.edges);
 }
 const proofs=[...classification,[assertSql(FILM_AUTHORITY_CONDITION),[authority.generation]],...revised];
 const into=new Map();
 for(const [,to] of edges)into.set(to,(into.get(to)||0)+1);
 for(const part of ownerChunks(links,EVIDENCE_PROOF_LINKS))proofs.push([assertSql(`(SELECT COUNT(*) FROM film_redirect WHERE to_film_id IN (${ownerMarks(part)}))=?`),[...part,part.reduce((sum,link)=>sum+(into.get(link)||0),0)]]);
 for(const part of ownerChunks(edges,EVIDENCE_PROOF_EDGES))proofs.push([assertSql(`(SELECT COUNT(*) FROM film_redirect WHERE (from_id,to_film_id) IN (VALUES ${part.map(()=>'(?,?)').join(',')}))=?`),[...part.flat(),part.length]]);

 let units;
 try{
  // AIR-966: when every affected Film already stores the planned unit, assert those images and write no packed replace. Any missing, stale or changed unit keeps the packed replacement of the whole affected set.
  units=plannedUnits.length&&plannedUnits.every(item=>item.skipped===true)?plannedUnits.flatMap(item=>item.statements.filter(([sql])=>/film_search_/.test(sql)).map(([sql,params])=>({sql,params}))):planFilmIndexUnitsPacked(unitRows);
 }
 catch(error){throw failed('film_search_index_unplannable',error);}
 return {proofs,units:[...units.map(item=>[item.sql,item.params]),...variants.statements],films};
}
