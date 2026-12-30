// AIR-1302: the one notion of the TMDB movie ids a Film has left. Two stored shapes: the untrusted `tmdb_dead` row of a replaced id (ADR 0305) and a doubtful `tmdb` claim the owner's ledger
// retires (ADR 0057, a Film now on TV). Rows stored under such an id (`tmdb_<n>`, `tmdb:<n>`) are still this Film's history. A former id is never a claim, and a bare one names no Film except
// for the page address of a replaced movie id (ADR 0305 decision 6; ADR 0327 keeps a TV successor out).
const isOwn=row=>Number(row.trusted)===1&&Number(row.conflicting)===0;

// The former movie ids among ONE Film's claim rows. `isRetired(claim)` is the caller's reading of the retirement ledger. A trusted retired claim is not history (it still names the Film's movie id).
export function formerMovieIds(claims,isRetired){
 return [...new Set((claims||[]).filter(claim=>claim.scheme==='tmdb_dead'||claim.scheme==='tmdb'&&!isOwn(claim)&&isRetired(claim)).map(claim=>String(claim.value)))].sort();
}

// The former ids no OTHER Film claims, live or former: rows under a contested id are never attached. `byFilm` is Map filmId -> former ids, `read(sql,params)` answers rows.
// No statement when no Film has a former id, else one (an index seek per id on film_external_id_by_scheme_value).
export const RIVAL_CLAIMS_SQL="SELECT film_id,value FROM film_external_id WHERE scheme IN ('tmdb','tmdb_dead') AND value IN (SELECT value FROM json_each(?))";
export async function uncontestedFormerMovieIds(read,byFilm){
 const wanted=[...new Set([...byFilm.values()].flat())];
 const rows=wanted.length?await read(RIVAL_CLAIMS_SQL,[JSON.stringify(wanted)]):[];
 return new Map([...byFilm].map(([filmId,ids])=>[filmId,ids.filter(id=>!rows.some(row=>String(row.value)===id&&row.film_id!==filmId))]));
}

// ADR 0305 decision 6: the trusted successor of a replaced movie id, or null. Exactly one Film keeps the id as `tmdb_dead`, and it holds a trusted movie id (a TV successor has none).
// The caller has proven that no `tmdb` claim names the id. One statement.
export const SUCCESSOR_SQL="SELECT e.value AS value FROM film_external_id d LEFT JOIN film_external_id e ON e.film_id=d.film_id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 WHERE d.scheme='tmdb_dead' AND d.value=? LIMIT 2";
export async function replacedMovieSuccessor(read,movieId){
 const rows=await read(SUCCESSOR_SQL,[movieId]);
 return rows.length===1&&rows[0].value!=null?String(rows[0].value):null;
}
