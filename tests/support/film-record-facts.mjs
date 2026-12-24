// What the Ratings film record knows about one alias (a lid, or `tmdb_<id>`): its mark and rating, or null when no record carries that link.
// Test-only SQL over the pre-flip documents. It takes the place of the retired `ratings_view` projection (AIR-1039), which held the same answer per alias.
const document = (db, key) => {
  const parts = db.sql(`SELECT body FROM ratings_document WHERE key='${key}' ORDER BY part`);
  return parts.length ? JSON.parse(parts.map(row => row.body).join('')) : null;
};
export function recordFacts(db, id) {
  const tmdb = id.startsWith('tmdb_') ? id.slice(5) : null;
  const key = document(db, 'letterboxd/facts/links.json')?.[tmdb ? 'tmdb:' + tmdb : 'letterboxd:' + id];
  const record = key ? document(db, 'letterboxd/facts/films/' + key + '.json') : null;
  if (!record || (tmdb ? String(record.links?.tmdb) !== tmdb : record.links?.letterboxd !== id)) return null;
  return {watched: record.watched?.value === true ? 1 : record.watched ? 0 : null, actual_rating: record.rating?.value ?? null};
}
