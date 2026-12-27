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
