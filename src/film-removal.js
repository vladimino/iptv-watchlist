// AIR-1195 / ADR 0311: which Films the owner removed from the catalogue (the view `film_removed`, migration 0113). Read only.
// The one statement the readers share: the view is read by key, for the Films the caller is about to answer (ADR 0311, Consequences). While the schema is absent the answer is empty and every caller behaves as before (decision 12);
// once the view exists, a read that cannot ask it throws, so a removed Film is never shown as if it were not removed.
import {database,many} from './film-person-authority.js';
// Re-exported through the Worker bundle's `FilmRemoval` scope for the Worker's own modules that import nothing.
import {notRemoved,removalAware} from './film-removal-sql.js';

const SQL='SELECT film_id FROM film_removed WHERE film_id IN (SELECT value FROM json_each(?))';
const ABSENT=/no such table: (main\.)?film_removed\b/;

// -> the Set of those `ids` (`film.id`) that are removed; no statement for no id.
export async function removedFilmIds(env,ids){
 const db=database(env);
 if(!db||!ids.length)return new Set();
 try{return new Set((await many(db,SQL,[JSON.stringify(ids)])).map(row=>row.film_id));}
 catch(error){
  if(ABSENT.test(String(error?.message)+' '+String(error?.cause?.message)))return new Set();
  throw error;
 }
}

// ADR 0311 amendment 2: what the «Лимб» queue compares an unresolved record with. One statement driven by the removal view, so it grows with the removed Films only.
export const REMOVED_MATCH_SQL="SELECT f.original_title AS originalTitle,m.year AS year,m.runtime AS runtime,"
 +"(SELECT d.value FROM film_dimension d WHERE d.film_id=rm.film_id AND d.dimension='localization') AS title,"
 +"(SELECT json_group_array(a.value) FROM film_alias a WHERE a.film_id=rm.film_id AND a.kind IN ('title','alternative_ru','merged_title','owner_title')) AS aliases"
 +" FROM film_removed rm CROSS JOIN film f ON f.id=rm.film_id LEFT JOIN film_metadata m ON m.film_id=f.id";
// TMDB movie ids held by a removed Film; `tmdb_dead` is the id a Film held before TMDB removed it.
export const REMOVED_MOVIE_IDS_SQL="SELECT e.value AS tmdbId,rm.film_id AS filmId FROM film_removed rm CROSS JOIN film_external_id e ON e.film_id=rm.film_id AND e.scheme IN ('tmdb','tmdb_dead') WHERE e.value IN (SELECT value FROM json_each(?))";
// TMDB movie ids held by a Film that is in the catalogue.
export const LIVE_MOVIE_IDS_SQL="SELECT e.value AS tmdbId FROM film_external_id e WHERE e.scheme='tmdb' AND e.value IN (SELECT value FROM json_each(?)) AND e.trusted=1 AND e.conflicting=0 AND "+notRemoved('e.film_id');
async function removalRows(env,sql,params){
 const db=database(env);
 if(!db)return [];
 try{return await many(db,sql,params);}
 catch(error){
  if(ABSENT.test(String(error?.message)+' '+String(error?.cause?.message)))return [];
  throw error;
 }
}
export const removedFilmFacts=async env=>(await removalRows(env,REMOVED_MATCH_SQL,[])).map(row=>({titles:[row.title,row.originalTitle,...JSON.parse(row.aliases||'[]')].filter(Boolean),year:row.year??null,runtime:row.runtime??null}));
export const liveMovieIds=async(env,ids)=>new Set(ids.length?(await removalRows(env,LIVE_MOVIE_IDS_SQL,[JSON.stringify(ids)])).map(row=>String(row.tmdbId)):[]);
// -> Map of TMDB movie id to the removed `film.id`, for those of `ids` that are removed.
export async function removedMovieIds(env,ids){
 if(!ids.length)return new Map();
 return new Map((await removalRows(env,REMOVED_MOVIE_IDS_SQL,[JSON.stringify(ids)])).map(row=>[String(row.tmdbId),row.filmId]));
}

// Every way an Event names a removed Film: its `film.id`, the ids merged into it and its trusted claims. One statement driven by the removal view, so it reads nothing while no Film is removed.
export const REMOVED_REFERENCES_SQL="SELECT rm.film_id AS filmId,e.scheme AS scheme,e.value AS value FROM film_removed rm LEFT JOIN film_external_id e ON e.film_id=rm.film_id AND e.trusted=1 AND e.conflicting=0"
 +" UNION ALL SELECT r.from_id,NULL,NULL FROM film_removed rm CROSS JOIN film_redirect r ON r.to_film_id=rm.film_id";
// -> `(film, ...ids) => boolean`, or null while nothing is removed or the schema is absent. Throws when the view exists and cannot be asked (decision 12).
export async function removedReferences(env){
 const db=database(env);
 if(!db)return null;
 let rows;
 try{rows=await many(db,REMOVED_REFERENCES_SQL,[]);}
 catch(error){
  if(ABSENT.test(String(error?.message)+' '+String(error?.cause?.message)))return null;
  throw error;
 }
 if(!rows.length)return null;
 const films=new Set(),tmdb=new Set(),letterboxd=new Set();
 for(const row of rows){films.add(row.filmId);if(row.scheme==='tmdb')tmdb.add(String(row.value));else if(row.scheme==='letterboxd')letterboxd.add(String(row.value));}
 const named=id=>{
  if(typeof id!=='string')return false;
  const movie=/^tmdb[_:]([1-9]\d{0,11})$/.exec(id);
  return movie?tmdb.has(movie[1]):id.startsWith('film:')?films.has(id):letterboxd.has(id);
 };
 return (film,...ids)=>[film?.id,film?.filmId,...ids].some(named)||film?.tmdb!=null&&tmdb.has(String(film.tmdb));
}
// The film lists of an Event that is about to be written (ADR 0311: a removed Film gets no new Event). -> {lists, hidden: {name: how many were left out}}. No statement for empty lists.
// When the removals cannot be read the names are withheld and the counts stay: the Event is written once, and a name published now could not be taken back.
export async function withoutRemovedFilms(env,lists){
 const names=Object.keys(lists),kept={...lists},hidden=Object.fromEntries(names.map(name=>[name,0]));
 if(!names.some(name=>lists[name]?.length))return {lists:kept,hidden};
 let removed;
 try{removed=await removedReferences(env);}
 catch{return {lists:Object.fromEntries(names.map(name=>[name,[]])),hidden};}
 if(removed)for(const name of names){
  if(!Array.isArray(lists[name]))continue;
  kept[name]=lists[name].filter(film=>!removed(film));
  hidden[name]=lists[name].length-kept[name].length;
 }
 return {lists:kept,hidden};
}
// A Ratings Event without removed Films in its `details`; the block goes when nothing is left to tell.
export async function ratingsEventWithoutRemoved(env,event){
 const details=event?.details;
 if(!details||typeof details!=='object')return event;
 const groups=Object.fromEntries(['added','updated','rated','resolved'].filter(name=>Array.isArray(details[name])).map(name=>[name,details[name]]));
 const {lists}=await withoutRemovedFilms(env,groups);
 if(Object.keys(groups).every(name=>lists[name].length===groups[name].length))return event;
 const next={...details};
 for(const name of Object.keys(groups))if(lists[name].length)next[name]=lists[name];else delete next[name];
 const {details:_,...rest}=event;
 return Object.keys(next).length?{...rest,details:next}:rest;
}

// The list «Убранные» (decision 14): each removed Film with what it holds now, read at the time of the request. Newest removal first. Empty while the schema is absent.
export const REMOVED_LIST_SQL="SELECT rm.film_id AS filmId,rm.removed_at AS removedAt,f.original_title AS originalTitle,m.year AS year,"
 +"EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=rm.film_id) AS watchlist,"
 +"(SELECT p.value FROM personal_fact p WHERE p.film_id=rm.film_id AND p.kind='rating' AND p.value IS NOT NULL) AS rating,"
 +"EXISTS (SELECT 1 FROM personal_fact x WHERE x.film_id=rm.film_id AND ((x.kind='watched' AND CAST(x.value AS INTEGER)=1) OR (x.kind='rating' AND x.value IS NOT NULL))) AS watched"
 +" FROM film_removed rm CROSS JOIN film f ON f.id=rm.film_id LEFT JOIN film_metadata m ON m.film_id=f.id ORDER BY rm.removed_at DESC,rm.film_id";
export async function listRemovedFilms(env){
 const db=database(env);
 if(!db)return [];
 let rows;
 try{rows=await many(db,REMOVED_LIST_SQL,[]);}
 catch(error){
  if(ABSENT.test(String(error?.message)+' '+String(error?.cause?.message)))return [];
  throw error;
 }
 return rows.map(row=>({filmId:row.filmId,removedAt:row.removedAt,originalTitle:row.originalTitle??null,year:row.year??null,watchlist:Boolean(row.watchlist),rating:row.rating==null?null:Number(row.rating),watched:Boolean(row.watched)}));
}
