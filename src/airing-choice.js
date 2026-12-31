// ADR 0333 decisions 7 and 9: which Films of the existing catalogue the owner can choose for an airing, what an `owner` row takes from the chosen Film, and the picker's title search.
// A Film is offered only while it needs no admission: it has a trusted TMDB movie claim (a television work has none), it is not removed, it is a Watchlist member of the served programme or
// has a current movie admission, and it is not a Documentary or a concert recording. Choosing a Film that still needs a record (and adding one from TMDB) is a later slice.
// Reads only. The admission-policy rules (`filmAdmissionInput`, `catalogCleanupPolicy`, `ownerPolicyExcludedTmdb`) and `FilmSearchReader` are reached late: they are globals of the Worker bundle.
import {notRemoved,removalAware} from './film-removal-sql.js';

export const AIRING_CHOICE_FILMS_CONTRACT='airing-correction-films/1';
export const CHOICE_QUERY_MIN=2,CHOICE_QUERY_MAX=100;
const CHOICE_PAGE=25,CHOICE_PAGES=4,CHOICE_ENOUGH=10,CHOICE_SHOWN=20;
const FILM_REDIRECT_HOPS=8;
const NOT_OFFERED_POLICIES=new Set(['documentary','concert']);

const many=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results||[];
const json=value=>JSON.stringify(value);
const parsed=text=>{try{const value=JSON.parse(text);return value&&typeof value==='object'?value:null;}catch{return null;}};

const SURVIVOR_SQL='WITH RECURSIVE up(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT up.root,r.to_film_id,up.depth+1 FROM up JOIN film_redirect r ON r.from_id=up.id WHERE up.depth<'+FILM_REDIRECT_HOPS+') SELECT root,id,depth FROM up ORDER BY depth';
const CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND scheme IN ('letterboxd','tmdb') AND trusted=1 AND conflicting=0 ORDER BY film_id,scheme,value";
const PRESENT_SQL='SELECT f.id AS id FROM json_each(?) j CROSS JOIN film f ON f.id=j.value WHERE '+notRemoved('f.id');

// -> Map requested film id -> {survivor, tmdb, lids}: what a row of the Film is written from (decision 7). A Film without a trusted movie id, or removed from the catalogue, is absent.
export async function presentableFilms(db,filmIds){
 const out=new Map();
 const ids=[...new Set(filmIds)];
 if(!ids.length)return out;
 const survivor=new Map();
 for(const row of await many(db,SURVIVOR_SQL,[json(ids)]))survivor.set(row.root,row.id);
 const survivors=json([...new Set(survivor.values())]);
 const listed=new Set((await removalAware(text=>many(db,text(PRESENT_SQL),[survivors]))).map(row=>row.id));
 const claims=await many(db,CLAIMS_SQL,[survivors]);
 for(const id of ids){
  const film=survivor.get(id)??id;
  const own=claims.filter(row=>row.film_id===film);
  const tmdb=own.find(row=>row.scheme==='tmdb'&&/^[1-9]\d{0,11}$/.test(row.value))?.value;
  if(listed.has(film)&&tmdb)out.set(id,{survivor:film,tmdb,lids:own.filter(row=>row.scheme==='letterboxd').map(row=>row.value)});
 }
 return out;
}

const MEMBERS_SQL="SELECT DISTINCT film_id FROM published_epg_member WHERE programme_run_id=? AND film_id IN (SELECT value FROM json_each(?))";
// The Watchlist member ids of one generation among the given Letterboxd ids (the storage key of ADR 0142 decision 4).
export async function memberLids(db,programmeRunId,lids){
 if(!programmeRunId||!lids.length)return new Set();
 return new Set((await many(db,MEMBERS_SQL,[programmeRunId,json(lids)])).map(row=>String(row.film_id)));
}

const ADMISSION_SQL="SELECT film_id,payload_json FROM discovery_admission WHERE film_id IN (SELECT value FROM json_each(?)) AND state='current' AND media_kind='movie'";
const FACTS_SQL='SELECT f.id AS id,f.original_title AS original,m.year AS year,m.runtime AS runtime,m.genres_json AS genres,m.synopsis AS synopsis FROM json_each(?) j CROSS JOIN film f ON f.id=j.value LEFT JOIN film_metadata m ON m.film_id=f.id';
// Documentary or concert recording by what the catalogue holds of the Film: its stored metadata and, when it has one, its admission record.
function notAFeature(film,facts,admission){
 const genres=[...(Array.isArray(parsed(facts?.genres))?parsed(facts.genres):[]),...(Array.isArray(admission?.genres)?admission.genres:[])];
 const movie=filmAdmissionInput({title:admission?.title||facts?.original,original:admission?.original||facts?.original,aliases:admission?.aliases,genres,genreIds:admission?.genreIds,
  overview:admission?.overview||admission?.synopsis||facts?.synopsis||'',tmdbId:film.tmdb,year:facts?.year??admission?.year,runtime:facts?.runtime??admission?.runtime}).movie;
 return NOT_OFFERED_POLICIES.has(catalogCleanupPolicy(movie,null))||ownerPolicyExcludedTmdb(film.tmdb);
}

// -> Map film id -> {survivor, tmdb, lids, members} for the Films the owner can choose now, for the served generation `programmeRunId`.
export async function offeredFilms(db,filmIds,programmeRunId){
 const out=new Map();
 const presentable=await presentableFilms(db,filmIds);
 if(!presentable.size)return out;
 const films=[...presentable.values()];
 const members=await memberLids(db,programmeRunId,[...new Set(films.flatMap(film=>film.lids))]);
 const admissions=new Map((await many(db,ADMISSION_SQL,[json(films.map(film=>'tmdb_'+film.tmdb))])).map(row=>[row.film_id,parsed(row.payload_json)||{}]));
 const facts=new Map((await many(db,FACTS_SQL,[json(films.map(film=>film.survivor))])).map(row=>[row.id,row]));
 for(const [id,film] of presentable){
  const admission=admissions.get('tmdb_'+film.tmdb);
  if(!admission&&!film.lids.some(lid=>members.has(lid)))continue;
  if(notAFeature(film,facts.get(film.survivor),admission))continue;
  out.set(id,{...film,members});
 }
 return out;
}

// GET /api/airing-correction/films: the catalogue title search, cut to the offered Films. -> {http, body}. A few search pages are read until enough Films are offered; `more` says others may match.
export async function searchChoices(env,query){
 const q=String(query??'').trim();
 const body=extra=>({contract:AIRING_CHOICE_FILMS_CONTRACT,...extra});
 if(q.length<CHOICE_QUERY_MIN||q.length>CHOICE_QUERY_MAX)return {http:400,body:body({error:'Expected a title of 2 to 100 characters',code:'invalid_query'})};
 const db=typeof env?.prepare==='function'?env:env?.DB;
 const run=(await db.prepare("SELECT programme_run_id AS run FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'").first())?.run;
 if(!run)return {http:503,body:body({error:'The programme is not available',code:'unavailable'})};
 const films=[],seen=new Set();
 let cursor=null;
 for(let page=0;page<CHOICE_PAGES&&films.length<CHOICE_ENOUGH;page++){
  const answered=await FilmSearchReader.filmSearchResponse(env,{q,limit:CHOICE_PAGE,...(cursor?{cursor}:{})},{});
  if(answered.http!==200)return {http:answered.http,body:body({error:'The search failed',code:answered.body?.error?.code||'unavailable'})};
  const found=answered.body.items.map(item=>item.film||item).filter(item=>item.filmId&&!seen.has(item.filmId));
  const offered=await offeredFilms(db,found.map(item=>item.filmId),run);
  for(const item of found){
   seen.add(item.filmId);
   const film=offered.get(item.filmId);
   if(!film||seen.has('offered:'+film.survivor))continue;
   seen.add('offered:'+film.survivor);
   films.push({filmId:film.survivor,title:item.title?.value||item.titleFallback?.value||item.originalTitle||'',originalTitle:item.originalTitle??null,year:item.year??null});
  }
  cursor=answered.body.next||null;
  if(!cursor)break;
 }
 return {http:200,body:body({films:films.slice(0,CHOICE_SHOWN),more:!!cursor||films.length>CHOICE_SHOWN})};
}
