// AIR-647 / ADR 0216 (Accepted), delivery graph step 3. FilmAggregateV1: the sections of the unified Film read contract, composed per request over the
// typed resolver of AIR-646 (src/film-aggregate-resolver.js).
// DORMANT: nothing in the Worker imports this module or the resolver (neither is bundled; build.mjs does not name them), so no route serves it and no
// consumer is switched. Activation is AIR-648 (its own owner GO and its pre-activation readback of both indexes it needs, tmdb_retirement_decision_movie (0040,
// AIR-667) and film_redirect_by_target (0043, this card): both migrations are delivered offline only and applied together by the AIR-603 M1 chain). The internal route handler below exists for the tests and for that card.
// It only reads D1: every statement is a plain SELECT (a write is refused before it reaches the binding), no R2, no network, no repair, no promotion, no cache.
//
// Shape of one request (decision 7): the final identity fence is reserved first (resolver); then each section reserves its after-statement before it reads,
// so a section that has read can always be fenced. A section that cannot get its statements is
// `unavailable` `budget_exceeded` and the identity fence still runs. Every section reads its data AND its tokens in ONE SQL statement (one snapshot), so the
// token names exactly the rows the answer was built from, and re-reads that statement after ALL section reads (E1); a difference makes that section
// `unavailable` `generation_moved`. The identity fence (decision 4) runs last and fails the whole answer with 503 `identity_moved` and no section.
// A section that fails (a read, a parse, a processing error) loses only itself: it is `unavailable` with a typed reason and its reservation is given back.
//
// Work is bounded BEFORE it is materialized: every list a statement can return is capped (cap + 1 proves an overflow). Every statement is served by a primary
// key or an existing index.
//
// Domain markers are read inline in each section's statement with the same served-state rule as the domain's own reader (prediction d1,
// published EPG d1/open, Watchlist d1 with open writes for the source): one statement per snapshot keeps the shared statement budget. A missing table, a
// malformed row or a refused marker makes the section `unavailable`, never a negative.
import {sha256Hex} from './sha256-sync.js';
import {CREDIT_SELECTION_SQL,CREDIT_SELECTION_NAMELESS_SQL,CREDIT_IS_CANONICAL_SQL,missingSelectedNameFacts,completeCreditNames,personNameTablePresent,storedNameColumns,storedNameValue,database} from './film-person-authority.js';
import {declaredLanguage,localizationInputsFromRows,ownerCandidatesFromEntries,resolveFilmTitle} from './localization-sources.js';
import {canonicalCreditName} from './domain/canonical-person-read-model.js';
import {readFilmAggregateIdentity,REQUEST_STATEMENT_BUDGET,FILM_AGGREGATE_CONTRACT} from './film-aggregate-resolver.js';
import {filmMembershipStatement,filmMembershipSection} from './watchlist-d1.js';
import {COHORT_SQL,MISSING_LID_ADMISSION,predictionEligibility} from './prediction-lid-only-exclusion.js';

import {availabilitySectionByFilmId} from './availability-section.js';
export {FILM_AGGREGATE_CONTRACT};
// ADR 0216 decision 7.
export const CREDITS_MAX=60;
export const OWNER_ENTRIES_MAX=64;
export const LOCALIZATION_SOURCES_MAX=10;
export const FILM_AGGREGATE_ROUTE='/api/internal/film-aggregate';
export const digestOf=value=>'sha256:'+sha256Hex(JSON.stringify(value));
const unavailable=(reason,extra={})=>({status:'unavailable',reason,token:null,tokenStatus:'unavailable',...extra});
const json=text=>{if(text==null)return null;return typeof text==='string'?JSON.parse(text):text;};
const list=text=>{const value=json(text);if(value==null)return [];if(!Array.isArray(value))throw sectionError('malformed');return value;};
function sectionError(code){const error=new Error(code);error.code=code;return error;}
class BudgetExceeded extends Error{constructor(){super('budget_exceeded');this.code='budget_exceeded';}}
// A budget refusal may arrive wrapped by a domain reader (failed(code, cause)).
const overBudget=error=>error instanceof BudgetExceeded||error?.cause instanceof BudgetExceeded;

// The D1 binding seen by the sections: every executed statement is charged to the request budget first (a statement that cannot be paid is never run), and
// only a single plain SELECT (optionally behind a WITH) may be prepared; anything that could write, define or pragma is refused before it reaches D1. It is the
// same budget object the resolver charges, so the identity reads, the reserved fence and the sections share one ceiling.
const FORBIDDEN=/\b(insert|update|delete|replace|create|drop|alter|pragma|attach|detach|vacuum|reindex|analyze)\b/i;
function guardSql(sql){
 const text=String(sql).replace(/'(?:[^']|'')*'/g,"''");
 if(!/^\s*(?:with\b[\s\S]*?\)\s*)?select\b/i.test(text)||/;\s*\S/.test(text)||FORBIDDEN.test(text))throw sectionError('aggregate_write_refused');
}
export function countedDatabase(db,budget){
 const wrap=statement=>({
  inner:statement,
  bind(...params){return wrap(statement.bind(...params));},
  async first(...args){if(!budget.take(1))throw new BudgetExceeded();return statement.first(...args);},
  async all(...args){if(!budget.take(1))throw new BudgetExceeded();return statement.all(...args);},
  async raw(...args){if(!budget.take(1))throw new BudgetExceeded();return statement.raw(...args);},
  async run(){throw sectionError('aggregate_write_refused');},
 });
 return {
  [Symbol.for('iptv.d1.binding')]:db?.[Symbol.for('iptv.d1.binding')]??db,
  prepare(sql){guardSql(sql);return wrap(db.prepare(sql));},
  async batch(statements){
   if(!budget.take(statements.length))throw new BudgetExceeded();
   return db.batch(statements.map(item=>item.inner));
  },
  async exec(){throw sectionError('aggregate_write_refused');},
 };
}
export async function row(db,sql,params){
 const rows=(await db.prepare(sql).bind(...params).all()).results||[];
 if(rows.length!==1)throw sectionError('malformed');
 return rows[0];
}
// A section's statement read twice: before (with its data) and after every section read. Its after-statement is reserved before its first read.
export function fenceOf(budget,count){
 if(!budget.reserve(count))return null;
 let left=count;
 // redeem() hands the reserved statement back just before the after-statement runs, which the counted binding then charges: paid once, never lost.
 return {redeem(){if(left<1)return false;left--;return budget.release(1);},release(){if(left>0){budget.release(left);left=0;}}};
}
// Runs one section behind its reservation. A failure of any kind (a read, a parse, a processing error) is that section's typed `unavailable` and gives the
// reservation back; it never reaches the resolver's generic section_read_failed path, so the independent sections survive.
async function guarded(budget,reason,run,reserve=1){
 const fence=fenceOf(budget,reserve);
 if(!fence)return {section:unavailable('budget_exceeded')};
 try{
  const result=await run(fence);
  if(!result.after)fence.release();
  return result;
 }catch(error){
  fence.release();
  return {section:unavailable(overBudget(error)?'budget_exceeded':reason)};
 }
}

// ---- the alias sets (decision 6b: authorized aliases only; a TV number is never a storage key) ----
export function aliases(resolution){
 const a=resolution.authorized||{tmdb_movie:[],tmdb_tv:[],letterboxd_lid:[]};
 const over=new Set(resolution.aliasOverflow||[]);
 // The resolver keeps at most 8 aliases per scheme; the others are not read. Only the schemes a section reads count (a TV number is never a storage key).
 const movieOverflow=over.has('tmdb_movie');
 return {
  lids:[...a.letterboxd_lid],movies:[...a.tmdb_movie],overflow:movieOverflow||over.has('letterboxd_lid'),
  // Prediction pointers and published EPG film ids: the lid itself and tmdb_<n>.
  storageIds:[...a.letterboxd_lid,...a.tmdb_movie.map(n=>'tmdb_'+n)].sort(),
 };
}

// ---- coverage of the storage-keyed sections ----
// AIR-1039: the pre-flip candidate discovery over the Ratings documents (decision 6b, G1) is retired with the two retired Ratings tables. Before a recorded Stage A flip
// coverage is `incomplete` (`ratings_evidence_unavailable`): there is no evidence to read, so nothing is certified empty or complete.
// AIR-996: the coverage of the storage-keyed sections once the Stage A flip is recorded. The Ratings link index is frozen then and is no identity evidence (ADR 0246 decision 2), and the candidate
// obligation of decision 6b retires with it (ADR 0245 decision 12): the authorized aliases are the Film's own claims, which the identity fence already covers. What is left to state is the per-scheme alias cap.
export function claimCoverage(set){
 return {status:set.overflow?'incomplete':'complete',...(set.overflow?{reason:'discovery_cap',skippedAliases:true}:{}),basis:'film_claims',token:{aliases:digestOf(set.storageIds)},candidates:0};
}

// ---- predictions (decision 5: prediction_pointer of the authorized storage ids; never prediction_current) ----
const PREDICTION_SQL="SELECT (SELECT json_object('rows',COUNT(*),'mode',MAX(mode),'generation',MAX(generation)) FROM prediction_domain_authority WHERE id=1) AS marker,"
 +'(SELECT json_group_array(json_array(film_id,predicted_rating,content_sha256,updated_at,r2_key,taste_profile_version,fingerprint_hash,display_json)) FROM prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?))) AS pointers';
export const pointerRow=r=>({storageId:String(r[0]),predictedRating:r[1]==null?null:Number(r[1]),contentSha256:String(r[2]),updatedAt:r[3],body:{r2Key:String(r[4]),contentSha256:String(r[2])},tasteProfileVersion:r[5]==null?null:Number(r[5]),fingerprintHash:r[6]??null,display:(()=>{try{return JSON.parse(r[7]);}catch{return null;}})()});
async function predictionsSection(db,fence,set,coverage){
 const params=[JSON.stringify(set.storageIds)];
 const readNow=async()=>{const r=await row(db,PREDICTION_SQL,params);return {marker:json(r.marker),current:list(r.pointers).map(pointerRow).sort((a,b)=>a.storageId<b.storageId?-1:1)};};
 const first=await readNow();
 if(Number(first.marker?.rows)!==1||first.marker.mode!=='d1')return {section:unavailable('prediction_unavailable')};
 const {marker,current}=first;
 const token={generation:Number(marker.generation),pointers:digestOf(current)};
 const distinct=[...new Set(current.map(p=>JSON.stringify(p.predictedRating)))];
 const complete=coverage.status==='complete';
 let status;
 // A known conflict between authorized keys stays a conflict even with incomplete coverage; incomplete coverage never states none.
 if(distinct.length>1)status='conflict';
 else if(!complete)status='partial';
 else status=current.length?'present':'absent';
 const section={status,source:'d1:prediction_pointer',token,current,coverage,...(status==='absent'?{reason:'none'}:{}),...(set.overflow?{reason:'budget_exceeded'}:{}),lineage:{status:'unavailable',reason:'history_route'}};
 const after=async()=>{if(!fence.redeem())return false;const now=await readNow();return digestOf(now)===digestOf(first);};
 return {section,after};
}


// ---- predictions by film.id (AIR-887, ADR 0245 P17): the `film_id` branch of the section. Reached ONLY when the injected prediction read facade reports the route `film_id`; the default (no facade, or the route
// `legacy`) never gets here and the section above serves unchanged. The state comes from the facade's typed per-Film answer by canonical `film.id` (decision 1.2). It needs no alias and its status never depends on
// ratings coverage (ADR 0245 decision 12: coverage is not a Predictions read condition): the section carries NO `coverage`, so a ratings movement (which degrades only coverage-carrying sections) cannot touch it. The facade reads through the aggregate's COUNTED database, so every
// statement of the branch is charged to the request budget; its after-read repeats the same keyed read and compares the typed answer and the route token (a moved route or pointer is `generation_moved`).
const FILM_ID_PREDICTION_SOURCE='d1:film_id_prediction';
function filmIdCurrent(outcome){
 return [{filmId:outcome.filmId,versionId:outcome.versionId,predictedRating:outcome.predictedRating??null,probability4Plus:outcome.probability4Plus??null,confidence:outcome.confidence??null,profileVersion:outcome.profileVersion??null,profileHash:outcome.profileHash??null,fingerprintHash:outcome.boundFingerprintHash??null,currentGenerationId:outcome.currentGenerationId??null,updatedAt:outcome.updatedAt??null}];
}
async function predictionsSectionByFilmId(facade,fence,filmId,pin,routeCost){
 const readNow=async()=>{
  const answer=await facade.current([filmId]);
  return {route:answer.route,token:answer.token,outcome:answer.films?.[filmId]??{state:'unknown',reason:'missing_answer'}};
 };
 const first=await readNow();
 const {outcome}=first;
 // The route chosen before the read is pinned: a different route or token at the first read is a moved route, never a fresh selection.
 if(first.route!=='film_id'||first.token!==pin.token)return {section:unavailable('route_moved')};
 if(outcome.state==='unknown'||outcome.state==='unknown_film'||outcome.state==='redirected')return {section:unavailable('prediction_unavailable')};
 const tokenOf=read=>({route:read.route,routeToken:read.token,pointer:digestOf(read.outcome)});
 const token=tokenOf(first);
 const section={status:outcome.state==='present'?'present':outcome.state==='conflict'?'conflict':'absent',source:FILM_ID_PREDICTION_SOURCE,filmId,token,
  current:outcome.state==='present'?filmIdCurrent({...outcome,filmId}):[],
  ...(outcome.state==='absent'?{reason:'none'}:{}),...(outcome.state==='conflict'?{reason:outcome.reason??'conflict'}:{}),
  lineage:{status:'unavailable',reason:'history_route'}};
 // the after-read costs what the first read did: the keyed batch plus the route read the facade makes before and after it; the reservation of this section holds them
 const after=async()=>{for(let i=0;i<FILM_ID_READ_STATEMENTS+2*routeCost;i++)if(!fence.redeem())return false;const now=await readNow();return now.token===pin.token&&digestOf(tokenOf(now))===digestOf(token);};
 return {section,after};
}
// The legacy route with an injected facade: the old reader serves, then the route is read back once more, so a legacy-to-film_id move between selection and return is caught.
function legacyRouteAfter(facade,fence,pin){
 return async()=>{
  if(fence)for(let i=0;i<fence.count;i++)if(!fence.redeem())return false;
  const now=await facade.route();
  return !now.problem&&now.route===pin.route&&now.token===pin.token;
 };
}
// The keyed read of one Film: the Film row, its redirect row and its pointer, one batch (the repository's addressed read).
const FILM_ID_READ_STATEMENTS=3;

// ---- predictions.eligibility (AIR-673, ADR 0217 decision 9, choice M1): a SEPARATE field. It is a verdict about eligibility only; it never turns a present or conflicting value into `partial` and never invents incompleteness. ----
// ONE cohort rule with the prediction queue, the manifest and `submit` (`COHORT_SQL`, src/prediction-lid-only-exclusion.js, the SAME statement) on the resolved survivor Film: the survivor is the Film of a `film_lid_admission` row
// (its own or a redirect source's: a merge moves the proof) and holds no current trusted `tmdb` claim (a retired movie is historical evidence, not a current claim). The claim rows decide, never the spelling of an id. The statement is
// spent only for a survivor WITHOUT a current trusted movie claim (an ordinary movie Film is outside the cohort by the rule itself and costs none). Not readable (no budget, a failed read) is `unknown`, never an eligible answer.
// A table not yet applied means no lid-only Film exists.
async function eligibilitySection(db,resolution){
 const claims=Array.isArray(resolution.claims)?resolution.claims:[];
 if(claims.some(c=>c.scheme==='tmdb'&&c.trusted===true&&c.conflicting!==true&&c.retired!==true))return null;
 let inCohort;
 try{inCohort=(await db.prepare(COHORT_SQL).bind(JSON.stringify([resolution.filmId])).all()).results?.length>0;}
 catch(error){
  if(error instanceof BudgetExceeded)return {status:'unknown',reason:'budget_exceeded'};
  if(MISSING_LID_ADMISSION.test(String(error?.message||error?.cause?.message||'')))return null;
  return {status:'unknown',reason:'eligibility_unavailable'};
 }
 return predictionEligibility({inCohort});
}

// ---- Watchlist (amendment of 2026-12-23): the `watchlist_film` row of the survivor, under the ADR 0203 marker. ----
async function watchlistSection(db,fence,filmId){
 const [sql,params]=filmMembershipStatement(filmId);
 const read=async()=>{const r=await row(db,sql,params);return {mode:r.mode??null,generation:r.generation==null?null:Number(r.generation),member:Number(r.member)};};
 const s=await read(),{state,member,reason}=filmMembershipSection(s);
 if(state!=='present')return {section:unavailable(reason)};
 const section={status:'present',member,authority:s.mode,generation:s.generation,token:{mode:s.mode,generation:s.generation}};
 const after=async()=>{if(!fence.redeem())return false;return digestOf(await read())===digestOf(s);};
 return {section,after};
}

// ---- display (decision 5: film_metadata, localization sources, owner_review_entry; owner > reviewed > automatic) ----
// ONE statement reads everything the section consumes, including every column the localization mapping reads, so the title is built from the rows the token
// covers (localizationInputsFromRows is the loader's own mapping).
// Owner ancestry (ADR 0081: an owner_review_entry link is a snapshot a Film merge does not rewrite, so the owner values of a Film are those of every link in the redirect
// TREE that ends at it): a recursive CTE walks `film_redirect` BACKWARDS from the survivor through `film_redirect_by_target` (migration 0043), whatever alias the request
// used. It is bounded in depth, in breadth AND IN WORK inside the statement. A recursive step enqueues every row its query returns for a dequeued parent, so a LIMIT on
// the CTE alone would cap the OUTPUT while the queue still took every child of a high-fan-out Film. The step therefore does not join `film_redirect` directly: for each
// dequeued parent it probes the index with its own LIMIT (OWNER_ANCESTORS_MAX + 1 children: more than that under one parent is already an overflow), so the work per parent
// is constant, and the CTE stops at OWNER_ANCESTOR_DEPTH + 1 levels and at OWNER_ANCESTORS_MAX + 2 dequeued rows (the survivor, its ancestors, and one more row that proves
// an overflow). Parents dequeued x children probed is therefore constant whatever the fan-out or the depth of the data. Either overflow is typed (`owner_ancestry_bounded`)
// and never a partial answer. The edges (child, parent, depth)
// are part of the section token and of its after-read, so a new or removed edge anywhere in the tree moves it; a leaf has no child row, so a child that appears under
// it appears in the edges too. The owner entries are then found through owner_review_entry_identity, named in the statement (INDEXED BY) so the plan never falls back to the
// primary-key range of every `film` entry; their order is the planner's, so the section sorts them before it digests or uses them.
export const OWNER_ANCESTOR_DEPTH=8;
export const OWNER_ANCESTORS_MAX=64;
export const DISPLAY_SQL="WITH RECURSIVE anc(id,parent,depth) AS (SELECT ?,NULL,0 UNION ALL SELECT j.value,a.id,a.depth+1 FROM anc a, json_each((SELECT json_group_array(from_id) FROM (SELECT from_id FROM film_redirect WHERE to_film_id=a.id LIMIT ?))) j WHERE a.depth<=? LIMIT ?) "
+"SELECT (SELECT json_object('originalTitle',original_title,'canonicalIdentity',canonical_identity) FROM film WHERE id=?) AS film,"
 +"(SELECT json_object('year',year,'runtime',runtime,'synopsis',synopsis,'poster',poster,'url',url,'genres',genres_json,'contentSha256',content_sha256,'updatedAt',updated_at) FROM film_metadata WHERE film_id=?) AS metadata,"
 +'(SELECT json_group_array(json_array(id,parent,depth)) FROM anc) AS ancestors,'
 +"(SELECT json_group_array(json_array(kind,source_key,identity_link,identity_state,localization,generation,payload_valid)) FROM (SELECT kind,source_key,identity_link,identity_state,CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.localization') END AS localization,generation,json_valid(payload_json) AS payload_valid FROM owner_review_entry INDEXED BY owner_review_entry_identity WHERE kind='film' AND identity_state='verified' AND identity_link IN (SELECT id FROM anc) LIMIT ?)) AS owner,"
 +"(SELECT json_object('mode',mode,'writes',writes,'generation',generation) FROM owner_review_authority WHERE id=1) AS ownerMarker,"
 +'(SELECT json_group_array(json_array(source,value,source_version,provenance_json,observed_at)) FROM (SELECT source,value,source_version,provenance_json,observed_at FROM film_localization_source WHERE film_id=? ORDER BY source LIMIT ?)) AS sources,'
 +"(SELECT json_group_array(json_array(status,source,source_version,provenance_json,value,authority,updated_at)) FROM film_dimension WHERE film_id=? AND dimension='localization') AS dimension,"
 +'(SELECT json_group_array(json_array(person_id,role,ordinal,name,probe_full,name_facts,original)) FROM ('+CREDIT_SELECTION_SQL+')) AS credits';
const NAME_FACT_COLUMNS=['person_id','record_id','d_record','d_status','d_source','d_authority','d_value','d_provenance','d_observed','s_source','s_value','s_provenance','s_version','s_observed','s_spans','original'];
// ADR 0334: the same statement with each holder's stored name in place of the facts, so a name write still moves the section. The capped selection is one common table, read once for the credits and for
// the facts of the holders without a row; the name is one correlated value, not another FROM level: the statement is already near the parser's nesting bound. Its parameters stand after the ancestry's.
const DISPLAY_BODY="SELECT (SELECT json_object('originalTitle'";
export const STORED_DISPLAY_SQL=DISPLAY_SQL.replace(DISPLAY_BODY,()=>', capped AS MATERIALIZED ('+CREDIT_SELECTION_NAMELESS_SQL+') '+DISPLAY_BODY)
 .replace('(SELECT json_group_array(json_array(person_id,role,ordinal,name,probe_full,name_facts,original)) FROM ('+CREDIT_SELECTION_SQL+')) AS credits',
  ()=>'(SELECT json_group_array(json_array(person_id,role,ordinal,name,probe_full,'+storedNameValue('capped.person_id')+','+CREDIT_IS_CANONICAL_SQL+')) FROM capped) AS credits,'
  // The facts stand in the same statement, so the after-read fences them too. `''||` keeps `original` as text inside json_array.
  +'(SELECT json_group_array(json_array('+NAME_FACT_COLUMNS.map(column=>column==='original'?"''||f.original":'f.'+column).join(',')+')) FROM ('+missingSelectedNameFacts('capped')+') AS f) AS name_facts');
const NAME_FACT_COLUMNS_OF=row=>Object.fromEntries(NAME_FACT_COLUMNS.map((column,index)=>[column,row[index]]));
// AIR-648 pre-activation gate (owner review of PR #1008, 25 Nov 2026). The owner entries this section consumes are the authority of the owner title only when the owner-review marker
// says so IN THE SAME SNAPSHOT: mode d1 (the rows are the authority, not an R2 mirror), writes open or held (a held marker still serves its rows), and the generation of EVERY consumed
// owner row equal to the marker generation (a whole-document commit stamps all rows with the new generation, so a different one is a torn or moved read), every consumed payload valid JSON, and the ancestry and entries inside their bounds. Only then does the caller pass
// `ownerRead: true`, which makes a marked owner PROJECTION row (provenance.projection='owner_review') a non-input so the entries decide, a revoke or a change included. Without proof a marked
// row stays an input (missing or unproved evidence is never a proved revocation) and a lower tier (reviewed, automatic) is never reported as the title, because the owner may have decided
// otherwise: the title is `unknown` with the typed reason. An owner tier answer needs no proof (it is the owner's own value). The marker is part of the section token and of the after-read fence.
export function ownerEvidenceProof(marker,entries){
 if(marker==null||typeof marker!=='object'||Array.isArray(marker))return {proven:false,reason:'owner_marker_unavailable'};
 if(marker.mode!=='d1')return {proven:false,reason:'owner_review_not_authoritative'};
 // Defensive: the SQL columns are NOT NULL INTEGER, but Number(null), Number('') and Number(false) are 0, so only a real non-negative integer counts.
 const integer=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
 const generation=marker.generation;
 if(!['open','held'].includes(marker.writes)||!integer(generation))return {proven:false,reason:'owner_marker_malformed'};
 if(entries.some(entry=>!Array.isArray(entry)||!integer(entry[5])||entry[5]!==generation))return {proven:false,reason:'owner_generation_mismatch'};
 // A consumed row whose payload is not valid JSON says nothing: it must not prove that the owner holds no localization (a VALID payload without one is a legitimate absence).
 if(entries.some(entry=>entry[6]!==1))return {proven:false,reason:'owner_payload_unreadable'};
 return {proven:true,generation,writes:marker.writes};
}
const METADATA_FIELDS=['year','runtime','synopsis','poster','url','genres'];
async function displaySection(db,fence,resolution,policy){
 const filmId=resolution.filmId;
 const params=[filmId,OWNER_ANCESTORS_MAX+1,OWNER_ANCESTOR_DEPTH,OWNER_ANCESTORS_MAX+2,filmId,filmId,OWNER_ENTRIES_MAX+1,filmId,LOCALIZATION_SOURCES_MAX+1,filmId,filmId,CREDITS_MAX+1,filmId,CREDITS_MAX+1];
 const read=x=>({film:json(x.film),metadata:json(x.metadata),ancestors:list(x.ancestors).map(a=>({id:String(a[0]),parent:a[1]==null?null:String(a[1]),depth:Number(a[2])})).sort((l,r)=>l.depth-r.depth||(l.id<r.id?-1:l.id>r.id?1:0)),ownerMarker:json(x.ownerMarker),owner:list(x.owner).sort((l,r)=>JSON.stringify(l)<JSON.stringify(r)?-1:JSON.stringify(l)>JSON.stringify(r)?1:0),sources:list(x.sources),dimension:list(x.dimension),credits:list(x.credits),nameFacts:list(x.name_facts)});
 const stored=await personNameTablePresent(db),sql=stored?STORED_DISPLAY_SQL:DISPLAY_SQL;
 // The stored statement binds the selection's four parameters after the ancestry's four.
 const bound=stored?[...params.slice(0,4),...params.slice(-4),...params.slice(4,-4)]:params;
 const s=read(await row(db,sql,bound));
 const metadata=s.metadata;
 const token={metadata:metadata?.contentSha256??metadata?.updatedAt??null,ancestry:digestOf(s.ancestors),ownerReview:digestOf({marker:s.ownerMarker,entries:s.owner}),localization:digestOf({sources:s.sources,dimension:s.dimension})};
 // Metadata fields: ADR 0214 per-field provenance is not delivered, so a missing or null value is `unknown`, never `absent` (no explicit-null provenance exists).
 const fields={};
 for(const name of METADATA_FIELDS){
  let value=metadata?metadata[name]:null;
  if(name==='genres'&&value!=null){try{value=JSON.parse(value);}catch{value=null;}if(Array.isArray(value)&&!value.length)value=null;}
  fields[name]=value==null||value===''?{status:'unknown',provenance:'unknown'}:{status:'present',value,provenance:'unknown'};
 }
 fields.originalTitle=s.film?.originalTitle?{status:'present',value:s.film.originalTitle,provenance:'unknown'}:{status:'unknown',provenance:'unknown'};
 // The owner ancestry is complete only inside both bounds; an overflow of either is never read as "no more ancestors".
 const bounded=s.ancestors.some(a=>a.depth>OWNER_ANCESTOR_DEPTH)||s.ancestors.length>1+OWNER_ANCESTORS_MAX;
 const ancestry={status:bounded?'bounded':'complete',films:Math.max(0,s.ancestors.length-1),depth:s.ancestors.reduce((m,a)=>Math.max(m,a.depth),0)};
 // A bounded ancestry or an owner-entry overflow means the consumed rows are not all in hand: the evidence is never proven beyond the selected rows (the typed bounded reasons the title already carries).
 const proof=bounded?{proven:false,reason:'owner_ancestry_bounded'}:s.owner.length>OWNER_ENTRIES_MAX?{proven:false,reason:'owner_entries_bounded'}:ownerEvidenceProof(s.ownerMarker,s.owner);
 // The title: owner (owner_review_entry of the survivor and every Film of its redirect tree) > reviewed dictionary > automatic, over the rows captured above.
 if(bounded)fields.title={status:'unknown',reason:'owner_ancestry_bounded'};
 else if(s.owner.length>OWNER_ENTRIES_MAX)fields.title={status:'unknown',reason:'owner_entries_bounded'};
 else if(s.sources.length>LOCALIZATION_SOURCES_MAX)fields.title={status:'unknown',reason:'localization_sources_bounded'};
 else{
  const entries=s.owner.map(o=>({kind:o[0],source_key:o[1],identity_link:o[2],identity_state:o[3],payload_json:o[4]==null?'{}':'{"localization":'+o[4]+'}'}));
  const candidates=ownerCandidatesFromEntries(entries);
  const owned=s.ancestors.flatMap(a=>candidates.get(a.id)||[]);
  const distinct=[...new Set(owned.map(item=>item.value))];
  if(distinct.length>1)fields.title={status:'conflict',values:owned.map(item=>({value:item.value,sourceKey:item.sourceKey,link:item.link}))};
  else{
   const dimensions=s.dimension.map(d=>({id:filmId,status:d[0],source:d[1],source_version:d[2],provenance_json:d[3],value:d[4],authority:d[5],updated_at:d[6]}));
   const sources=s.sources.map(x=>({id:filmId,source:x[0],value:x[1],source_version:x[2],provenance_json:x[3],observed_at:x[4]}));
   const input=localizationInputsFromRows([filmId],dimensions,sources,{ownerRead:proof.proven}).get(filmId);
   if(owned.length)input.owner={value:owned[0].value,at:owned.map(item=>item.at).filter(Boolean).sort().at(-1)??null};
   const resolved=resolveFilmTitle(input,policy);
   if(resolved.value&&resolved.tier!=='owner'&&!proof.proven)fields.title={status:'unknown',reason:proof.reason};
   else fields.title=resolved.value?{status:'present',value:resolved.value,provenance:resolved.tier,source:resolved.source??null}:{status:'unknown'};
  }
 }
 const truncated=s.credits.length>CREDITS_MAX||s.credits.some(c=>Number(c[4])===1);
 let named=s.credits.slice(0,CREDITS_MAX).map(c=>({person_id:c[0],role:c[1],ordinal:c[2],name:c[3],...(stored?{...storedNameColumns(c[5]),canon:c[6]}:{name_facts:c[5],original:c[6]})}));
 if(stored){
  const complete=completeCreditNames(named,s.nameFacts.map(NAME_FACT_COLUMNS_OF));
  if(complete.moved)throw sectionError('generation_moved');
  named=complete.rows;
 }
 const credits={status:truncated?'partial':s.credits.length?'present':'unknown',items:named.map(c=>({personId:String(c.person_id),role:String(c.role),ordinal:Number(c.ordinal),name:(n=>typeof n==='string'&&n?n:null)(canonicalCreditName(c,declaredLanguage).name)}))};
 const statuses=[...Object.values(fields).map(f=>f.status),credits.status];
 const status=statuses.includes('conflict')?'conflict':statuses.every(x=>x==='present')?'present':'partial';
 const section={status,source:'d1:film_metadata',token,fields,credits,ancestry,ownerEvidence:proof.proven?{status:'proven',generation:proof.generation,writes:proof.writes}:{status:'unproven',reason:proof.reason}};
 const after=async()=>{if(!fence.redeem())return false;return digestOf(read(await row(db,sql,bound)))===digestOf(s);};
 return {section,after};
}

// ---- history (decision 6a, amended by AIR-651): a typed pointer to the history route, never the events ----
// The history is loaded on demand by the existing GET /api/enrichment/history (the multi-alias reader of AIR-650 over the same resolver). This section reads nothing of the history, so it states neither a present
// history nor its completeness: `limited`, reason `history_on_demand`, with the typed `href` and the survivor it was derived for. The href is bound to the CANONICAL Film id of the survivor, never to a claim: a claim
// (a lid, a tmdb number) can be reassigned between this answer and the follow-up GET, the canonical id cannot. The route resolves the canonical id like any other typed id (a Film that has since been merged answers its
// current survivor with the `redirected` verdict, so the caller sees `identity.filmId` differ from `survivor`); it never resolves another Film by a moved alias. A Film without an authorized storage alias is
// `unknown`, no href. The route reads and fences its own evidence.
function historySection(resolution,set){
 const base={source:'film_history',token:null,tokenStatus:'unavailable'};
 if(!set.storageIds.length)return {status:'unknown',reason:'no_authorized_alias',...base};
 return {status:'limited',reason:'history_on_demand',...base,survivor:resolution.filmId,href:'/api/enrichment/history?filmId='+encodeURIComponent(resolution.filmId)};
}

// The sections of one found identity. Called by readFilmAggregateIdentity between the resolution and the final fence, with the shared budget. Never throws:
// every section answers for itself.
export async function readSections(env,resolution,budget,{predictionRead=null,expectedRoute=null,policy}={}){
 const db=countedDatabase(database(env),budget);
 const set=aliases(resolution);
 const out={},afters=[];
 // AIR-903: once the Stage A flip is recorded the personal section is the relational reader, also while the marker is held or unreadable. Before the flip PersonalStageA is absent or returns null.
 let relationalPersonal=null;
 if(typeof PersonalStageA!=='undefined'){
  try{relationalPersonal=await PersonalStageA.aggregatePersonal(env,resolution.filmId);}
  catch{relationalPersonal={status:'unavailable',reason:'personal_unavailable',source:'d1:personal',token:null,tokenStatus:'unavailable'};}
 }
 const coverage=relationalPersonal?claimCoverage(set):{status:'incomplete',reason:'ratings_evidence_unavailable',token:null,tokenStatus:'unavailable'};
 // AIR-1039: before the flip there is no Personal source (the retired Ratings projection is never read), so the section refuses; it is never an empty or `absent` fact.
 out.personal=relationalPersonal||unavailable('personal_unavailable');
 // AIR-887: the route of the Predictions read. No injected facade (the default) is the legacy route and costs no statement. A route that cannot be read is typed unavailable, never a fallback.
 let predictionFacade=null,predictionRouteProblem=false,predictionRouteMoved=false,routePin=null,routeCost=0,legacyFacade=null;
 // An opening pin that could not be read (expectedRoute.failed) refuses the Predictions section without observing a new route: no authority is read under an unreadable pin.
 if(typeof predictionRead==='function'&&expectedRoute?.failed)predictionRouteProblem=true;
 else if(typeof predictionRead==='function'){
  try{
   const facade=predictionRead(db);
   const before=budget.used;
   const route=await facade.route();
   routeCost=budget.used-before;
   if(route.problem)predictionRouteProblem=true;
   // A caller that pinned the route for a wider operation (readiness, AIR-921) passes it: a section route that differs is moved, and neither authority is read.
   else if(expectedRoute&&(route.route!==expectedRoute.route||route.token!==expectedRoute.token))predictionRouteMoved=true;
   else{routePin=route;if(route.route==='film_id')predictionFacade=facade;else legacyFacade=facade;}
  }catch{predictionRouteProblem=true;}
 }
 if(predictionRouteMoved)out.predictions=unavailable('route_moved');
 else if(predictionRouteProblem||predictionFacade){
  const byFilmId=predictionRouteProblem?{section:unavailable('prediction_unavailable')}:await guarded(budget,'prediction_unavailable',fence=>predictionsSectionByFilmId(predictionFacade,fence,resolution.filmId,routePin,routeCost),FILM_ID_READ_STATEMENTS+2*routeCost);
  out.predictions=byFilmId.section;
  if(byFilmId.after)afters.push(['predictions',byFilmId.after]);
 }
 // The legacy route with a facade reserves the route statements of its readback before the legacy read; no facade (the default) costs nothing.
 let legacyRoute=null;
 if(legacyFacade){
  const fence=routeCost>0?fenceOf(budget,routeCost):null;
  if(routeCost>0&&!fence)out.predictions=unavailable('budget_exceeded');
  else legacyRoute=legacyRouteAfter(legacyFacade,fence&&{redeem:fence.redeem,count:routeCost},routePin);
 }
 if(!set.storageIds.length){
  if(!out.predictions)out.predictions={status:'unknown',reason:'no_authorized_alias',source:'d1:prediction_pointer',token:null,tokenStatus:'unavailable',coverage};
  out.availability={status:'unknown',reason:'no_authorized_alias',source:'published_epg',token:null,tokenStatus:'unavailable'};
 }else{
  if(!out.predictions){
   const predictions=await guarded(budget,'prediction_unavailable',fence=>predictionsSection(db,fence,set,coverage));
   out.predictions=predictions.section;
   if(predictions.after)afters.push(['predictions',predictions.after]);
  }
  const availability=await guarded(budget,'published_epg_unavailable',fence=>availabilitySectionByFilmId(db,fence,resolution));
  out.availability=availability.section;
  if(availability.after)afters.push(['availability',availability.after]);
 }
 if(legacyRoute)afters.push(['predictions',legacyRoute]);
 const watchlist=await guarded(budget,'watchlist_unavailable',fence=>watchlistSection(db,fence,resolution.filmId));
 out.watchlist=watchlist.section;
 if(watchlist.after)afters.push(['watchlist',watchlist.after]);
 const display=await guarded(budget,'display_unavailable',fence=>displaySection(db,fence,resolution,policy));
 out.display=display.section;
 if(display.after)afters.push(['display',display.after]);
 // The after-reads of every section (E1).
 for(const [name,after] of afters){
  let same;
  try{same=await after();}catch{same=false;}
  if(!same)out[name]=unavailable('generation_moved');
 }
 // AIR-673: attached after the after-reads, so a section that moved stays `unavailable` and carries nothing.
 if(out.predictions&&out.predictions.status!=='unavailable'){const eligibility=await eligibilitySection(db,resolution);if(eligibility)out.predictions={...out.predictions,eligibility};}
 out.history=historySection(resolution,set);
 return {display:out.display,watchlist:out.watchlist,availability:out.availability,personal:out.personal,predictions:out.predictions,history:out.history};
}

// FilmAggregateV1 for one typed id. -> {http, body}. 400/404/409/410/503 carry the identity only; 200 carries every section.
export async function readFilmAggregate(env,input,{budgetLimit=REQUEST_STATEMENT_BUDGET,predictionRead=null,policy}={}){
 return readFilmAggregateIdentity(env,input,{budgetLimit,sections:(resolution,budget)=>readSections(env,resolution,budget,{predictionRead,policy})});
}

// The internal GET route of AIR-648, NOT registered in the Worker (dormant). GET and HEAD only; the typed id is the `id` query parameter. Pure read (ADR 0107).
// `options.read` replaces the read (AIR-648: the route handler that serves the readiness injects readFilmReadiness); it returns {http, body} and optionally `readiness`, which a 200 answer carries as a sibling of the sections.
export async function handleFilmAggregateRequest(request,env,{read=readFilmAggregate}={}){
 const url=new URL(request.url);
 if(url.pathname!==FILM_AGGREGATE_ROUTE)return null;
 const headers={'content-type':'application/json; charset=utf-8','cache-control':'no-store'};
 if(request.method!=='GET'&&request.method!=='HEAD')return new Response(JSON.stringify({error:'method_not_allowed'}),{status:405,headers:{...headers,allow:'GET, HEAD'}});
 const id=url.searchParams.getAll('id');
 const result=id.length===1?await read(env,id[0]):{http:400,body:{contract:FILM_AGGREGATE_CONTRACT,identity:{verdict:'invalid',reason:'not_a_typed_id',requested:null}}};
 // Only a 200 carries the readiness; every other answer is identity-only.
 const body=result.http===200&&result.readiness!==undefined?{...result.body,readiness:result.readiness}:result.body;
 return new Response(request.method==='HEAD'?null:JSON.stringify(body),{status:result.http,headers});
}
