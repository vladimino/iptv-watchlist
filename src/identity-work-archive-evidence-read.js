// AIR-623. Inert read of the short codes the caller is deciding. Nothing in the Worker imports this module.
// Live page-check asserts are read to completion, in keyset pages. Reconstruction is a separate existence check and never
// crowds out a live row. A scoped refutes is an existence check: a page check has no source_order, so any such refutes
// leaves that asserts unresolved. Lists use json_each. A failed read is unreadable. It is not "no evidence".

import {database, many} from './film-person-authority.js';
import {archiveEvidenceDisposition} from './domain/identity-work-archive-evidence.js';

const ROUND = 100;
const HOPS = 8;
const HEX64 = /^[0-9a-f]{64}$/;

const LIVE = `SELECT evidence_key, film_id, relation, subject_kind, subject_value, object_kind, object_value, polarity, route, method, source_scope, origin, scope_evidence_key, source_order
FROM film_identity_evidence
WHERE source_scope=? AND origin='live' AND route='letterboxd_rated_archive' AND relation='same_work' AND method='page_check' AND polarity='asserts' AND evidence_key>?
AND ((subject_kind='letterboxd_short_code' AND subject_value IN (SELECT value FROM json_each(?)))
 OR (object_kind='letterboxd_short_code' AND object_value IN (SELECT value FROM json_each(?))))
ORDER BY evidence_key LIMIT ${ROUND}`;

const RECONSTRUCTED = `SELECT DISTINCT CASE
 WHEN subject_kind='letterboxd_short_code' THEN subject_value
 WHEN object_kind='letterboxd_short_code' THEN object_value
 END AS code
FROM film_identity_evidence
WHERE source_scope=? AND origin='reconstruction' AND route='letterboxd_rated_archive' AND relation='same_work' AND method='page_check' AND polarity='asserts'
AND ((subject_kind='letterboxd_short_code' AND subject_value IN (SELECT value FROM json_each(?)))
 OR (object_kind='letterboxd_short_code' AND object_value IN (SELECT value FROM json_each(?))))`;

const WITHDRAWN_KEYS = `SELECT DISTINCT scope_evidence_key AS evidence_key FROM film_identity_evidence
WHERE polarity='refutes' AND scope_evidence_key IN (SELECT value FROM json_each(?))`;

export const REDIRECT_SQL = 'WITH RECURSIVE seed(origin) AS (SELECT value FROM json_each(?)), chain(origin, cur, hops) AS (SELECT origin, origin, 0 FROM seed UNION ALL SELECT c.origin, r.to_film_id, c.hops+1 FROM chain c JOIN film_redirect r ON r.from_id=c.cur WHERE c.hops<' + HOPS + ') SELECT s.origin AS origin, c.cur AS cur, c.hops AS hops, EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.cur) AS open, EXISTS (SELECT 1 FROM film f WHERE f.id=c.cur) AS present FROM seed s JOIN chain c ON c.origin=s.origin';

export const MOVIE_SQL = "SELECT film_id, value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND film_id IN (SELECT value FROM json_each(?))";

const unreadable = reason => ({status: 'unreadable', reason, negative: false});

export async function readArchiveEvidence(env, archive, {codes, filmIds} = {}) {
  if (!HEX64.test(archive || '')) return unreadable('archive');
  if (!Array.isArray(codes) || codes.length < 1) return unreadable('page');
  const db = database(env);
  if (!db) return unreadable('database');
  const codeSet = new Set(codes);
  const wanted = JSON.stringify([...codeSet]);
  let rows;
  let reconstructed;
  try {
    rows = [];
    let after = '';
    for (;;) {
      const page = await many(db, LIVE, [archive, after, wanted, wanted]);
      if (!Array.isArray(page)) return unreadable('evidence_read');
      for (const row of page) rows.push(present(row));
      if (page.length < ROUND) break;
      const next = page[page.length - 1].evidence_key;
      if (!next || next === after) return unreadable('evidence_read');
      after = next;
    }
    const marks = await many(db, RECONSTRUCTED, [archive, wanted, wanted]);
    if (!Array.isArray(marks)) return unreadable('evidence_read');
    reconstructed = new Set(marks.map(row => row.code).filter(code => codeSet.has(code)));
  } catch {
    return unreadable('evidence_read');
  }
  const keys = rows.map(row => row.evidenceKey);
  const withdrawn = new Set();
  try {
    if (keys.length) {
      const found = await many(db, WITHDRAWN_KEYS, [JSON.stringify(keys)]);
      if (!Array.isArray(found)) return unreadable('evidence_read');
      for (const row of found) if (row.evidence_key) withdrawn.add(row.evidence_key);
    }
  } catch {
    return unreadable('evidence_read');
  }
  const refutes = [...withdrawn].map(key => ({polarity: 'refutes', scopeEvidenceKey: key, sourceOrder: null}));
  const ids = [...new Set([...rows.map(row => row.filmId), ...(Array.isArray(filmIds) ? filmIds : [])].filter(id => typeof id === 'string' && id))];
  let resolved;
  try {
    resolved = await resolveFilms(db, ids);
  } catch {
    return unreadable('redirect_read');
  }
  return {status: 'read', archive, codes: codeSet, rows: [...rows, ...refutes], reconstructed, resolved};
}

async function resolveFilms(db, ids) {
  const resolved = new Map();
  if (!ids.length) return resolved;
  const chains = await many(db, REDIRECT_SQL, [JSON.stringify(ids)]);
  const ends = new Map();
  for (const row of chains || []) {
    const previous = ends.get(row.origin);
    if (!previous || Number(row.hops) > Number(previous.hops)) ends.set(row.origin, row);
  }
  const survivors = [];
  for (const id of ids) {
    const end = ends.get(id);
    if (!end || end.open) resolved.set(id, {status: 'unreadable'});
    else if (!end.present) resolved.set(id, {status: 'none'});
    else {resolved.set(id, {status: 'pending', filmId: end.cur}); survivors.push(end.cur);}
  }
  const unique = [...new Set(survivors)];
  const movies = unique.length ? await many(db, MOVIE_SQL, [JSON.stringify(unique)]) : [];
  const byFilm = new Map();
  for (const row of movies || []) {
    const list = byFilm.get(row.film_id) || [];
    list.push(String(row.value));
    byFilm.set(row.film_id, list);
  }
  for (const [id, value] of resolved) {
    if (value.status !== 'pending') continue;
    const distinct = [...new Set(byFilm.get(value.filmId) || [])];
    resolved.set(id, distinct.length === 1 ? {status: 'film', filmId: value.filmId, tmdb: distinct[0]} : {status: 'none'});
  }
  return resolved;
}

function present(row) {
  return {
    evidenceKey: row.evidence_key, filmId: row.film_id, relation: row.relation, subjectKind: row.subject_kind, subjectValue: row.subject_value,
    objectKind: row.object_kind, objectValue: row.object_value, polarity: row.polarity, route: row.route, method: row.method,
    sourceScope: row.source_scope, origin: row.origin, scopeEvidenceKey: row.scope_evidence_key, sourceOrder: row.source_order == null ? null : Number(row.source_order),
  };
}

// A code that was not in this read is unreadable. It is not "no evidence".
export function verdictFromRead(read, {code, admission} = {}) {
  const archive = read && read.archive;
  const resolved = read && read.resolved instanceof Map ? read.resolved : new Map();
  if (!read || read.status !== 'read' || !(read.codes instanceof Set) || !read.codes.has(code)) return archiveEvidenceDisposition({admission, evidence: 'unreadable', archive, code, resolved});
  const evidence = read.reconstructed && read.reconstructed.has(code)
    ? [...read.rows, {origin: 'reconstruction', route: 'letterboxd_rated_archive', sourceScope: archive, subjectKind: 'letterboxd_short_code', subjectValue: code}]
    : read.rows;
  return archiveEvidenceDisposition({admission, evidence, archive, code, resolved});
}
