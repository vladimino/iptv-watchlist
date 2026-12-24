// What Personal holds about one alias (a lid, or `tmdb_<id>`): its mark and rating, or null when it holds neither.
// Test-only SQL over the Stage A rows. An alias with a claimed Film answers that Film's `personal_fact` rows; a lid whose evidence no Film carries answers its
// pending source observations; a TMDB id answers Film facts only.
export function recordFacts(db, id) {
  const tmdb = id.startsWith('tmdb_') ? id.slice(5) : null;
  const [scheme, value] = tmdb ? ['tmdb', tmdb] : ['letterboxd', id];
  const claim = db.sql(`SELECT film_id FROM film_external_id WHERE scheme='${scheme}' AND value='${value}' AND trusted=1`)[0];
  let rows = claim ? db.sql(`SELECT kind, value FROM personal_fact WHERE film_id='${claim.film_id}'`) : [];
  // A lid's evidence that no Film's facts carry yet stays a pending source observation, claimed Film or not.
  if (!rows.length && !tmdb) rows = db.sql(`SELECT kind, value FROM personal_source_observation WHERE claimed_scheme='letterboxd' AND claimed_value='${id}' AND status='pending' ORDER BY observed_at`);
  if (!rows.length) return null;
  const held = Object.fromEntries(rows.map(row => [row.kind, row.value]));
  return {watched: held.watched === undefined ? null : held.watched, actual_rating: held.rating ?? null};
}
