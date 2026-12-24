// A canonical Film and its trusted external claims, for flipped-stage worlds: a Personal fact exists only for a Film the claims name (ADR 0246). Test-only SQL.
const AT='2026-11-25T10:00:00.000Z';
export const filmClaimsSql=(filmId,{lid=null,tmdb=null}={})=>"INSERT OR IGNORE INTO film (id,contract_version,updated_at) VALUES ('"+filmId+"',1,'"+AT+"');"
 +[['letterboxd',lid],['tmdb',tmdb]].filter(([,value])=>value!=null).map(([scheme,value])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('"+filmId+"','"+scheme+"','"+value+"',1,0);").join('');
