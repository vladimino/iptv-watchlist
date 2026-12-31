// ADR 0333 decisions 7 and 9: which Films of the existing catalogue the owner can choose for an airing, what an `owner` row takes from the chosen Film, and the picker's title search.
// The picker offers every catalogue Film with a trusted TMDB movie claim that is not removed (a television work has no such claim), and TMDB movies. A Film needs no admission
// while it is a Watchlist member of the served programme or has a current movie admission; any other is added by the press first (`adds`, the refusals of ADR 0313).
// Reads only. `FilmSearchReader` and `limbSearch` are reached late: they are globals of the Worker bundle.
import {notRemoved,removalAware} from './film-removal-sql.js';

export const AIRING_CHOICE_FILMS_CONTRACT='airing-correction-films/1';
export const CHOICE_QUERY_MIN=2,CHOICE_QUERY_MAX=100;
const CHOICE_PAGE=25,CHOICE_PAGES=4,CHOICE_ENOUGH=10,CHOICE_SHOWN=20;
const FILM_REDIRECT_HOPS=8;

const many=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results||[];
const json=value=>JSON.stringify(value);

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

const ADMISSION_SQL="SELECT film_id FROM discovery_admission WHERE film_id IN (SELECT value FROM json_each(?)) AND state='current' AND media_kind='movie'";

// -> Map film id -> {survivor, tmdb, lids, members} for the Films the owner can choose without an admission, for the served generation `programmeRunId`. Such a Film is offered whatever its
// genre: the admission refusals of ADR 0313 apply to a Film that still has to be admitted. `presentable` is the answer of `presentableFilms`, when the caller has read it.
export async function offeredFilms(db,filmIds,programmeRunId,presentable=null){
 const out=new Map();
 presentable??=await presentableFilms(db,filmIds);
 if(!presentable.size)return out;
 const films=[...presentable.values()];
 const members=await memberLids(db,programmeRunId,[...new Set(films.flatMap(film=>film.lids))]);
 const admitted=new Set((await many(db,ADMISSION_SQL,[json(films.map(film=>'tmdb_'+film.tmdb))])).map(row=>row.film_id));
 for(const [id,film] of presentable)if(admitted.has('tmdb_'+film.tmdb)||film.lids.some(lid=>members.has(lid)))out.set(id,{...film,members});
 return out;
}

// GET /api/airing-correction/films: the catalogue title search, cut to the Films that can be chosen. -> {http, body}. A few search pages are read until enough Films are found; `more` says others may match.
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
  const ids=found.map(item=>item.filmId),presentable=await presentableFilms(db,ids);
  const offered=await offeredFilms(db,ids,run,presentable);
  for(const item of found){
   seen.add(item.filmId);
   const film=presentable.get(item.filmId);
   if(!film||seen.has('offered:'+film.survivor))continue;
   seen.add('offered:'+film.survivor);
   films.push({filmId:film.survivor,title:item.title?.value||item.titleFallback?.value||item.originalTitle||'',originalTitle:item.originalTitle??null,year:item.year??null,...(offered.has(item.filmId)?{}:{adds:true})});
  }
  cursor=answered.body.next||null;
  if(!cursor)break;
 }
 return {http:200,body:body({films:films.slice(0,CHOICE_SHOWN),more:!!cursor||films.length>CHOICE_SHOWN})};
}

export const AIRING_CHOICE_TMDB_CONTRACT='airing-correction-tmdb/1';
// POST /api/airing-correction/tmdb: the TMDB movie search of «Лимб» (`limbSearch`), asked for only when the owner asks. No television work. -> {http, body}
export async function searchTmdbChoices(env,query){
 const q=String(query??'').trim();
 const body=extra=>({contract:AIRING_CHOICE_TMDB_CONTRACT,...extra});
 if(q.length<CHOICE_QUERY_MIN||q.length>CHOICE_QUERY_MAX)return {http:400,body:body({error:'Expected a title of 2 to 100 characters',code:'invalid_query'})};
 const found=(await limbSearch(env,q)).filter(movie=>movie&&/^[1-9]\d{0,11}$/.test(String(movie.id))&&(movie.title||movie.original_title));
 return {http:200,body:body({movies:found.slice(0,CHOICE_SHOWN).map(movie=>({tmdbId:String(movie.id),title:movie.title||movie.original_title,originalTitle:movie.original_title??null,
  year:Number(String(movie.release_date||'').slice(0,4))||null})),more:found.length>CHOICE_SHOWN})};
}
