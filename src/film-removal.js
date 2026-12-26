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
