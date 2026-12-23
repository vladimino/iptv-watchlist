// AIR-1039: the Finds page reads consumed facts only from the Stage A relational rows. SQL text for fixtures: the open flip, and a watched Film.
const AT='2026-12-20T00:00:00.000Z';
export const STAGE_A_OPEN_SQL="INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'"+AT+"');";
const hex=text=>Buffer.from(text).toString('hex').padEnd(64,'0').slice(-64);
export const watchedFactSql=filmId=>"INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('"+filmId+"','watched',1,'"+AT+"','owner','"+filmId+"','"+hex(filmId)+"',1,'"+AT+"');";
// A watched Film that owns the TMDB movie of a `tmdb_<n>` show.
export const watchedMovieSql=tmdb=>"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:"+tmdb+"',1,'"+AT+"');"
 +"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:"+tmdb+"','tmdb','"+tmdb+"',1,0);"
 +watchedFactSql('film:tmdb:'+tmdb);
// The rating and watched rows of a Film the Personal consumers read.
export const ratedFactSql=(filmId,rating)=>watchedFactSql(filmId)
 +"INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('"+filmId+"','rating',"+rating+",'"+AT+"','owner','"+filmId+"','"+hex('r'+filmId)+"',1,'"+AT+"');";
// Production cannot flip Stage A without sealed Watchlist listing evidence: the pointer's version, at the flip generation.
export const LISTING_SEALED_SQL="INSERT OR REPLACE INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) SELECT 1,'sealed',1,version,'"+AT+"' FROM watchlist_current WHERE id=1;";
