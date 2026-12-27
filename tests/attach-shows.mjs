// AIR-1155: Finds and the coverage counts read show rows by `film.id`. A fixture that writes show rows under storage keys `tmdb_<n>` only is completed here, the set-wise twin of what the publisher and
// Discovery write with a row: a Film for the movie id (the one holding the trusted claim, else a `film:auto:<n>` one), the typed reference and `canonical_film_id`.
const MOVIE="s.film_id GLOB 'tmdb_[1-9]*' AND s.canonical_film_id IS NULL";
const OWNER="(SELECT e.film_id FROM film_external_id e WHERE e.scheme='tmdb' AND e.value=substr(s.film_id,6) AND e.trusted=1 AND e.conflicting=0)";
const film=select=>"INSERT OR IGNORE INTO film (id,contract_version,updated_at) "+select;
export const ATTACH_SHOWS_SQL=[
 "INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) SELECT DISTINCT 'film:auto:'||substr(s.film_id,6),'tmdb',substr(s.film_id,6),1,0 FROM published_epg_show s WHERE "+MOVIE+' AND '+OWNER+' IS NULL',
 film("SELECT DISTINCT "+OWNER+",1,'2026-01-01T00:00:00.000Z' FROM published_epg_show s WHERE "+MOVIE),
 'UPDATE published_epg_show AS s SET source_tmdb=substr(s.film_id,6),canonical_film_id='+OWNER+' WHERE '+MOVIE+' AND '+OWNER+' IS NOT NULL',
].join(';')+';';
const DETACH_SQL=["UPDATE published_epg_show SET canonical_film_id=NULL,source_tmdb=NULL WHERE canonical_film_id GLOB 'film:auto:*'","DELETE FROM film_external_id WHERE film_id GLOB 'film:auto:*'","DELETE FROM film WHERE id GLOB 'film:auto:*'"].join(';')+';';
// The reader also needs the Film/Person authority served, as production has it.
const R2="(SELECT mode FROM film_person_authority WHERE id=1)='r2'";
export const FILM_PERSON_OPEN_SQL=["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1 AND "+R2,"UPDATE film_person_baseline SET state='verified' WHERE id=1 AND "+R2,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1 AND mode='r2'","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1 AND mode='prepared'"].join(';')+';';
// `sql(file,text)` that keeps the rows attached: after show rows are written, and again around claims the fixture writes itself (its own Film then takes the rows).
export const attaching=sql=>(file,text)=>{
 const claims=/INSERT (OR IGNORE )?INTO film_external_id/.test(text),shows=/INSERT (OR IGNORE )?INTO published_epg_show/.test(text);
 if(claims)sql(file,DETACH_SQL);
 const result=sql(file,text);
 if(claims||shows)sql(file,FILM_PERSON_OPEN_SQL+ATTACH_SHOWS_SQL);
 return result;
};
