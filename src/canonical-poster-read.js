// AIR-816 (ADR 0244 node D8a, inert code cutover): bounded SELECT-only readers of the canonical poster facts, composed into the AIR-961
// verdict (`canonical-poster-verdict/v2`). The live consumers (`catalogPosters`/`posterFor`, the Film page, programme/watchlist composition,
// `/api/admin/posters`, Admin health, Monitor, the weekly writer, the R2 negatives index and the weekly outbox) are unchanged. This module is
// not in the Worker bundle (build.mjs and scripts/bundle-scope.mjs name no path to it), so a deploy of this slice switches no reader.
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

export const POSTER_READ_CONTRACT='canonical-poster-read/v1';
export const POSTER_READ_CHUNK=1500;
export const POSTER_READ_MAX_FILMS=20000;
export const POSTER_REDIRECT_HOPS=8;

const FILM_SQL='SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))';
const REDIRECT_SQL='SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))';
const META_SQL='SELECT film_id,poster FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
const FIELD_SQL="SELECT film_id,tier,value_digest FROM film_metadata_field WHERE field='poster' AND film_id IN (SELECT value FROM json_each(?))";
const DIMENSION_SQL="SELECT film_id,status,authority FROM film_dimension WHERE dimension='metadata' AND film_id IN (SELECT value FROM json_each(?))";
const STATE_SQL="SELECT film_id,status FROM catalog_enrichment_state WHERE part='film' AND source='*' AND slot=0 AND film_id IN (SELECT value FROM json_each(?))";
const CORE_SQL="SELECT film_id,source,status,json_extract(film_json,'$.coverage.anchorDigest') AS coverage_digest,json_extract(film_json,'$.coverage.absent') AS coverage_absent FROM catalog_enrichment_state WHERE part='core' AND film_id IN (SELECT value FROM json_each(?))";
const ANCHOR_SQL="SELECT e.film_id,e.scheme,e.value,e.trusted,e.conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('tmdb','letterboxd') AND e.trusted=1";

export const POSTER_READ_STATEMENTS=Object.freeze({FILM_SQL,REDIRECT_SQL,META_SQL,FIELD_SQL,DIMENSION_SQL,STATE_SQL,CORE_SQL,ANCHOR_SQL});

const json=ids=>JSON.stringify(ids);
const binding=db=>db&&typeof db.prepare==='function';

async function many(db,sql,params=[]){
 if(!/^\s*SELECT\b/i.test(sql))throw new Error('poster_read_not_select');
 if(binding(db))return (await db.prepare(sql).bind(...params).all()).results||[];
 if(db&&typeof db.all==='function')return (await db.all(sql,params))||[];
 throw new Error('poster_read_no_binding');
}

async function readChunk(db,sql,ids){
 try{return {ok:true,rows:await many(db,sql,[json(ids)])};}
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
 let frontier=[...requested];
 const hops=new Map(requested.map(id=>[id,0]));
 const path=new Map(requested.map(id=>[id,[id]]));
 while(frontier.length){
  const films=await readAll(db,FILM_SQL,frontier);
  const redirects=await readAll(db,REDIRECT_SQL,frontier);
  if(!films.ok||!redirects.ok){
   for(const id of requested)if(!identity.has(id))identity.set(id,{verdict:'unavailable'});
   return identity;
  }
  const present=new Set(films.rows.map(row=>row.id));
  const next=new Map(redirects.rows.map(row=>[row.from_id,row.to_film_id]));
  const follow=[];
  for(const id of frontier){
   const roots=requested.filter(root=>path.get(root).at(-1)===id);
   const target=next.get(id);
   if(target){
    for(const root of roots){
     const chain=path.get(root);
     if(chain.includes(target)||hops.get(root)>=POSTER_REDIRECT_HOPS){identity.set(root,{verdict:'cycle'});continue;}
     hops.set(root,hops.get(root)+1);
     chain.push(target);
     path.set(root,chain);
     follow.push(target);
    }
    continue;
   }
   for(const root of roots){
    if(identity.has(root))continue;
    if(!present.has(id))identity.set(root,{verdict:path.get(root).length>1?'retired':'absent'});
    else if(path.get(root).length>1)identity.set(root,{verdict:'redirected',survivor:id,filmId:id});
    else identity.set(root,{verdict:'found',filmId:id});
   }
  }
  frontier=[...new Set(follow.filter(id=>!identityHasSurvivor(identity,id)))];
 }
 for(const id of requested)if(!identity.has(id))identity.set(id,{verdict:'unavailable'});
 return identity;
}

function identityHasSurvivor(identity,id){
 for(const value of identity.values())if(value.filmId===id||value.survivor===id)return true;
 return false;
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
 state:{unavailable:true},absence:{unavailable:true}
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

export function posterCoverageCounts(entries){
 const counts={present:0,missing:0,unknown:0,conflict:0,not_applicable:0};
 for(const entry of entries||[]){
  const state=entry?.verdict?.state||entry?.state;
  if(Object.hasOwn(counts,state))counts[state]++;
  else counts.unknown++;
 }
 return counts;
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

// Inert Admin/Monitor coverage over already-read verdicts. Not wired to `/api/admin/posters`, Admin health or Monitor.
export async function readCanonicalPosterCoverage(db,filmIds,options={}){
 const read=await readCanonicalPosters(db,filmIds,options);
 return {counts:posterCoverageCounts([...read.values()]),films:read};
}
