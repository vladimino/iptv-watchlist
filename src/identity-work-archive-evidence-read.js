// AIR-623. Inert read of one archive's rated-archive page-check rows. Nothing in the Worker imports this module.
// Three statements at most: the scoped ledger index, one redirect chain for the ids on that page, one trusted-movie read.
// A failed or oversized read is unreadable. It is not "no evidence".

import {database, many} from './film-person-authority.js';

export const EVIDENCE_CAP = 200;
const HOPS = 8;
const HEX64 = /^[0-9a-f]{64}$/;

export const EVIDENCE_SQL = 'SELECT evidence_key, film_id, relation, subject_kind, subject_value, object_kind, object_value, polarity, route, method, source_scope, origin, scope_evidence_key, source_order FROM film_identity_evidence WHERE source_scope=? AND route=? AND relation=? AND method=? AND polarity IN (?,?) LIMIT ' + (EVIDENCE_CAP + 1);

// One chain for every film id on the page. The longest hop that is not itself redirected is the survivor; a chain still open at the hop limit is unreadable.
export const REDIRECT_SQL = 'WITH RECURSIVE seed(origin) AS (SELECT value FROM json_each(?)), chain(origin, cur, hops) AS (SELECT origin, origin, 0 FROM seed UNION ALL SELECT c.origin, r.to_film_id, c.hops+1 FROM chain c JOIN film_redirect r ON r.from_id=c.cur WHERE c.hops<' + HOPS + ') SELECT s.origin AS origin, c.cur AS cur, c.hops AS hops, EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.cur) AS open FROM seed s JOIN chain c ON c.origin=s.origin';

export function movieSql(count) {
  return "SELECT film_id, value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND film_id IN (" + new Array(count).fill('?').join(',') + ')';
}

const unreadable = reason => ({status: 'unreadable', reason, negative: false});

export async function readArchiveEvidence(env, archive) {
  if (!HEX64.test(archive || '')) return unreadable('archive');
  const db = database(env);
  if (!db) return unreadable('database');
  let rows;
  try {
    rows = await many(db, EVIDENCE_SQL, [archive, 'letterboxd_rated_archive', 'same_work', 'page_check', 'asserts', 'refutes']);
  } catch {
    return unreadable('evidence_read');
  }
  if (!Array.isArray(rows)) return unreadable('evidence_read');
  if (rows.length > EVIDENCE_CAP) return unreadable('bounded');
  const ids = [...new Set(rows.map(row => row.film_id).filter(id => typeof id === 'string' && id))];
  const resolved = new Map();
  if (!ids.length) return {status: 'read', rows: rows.map(present), resolved};
  let chains;
  let movies;
  try {
    chains = await many(db, REDIRECT_SQL, [JSON.stringify(ids)]);
    const ends = new Map();
    for (const row of chains || []) {
      const previous = ends.get(row.origin);
      if (!previous || row.hops > previous.hops) ends.set(row.origin, row);
    }
    const survivors = [];
    for (const id of ids) {
      const end = ends.get(id);
      if (!end || end.open) resolved.set(id, {status: 'unreadable'});
      else {resolved.set(id, {status: 'pending', filmId: end.cur}); survivors.push(end.cur);}
    }
    const unique = [...new Set(survivors)];
    movies = unique.length ? await many(db, movieSql(unique.length), unique) : [];
  } catch {
    return unreadable('redirect_read');
  }
  const byFilm = new Map();
  for (const row of movies || []) {
    const list = byFilm.get(row.film_id) || [];
    list.push(String(row.value));
    byFilm.set(row.film_id, list);
  }
  for (const [id, value] of resolved) {
    if (value.status !== 'pending') continue;
    const found = byFilm.get(value.filmId) || [];
    const distinct = [...new Set(found)];
    resolved.set(id, distinct.length === 1 ? {status: 'film', filmId: value.filmId, tmdb: distinct[0]} : {status: 'none'});
  }
  return {status: 'read', rows: rows.map(present), resolved};
}

function present(row) {
  return {
    evidenceKey: row.evidence_key, filmId: row.film_id, relation: row.relation, subjectKind: row.subject_kind, subjectValue: row.subject_value,
    objectKind: row.object_kind, objectValue: row.object_value, polarity: row.polarity, route: row.route, method: row.method,
    sourceScope: row.source_scope, origin: row.origin, scopeEvidenceKey: row.scope_evidence_key, sourceOrder: row.source_order == null ? null : Number(row.source_order),
  };
}
