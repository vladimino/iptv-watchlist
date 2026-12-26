// AIR-1195 / ADR 0311: which Films the owner removed from the catalogue (the view `film_removed`, migration 0113). Read only.
// The one statement the readers share. While the schema is absent the answer is empty and every caller behaves as before (decision 12);
// once the view exists, a read that cannot ask it throws, so a removed Film is never shown as if it were not removed.
import {database,many} from './film-person-authority.js';

const SQL='SELECT film_id FROM film_removed';
const ABSENT=/no such table: (main\.)?film_removed\b/;

// -> Set of the removed `film.id`. Owner rows are few, so the whole set is read by one statement.
export async function removedFilmIds(env){
 const db=database(env);
 if(!db)return new Set();
 try{return new Set((await many(db,SQL)).map(row=>row.film_id));}
 catch(error){
  if(ABSENT.test(String(error?.message)+' '+String(error?.cause?.message)))return new Set();
  throw error;
 }
}
