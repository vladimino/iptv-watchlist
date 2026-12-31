// The status words and the SQL reading of `film_release`, shared by `film-release.js` and prediction selection. No imports: a Worker bundle scope takes this text itself (scripts/bundle-scope.mjs).
export const RELEASED_STATUSES=Object.freeze({tmdb_movie:new Set(['Released']),tmdb_tv:new Set(['Returning Series','Ended'])});
export const PRE_RELEASE_STATUSES=new Set(['Rumored','Planned','In Production','Post Production','Pilot']);
// Stored facts (alias `r`) count only while the Film still holds the id they came from.
export const HELD_RELEASE_SQL="EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=r.film_id AND e.scheme=CASE r.source WHEN 'tmdb_tv' THEN 'tmdb_tv' ELSE 'tmdb' END AND e.value=r.source_id AND e.trusted=1 AND e.conflicting=0)";

// `releaseState` as an SQL condition on the Film `film` (a column): true while the Film is not released. Without a usable date or status (no row, facts of an id the Film no longer holds, or another status) only a
// metadata year after the current one says so, so missing facts never hold back a Film of this year or earlier. `today` is the Europe/Madrid day.
export function unreleasedSql(film,today){
 if(!/^[a-z]+\.[a-z_]+$/.test(film)||!/^\d{4}-\d{2}-\d{2}$/.test(today))throw new Error('film_release_condition_shape');
 const list=values=>[...values].map(value=>"'"+value+"'").join(',');
 return `COALESCE((SELECT CASE WHEN r.release_date IS NOT NULL THEN r.release_date>'${today}' WHEN r.release_status IN (${list(Object.values(RELEASED_STATUSES).flatMap(set=>[...set]))}) THEN 0 WHEN r.release_status IN (${list(PRE_RELEASE_STATUSES)}) THEN 1 END FROM film_release r WHERE r.film_id=${film} AND ${HELD_RELEASE_SQL}),
 (SELECT CAST(y.year AS INTEGER)>${today.slice(0,4)} FROM film_metadata y WHERE y.film_id=${film}),0)=1`;
}
