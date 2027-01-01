// AIR-816 (ADR 0244 node D8a, live poster switch): bounded SELECT-only readers of the canonical poster facts, composed into the AIR-961
// verdict (`canonical-poster-verdict/v2`). At an open Film/Person marker, Finds, the Film page, programme and Watchlist paint
// `film_metadata.poster` through CanonicalCatalogReader (no Letterboxd-cache or discovery_admission fallback). the MCP `posters` view,
// Admin health and Monitor read the ONE coverage derivation at the end of this file (`canonicalPosterCoverage`). The weekly writer, the R2
// negatives index, the weekly outbox and the public footer's poster row stay on their existing paths until retirement.
//
// SELECT only (ADR 0107). No R2, no TMDB, no write, no clock of its own. Reads are primary-key lookups by canonical `film.id`, chunked at
// `POSTER_READ_CHUNK`. A failed statement is `{unavailable:true}` for every fact that statement would have supplied, never an empty success.
// Redirects are followed to the survivor (at most `POSTER_REDIRECT_HOPS`); the verdict then answers for that Film.
//
// Canonical negatives are NOT defined here. ADR 0244 decision 3 names per-part negatives, and the producer writes none yet; inventing a
// table, mapping `retry_at` onto the legacy 90-day TTL, or reading the R2 index would be a new authority. Until an owner disposition, the
// default negative evidence is `{unavailable:true}`, so work classification stays non-actionable. A caller may pass a `negatives` map of
// already-read evidence (tests, a later authorized parity); this reader never loads the R2 object.
//
// Display mapping: `present` yields the stored `https://` URL; every other state yields `{poster:null,source:null}`. A fallback (the
// Letterboxd metadata cache, a programme or watchlist copy, `discovery_admission.poster`) is never a source.

import {canonicalPosterVerdict,displayablePosterUrl} from './canonical-poster-verdict.js';
import {typedPosterAbsence} from './canonical-typed-absence.js';
import {usableCoreField} from './film-readiness.js';
import {database,readAuthority,readServedMarker} from './film-person-authority.js';
import {notRemoved,removalAware} from './film-removal-sql.js';

export const POSTER_READ_CONTRACT='canonical-poster-read/v1';
export const POSTER_READ_CHUNK=1500;
export const POSTER_READ_MAX_FILMS=20000;
export const POSTER_REDIRECT_HOPS=8;

// ADR 0311: a removed Film answers like an unknown one here: no poster, and no poster gap.
const FILM_SQL='SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?)) AND '+notRemoved('film.id');
const REDIRECT_SQL='SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))';
const META_SQL='SELECT film_id,poster FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
const FIELD_SQL="SELECT film_id,tier,value_digest FROM film_metadata_field WHERE field='poster' AND film_id IN (SELECT value FROM json_each(?))";
const DIMENSION_SQL="SELECT film_id,status,authority FROM film_dimension WHERE dimension='metadata' AND film_id IN (SELECT value FROM json_each(?))";
const STATE_SQL="SELECT film_id,status,reason FROM catalog_enrichment_state WHERE part='film' AND source='*' AND slot=0 AND film_id IN (SELECT value FROM json_each(?))";
const CORE_SQL="SELECT film_id,source,CASE WHEN status<>'not_applicable' AND COALESCE(json_extract(film_json,'$.refresh'),0)=1 THEN 'complete' ELSE status END AS status,json_extract(film_json,'$.coverage.anchorDigest') AS coverage_digest,json_extract(film_json,'$.coverage.absent') AS coverage_absent FROM catalog_enrichment_state WHERE part='core' AND film_id IN (SELECT value FROM json_each(?))";
const ANCHOR_SQL="SELECT e.film_id,e.scheme,e.value,e.trusted,e.conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('tmdb','tmdb_tv','letterboxd') AND e.trusted=1";

// One statement, so the total, the displayable count and the list of the rest describe one state. The https prefix is the display predicate (`displayablePosterUrl`);
// it only decides who needs no further look, and every other Film gets the exact verdict. A redirect source is not a canonical Film.
const COVERAGE_SQL="SELECT COUNT(*) AS films,COALESCE(SUM(shown),0) AS with_poster,json_group_array(id) FILTER (WHERE shown=0) AS gaps FROM (SELECT f.id AS id,CASE WHEN typeof(m.poster)='text' AND substr(m.poster,1,8)='https://' THEN 1 ELSE 0 END AS shown FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND "+notRemoved('f.id')+" ORDER BY f.id)";
const LETTERBOXD_SQL="SELECT e.value AS lid,e.film_id AS film_id,m.poster AS poster FROM film_external_id e JOIN film f ON f.id=e.film_id LEFT JOIN film_metadata m ON m.film_id=e.film_id WHERE e.scheme='letterboxd' AND e.trusted=1 AND e.conflicting=0 AND e.value IN (SELECT value FROM json_each(?)) AND "+notRemoved('e.film_id');

export const POSTER_READ_STATEMENTS=Object.freeze({FILM_SQL,REDIRECT_SQL,META_SQL,FIELD_SQL,DIMENSION_SQL,STATE_SQL,CORE_SQL,ANCHOR_SQL,COVERAGE_SQL,LETTERBOXD_SQL});

const json=ids=>JSON.stringify(ids);
const binding=db=>db&&typeof db.prepare==='function';

async function many(db,sql,params=[]){
 if(!/^\s*SELECT\b/i.test(sql))throw new Error('poster_read_not_select');
 if(binding(db))return (await db.prepare(sql).bind(...params).all()).results||[];
 if(db&&typeof db.all==='function')return (await db.all(sql,params))||[];
 throw new Error('poster_read_no_binding');
}

async function readChunk(db,sql,ids){
 try{return {ok:true,rows:await removalAware(text=>many(db,text(sql),[json(ids)]))};}
 catch{return {ok:false,rows:[]};}
}

async function readAll(db,sql,ids){
 const rows=[];
 for(let at=0;at<ids.length;at+=POSTER_READ_CHUNK){
  const part=await readChunk(db,sql,ids.slice(at,at+POSTER_READ_CHUNK));
  if(!part.ok)return {ok:false,rows:[]};
  rows.push(...part.rows);
 }
 return {ok:true,rows};
}

function indexBy(rows,key){
 const map=new Map();
 for(const row of rows)map.set(row[key],row);
 return map;
}

function groupBy(rows,key){
 const map=new Map();
 for(const row of rows){
  const id=row[key];
  if(!map.has(id))map.set(id,[]);
  map.get(id).push(row);
 }
 return map;
}

async function resolveIdentities(db,requested){
 const identity=new Map();
 const hops=new Map(requested.map(id=>[id,0]));
 const path=new Map(requested.map(id=>[id,[id]]));
 // Follow every unresolved request independently. A later hop must not be dropped because another requested Film already resolved that
 // intermediate or survivor id: identity is per requested id, not per batch-local "already seen" survivor.
 while(requested.some(id=>!identity.has(id))){
  const unresolved=requested.filter(id=>!identity.has(id));
  const frontier=[...new Set(unresolved.map(root=>path.get(root).at(-1)))];
  const films=await readAll(db,FILM_SQL,frontier);
  const redirects=await readAll(db,REDIRECT_SQL,frontier);
  if(!films.ok||!redirects.ok){
   for(const id of requested)if(!identity.has(id))identity.set(id,{verdict:'unavailable'});
   return identity;
  }
  const present=new Set(films.rows.map(row=>row.id));
  const next=new Map(redirects.rows.map(row=>[row.from_id,row.to_film_id]));
  for(const root of unresolved){
   const id=path.get(root).at(-1);
   const target=next.get(id);
   if(target){
    const chain=path.get(root);
    if(chain.includes(target)||hops.get(root)>=POSTER_REDIRECT_HOPS){identity.set(root,{verdict:'cycle'});continue;}
    hops.set(root,hops.get(root)+1);
    chain.push(target);
    continue;
   }
   if(!present.has(id))identity.set(root,{verdict:path.get(root).length>1?'retired':'absent'});
   else if(path.get(root).length>1)identity.set(root,{verdict:'redirected',survivor:id,filmId:id});
   else identity.set(root,{verdict:'found',filmId:id});
  }
 }
 return identity;
}

function factRow(ok,row,shape){
 if(!ok)return {unavailable:true};
 if(!row)return {row:null};
 return {row:shape(row)};
}

function filmPartFact(ok,row){
 if(!ok)return {unavailable:true};
 if(!row)return {filmPart:null};
 return {filmPart:{status:row.status}};
}

const unavailableFacts=()=>({
 metadata:{unavailable:true},field:{unavailable:true},dimension:{unavailable:true},
 state:{unavailable:true},absence:{unavailable:true},core:{unavailable:true}
});

// Display mapping used by the inert consumer adapters. No fallback.
export function displayPoster(verdict){
 if(verdict?.state==='present'&&displayablePosterUrl(verdict.value))return {poster:verdict.value,source:'canonical'};
 return {poster:null,source:null};
}

export const findsPoster=displayPoster;
export const filmPagePoster=displayPoster;
export const programmePoster=displayPoster;
export const watchlistPoster=displayPoster;
export const adminPoster=displayPoster;

// Readiness (`usableCoreField('poster')`: any non-blank string) and the consumers' display predicate (`https://`) are reported side by
// side. Reconciling them is an owner disposition; this slice does not change either rule.
export function posterPredicates(stored){
 return {readinessUsable:usableCoreField('poster',stored),displayable:displayablePosterUrl(stored)};
}

// db: a D1 binding (`prepare`) or a test stand-in (`all`). filmIds: canonical `film.id` values. options.nowMs: caller clock for a
// supplied negative. options.negatives: Map or object of film.id -> verdict negative evidence; omitted means unavailable.
export async function readCanonicalPosters(db,filmIds,options={}){
 const wanted=[...new Set((filmIds||[]).map(String).filter(id=>id.startsWith('film:')))];
 if(wanted.length>POSTER_READ_MAX_FILMS)throw new Error('poster_read_too_many');
 const out=new Map();
 if(!wanted.length)return out;
 const identity=await resolveIdentities(db,wanted);
 const survivors=[...new Set([...identity.values()].map(item=>item.filmId).filter(Boolean))];
 const reads=survivors.length?await Promise.all([
  readAll(db,META_SQL,survivors),
  readAll(db,FIELD_SQL,survivors),
  readAll(db,DIMENSION_SQL,survivors),
  readAll(db,STATE_SQL,survivors),
  readAll(db,CORE_SQL,survivors),
  readAll(db,ANCHOR_SQL,survivors),
 ]):[{ok:true,rows:[]},{ok:true,rows:[]},{ok:true,rows:[]},{ok:true,rows:[]},{ok:true,rows:[]},{ok:true,rows:[]}];
 const [meta,field,dimension,state,core,anchors]=reads;
 const metaOf=indexBy(meta.rows,'film_id'),fieldOf=indexBy(field.rows,'film_id'),dimensionOf=indexBy(dimension.rows,'film_id'),stateOf=indexBy(state.rows,'film_id');
 const coreOf=groupBy(core.rows,'film_id'),anchorOf=groupBy(anchors.rows,'film_id');
 const negatives=options.negatives instanceof Map?options.negatives:options.negatives&&typeof options.negatives==='object'?new Map(Object.entries(options.negatives)):null;
 const nowMs=options.nowMs;
 for(const requested of wanted){
  const id=identity.get(requested)||{verdict:'unavailable'};
  if(id.verdict!=='found'&&id.verdict!=='redirected'){
   const verdict=canonicalPosterVerdict({identity:id,nowMs});
   out.set(requested,{requested,identity:id,facts:null,verdict,display:displayPoster(verdict),predicates:posterPredicates(null)});
   continue;
  }
  const filmId=id.filmId;
  const facts=(!meta.ok||!field.ok||!dimension.ok||!state.ok||!core.ok||!anchors.ok)?unavailableFacts():{
   metadata:factRow(true,metaOf.get(filmId),row=>({poster:row.poster??null})),
   field:factRow(true,fieldOf.get(filmId),row=>({tier:row.tier,value_digest:row.value_digest})),
   dimension:factRow(true,dimensionOf.get(filmId),row=>({status:row.status,authority:row.authority??null})),
   state:filmPartFact(true,stateOf.get(filmId)),
   // Work facts for the coverage classes below; the verdict does not read them.
   core:{anchorsDue:stateOf.get(filmId)?.reason==='check_anchors',rows:(coreOf.get(filmId)||[]).map(row=>({source:row.source,status:row.status}))},
   absence:await typedPosterAbsence((coreOf.get(filmId)||[]).map(row=>({source:row.source,status:row.status,digest:row.coverage_digest,absent:row.coverage_absent})),(anchorOf.get(filmId)||[]).map(row=>({scheme:row.scheme,value:row.value,trusted:row.trusted,conflicting:row.conflicting,otherOwner:!!row.other_owner,retired:!!row.retired}))),
  };
  // A metadata row that exists is a successful read even when poster is SQL NULL: `{row:{poster:null}}`. No row is `{row:null}`.
  if(meta.ok&&metaOf.has(filmId))facts.metadata={row:{poster:metaOf.get(filmId).poster??null}};
  else if(meta.ok)facts.metadata={row:null};
  if(field.ok&&!fieldOf.has(filmId))facts.field={row:null};
  if(dimension.ok&&!dimensionOf.has(filmId))facts.dimension={row:null};
  if(state.ok&&!stateOf.has(filmId))facts.state={filmPart:null};
  const negative=negatives&&negatives.has(filmId)?negatives.get(filmId):negatives&&negatives.has(requested)?negatives.get(requested):{unavailable:true};
  const verdict=canonicalPosterVerdict({identity:id,metadata:facts.metadata,field:facts.field,dimension:facts.dimension,state:facts.state,absence:facts.absence,negative,nowMs});
  const stored=facts.metadata?.row?facts.metadata.row.poster:null;
  out.set(requested,{requested,identity:id,facts,verdict,display:displayPoster(verdict),predicates:posterPredicates(stored)});
 }
 return out;
}

// ---- coverage of the whole canonical catalogue: the MCP `posters` view, Admin health and Monitor ----
// Derived on every read from `film`, `film_metadata` and the enrichment state; nothing is stored. Every canonical Film is in exactly ONE class:
//   withPoster        a displayable (`https://`) canonical poster
//   awaitingCore      no poster yet and Catalog Enrichment still owes the Film its core metadata (reasons `core_due`, `anchors_due`, `not_registered`)
//   noPosterAtSource  settled: every applicable core source finished under the current anchors and reported no poster (`typed_absence`)
//   unproved          nothing says why there is no displayable poster: a value that is not displayable, a finished core without a typed absence,
//                     a provenance mismatch, an identity disagreement, work that needs a person. Never counted as "the source has none".
// A read that failed gives `complete:false`, a problem code and `null` for every number: unreadable is never zero.
export const POSTER_COVERAGE_CONTRACT='canonical-poster-coverage/v1';
export const POSTER_COVERAGE_SAMPLE=10;
export const POSTER_COVERAGE_PROBLEMS=Object.freeze(['storage_unavailable','film_person_not_open','film_person_moved','catalogue_too_large','facts_unreadable']);
const GAP_CLASSES=['awaitingCore','noPosterAtSource','unproved'];
const CORE_WORK=['due','deferred_repair'];

// The class of one Film without a displayable poster, from its `readCanonicalPosters` entry; null when it does have one.
export function posterGap(entry){
 const {verdict,facts}=entry,unproved=reason=>({kind:'unproved',reason});
 if(verdict.state==='present')return null;
 if(facts?.state?.filmPart?.status==='identity_disagreement')return unproved('identity_disagreement');
 if(verdict.state==='missing')return {kind:'noPosterAtSource',reason:verdict.reason};
 if(verdict.state!=='unknown'||!['no_metadata_row','null_unproved'].includes(verdict.reason))return unproved(verdict.reason);
 // Wikidata never supplies a poster and a `not_applicable` row is no work.
 const rows=facts.core.rows.filter(row=>row.source!=='wikidata'&&row.status!=='not_applicable');
 if(rows.some(row=>CORE_WORK.includes(row.status)))return {kind:'awaitingCore',reason:'core_due'};
 if(facts.core.anchorsDue)return {kind:'awaitingCore',reason:'anchors_due'};
 if(!rows.length&&facts.state.filmPart===null)return {kind:'awaitingCore',reason:'not_registered'};
 return unproved(rows.some(row=>row.status==='needs_attention')?'core_needs_attention':verdict.reason);
}

export function unknownPosterCoverage(problem){
 const none=()=>Object.fromEntries(GAP_CLASSES.map(name=>[name,null]));
 return {contract:POSTER_COVERAGE_CONTRACT,complete:false,problems:[problem],films:null,withPoster:null,withoutPoster:null,...none(),reasons:none(),sample:Object.fromEntries(GAP_CLASSES.map(name=>[name,[]]))};
}

// -> {coverage, gaps}: `gaps` maps every Film without a displayable poster to its class and is for the caller's own per-Film use.
export async function readPosterCoverage(db){
 const unreadable=problem=>({coverage:unknownPosterCoverage(problem),gaps:null});
 let films,withPoster,ids;
 try{
  const [row]=await many(db,COVERAGE_SQL);
  films=Number(row.films);withPoster=Number(row.with_poster);ids=JSON.parse(row.gaps);
  if(!Number.isInteger(films)||!Number.isInteger(withPoster)||!Array.isArray(ids)||withPoster+ids.length!==films)return unreadable('facts_unreadable');
 }catch{return unreadable('facts_unreadable');}
 if(ids.length>POSTER_READ_MAX_FILMS)return unreadable('catalogue_too_large');
 let entries;
 try{entries=await readCanonicalPosters(db,ids);}catch{return unreadable('facts_unreadable');}
 const gaps=new Map(),reasons=Object.fromEntries(GAP_CLASSES.map(name=>[name,{}])),sample=Object.fromEntries(GAP_CLASSES.map(name=>[name,[]])),counts=Object.fromEntries(GAP_CLASSES.map(name=>[name,0]));
 for(const id of ids){
  const entry=entries.get(id);
  if(!entry||entry.identity.verdict==='unavailable'||entry.facts?.core?.unavailable)return unreadable('facts_unreadable');
  const gap=posterGap(entry);
  // The Film gained its poster between the two reads.
  if(!gap){withPoster++;continue;}
  gaps.set(id,gap);counts[gap.kind]++;
  reasons[gap.kind][gap.reason]=(reasons[gap.kind][gap.reason]||0)+1;
  if(sample[gap.kind].length<POSTER_COVERAGE_SAMPLE)sample[gap.kind].push({filmId:id,reason:gap.reason});
 }
 return {coverage:{contract:POSTER_COVERAGE_CONTRACT,complete:true,problems:[],films,withPoster,withoutPoster:gaps.size,...counts,reasons,sample},gaps};
}

// The same read behind the Film/Person marker: canonical facts are served only while it is open, and a marker that moved during the read voids the answer. Never throws.
export async function canonicalPosterCoverage(env){
 const refuse=problem=>({coverage:unknownPosterCoverage(problem),gaps:null});
 const db=database(env);
 if(!db)return refuse('storage_unavailable');
 try{
  const gate=await readAuthority(env);
  if(!gate.open)return refuse('film_person_not_open');
  const answer=await readPosterCoverage(db);
  const after=await readServedMarker(env);
  return after.open&&after.generation===gate.generation?answer:refuse('film_person_moved');
 }catch{return refuse('storage_unavailable');}
}

// The canonical poster of the Films that own these Letterboxd ids: Map lid -> {filmId, poster (displayable or null)}. An id without one trusted owner is
// not in the map (not observed); a failed read is null.
export async function readLetterboxdPosters(env,lids){
 const read=await readAll(database(env),LETTERBOXD_SQL,[...new Set(lids)]);
 if(!read.ok)return null;
 return new Map(read.rows.map(row=>[row.lid,{filmId:row.film_id,poster:displayablePosterUrl(row.poster)?row.poster:null}]));
}
