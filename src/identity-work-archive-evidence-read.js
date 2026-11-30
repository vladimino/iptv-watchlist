// AIR-623. Inert read for one inventory page of rated-archive candidates. Nothing in the Worker imports this module.
// One asserts statement, one scoped-withdrawal statement, one redirect chain, one trusted-movie statement.
// Each uses json_each, so the bind count does not grow with the ids. A candidate past the per-code row cap is unreadable on its own.
// The other codes on the page stay readable. A failed read is unreadable. It is not "no evidence".

import {database, many} from './film-person-authority.js';
import {archiveEvidenceDisposition} from './domain/identity-work-archive-evidence.js';

// The identity-work route serves at most 25 rows. This reader decides that page, not the whole archive.
export const PAGE_CODES = 25;
// One more than this comes back as a sentinel. The candidate is unreadable; the page is not.
export const CODE_ROW_CAP = 100;
const HOPS = 8;
const HEX64 = /^[0-9a-f]{64}$/;

const ASSERTED = `WITH raw AS (
 SELECT evidence_key, film_id, relation, subject_kind, subject_value, object_kind, object_value, polarity, route, method, source_scope, origin, scope_evidence_key, source_order,
  CASE
   WHEN subject_kind='letterboxd_short_code' AND subject_value IN (SELECT value FROM json_each(?)) THEN subject_value
   WHEN object_kind='letterboxd_short_code' AND object_value IN (SELECT value FROM json_each(?)) THEN object_value
  END AS code
 FROM film_identity_evidence
 WHERE source_scope=? AND route='letterboxd_rated_archive' AND relation='same_work' AND method='page_check' AND polarity='asserts'
)
SELECT * FROM (
 SELECT raw.*, ROW_NUMBER() OVER (PARTITION BY code ORDER BY evidence_key) AS n FROM raw WHERE code IS NOT NULL
) WHERE n<=${CODE_ROW_CAP + 1}`;

const WITHDRAWALS = `WITH raw AS (
 SELECT evidence_key, film_id, relation, subject_kind, subject_value, object_kind, object_value, polarity, route, method, source_scope, origin, scope_evidence_key, source_order
 FROM film_identity_evidence
 WHERE polarity='refutes' AND scope_evidence_key IN (SELECT value FROM json_each(?))
)
SELECT * FROM (
 SELECT raw.*, ROW_NUMBER() OVER (PARTITION BY scope_evidence_key ORDER BY evidence_key) AS n FROM raw
) WHERE n<=${CODE_ROW_CAP + 1}`;

export const REDIRECT_SQL = 'WITH RECURSIVE seed(origin) AS (SELECT value FROM json_each(?)), chain(origin, cur, hops) AS (SELECT origin, origin, 0 FROM seed UNION ALL SELECT c.origin, r.to_film_id, c.hops+1 FROM chain c JOIN film_redirect r ON r.from_id=c.cur WHERE c.hops<' + HOPS + ') SELECT s.origin AS origin, c.cur AS cur, c.hops AS hops, EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.cur) AS open, EXISTS (SELECT 1 FROM film f WHERE f.id=c.cur) AS present FROM seed s JOIN chain c ON c.origin=s.origin';

export const MOVIE_SQL = "SELECT film_id, value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND film_id IN (SELECT value FROM json_each(?))";

const unreadable = reason => ({status: 'unreadable', reason, negative: false});

export async function readArchiveEvidence(env, archive, {codes, filmIds} = {}) {
  if (!HEX64.test(archive || '')) return unreadable('archive');
  if (!Array.isArray(codes) || codes.length < 1 || codes.length > PAGE_CODES) return unreadable('page');
  const db = database(env);
  if (!db) return unreadable('database');
  const wanted = JSON.stringify([...new Set(codes)]);
  let asserted;
  try {
    asserted = await many(db, ASSERTED, [wanted, wanted, archive]);
  } catch {
    return unreadable('evidence_read');
  }
  if (!Array.isArray(asserted)) return unreadable('evidence_read');
  const overflow = new Set();
  const rows = [];
  for (const row of asserted) {
    if (Number(row.n) > CODE_ROW_CAP) {overflow.add(row.code); continue;}
    rows.push(present(row));
  }
  const kept = rows.filter(row => !overflow.has(shortOf(row)));
  let withdrawals = [];
  const keys = kept.map(row => row.evidenceKey);
  try {
    if (keys.length) {
      const found = await many(db, WITHDRAWALS, [JSON.stringify(keys)]);
      if (!Array.isArray(found)) return unreadable('evidence_read');
      for (const row of found) {
        if (Number(row.n) > CODE_ROW_CAP) overflow.add(shortOf(kept.find(item => item.evidenceKey === row.scope_evidence_key) || {}));
        else withdrawals.push(present(row));
      }
    }
  } catch {
    return unreadable('evidence_read');
  }
  const readable = kept.filter(row => !overflow.has(shortOf(row)));
  const ids = [...new Set([...readable.map(row => row.filmId), ...(Array.isArray(filmIds) ? filmIds : [])].filter(id => typeof id === 'string' && id))];
  let resolved;
  try {
    resolved = await resolveFilms(db, ids);
  } catch {
    return unreadable('redirect_read');
  }
  return {status: 'read', archive, rows: [...readable, ...withdrawals.filter(row => readable.some(item => item.evidenceKey === row.scopeEvidenceKey))], resolved, unreadableCodes: overflow};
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

function shortOf(row) {
  if (!row) return '';
  if (row.subjectKind === 'letterboxd_short_code') return String(row.subjectValue);
  if (row.objectKind === 'letterboxd_short_code') return String(row.objectValue);
  if (row.subject_kind === 'letterboxd_short_code') return String(row.subject_value);
  if (row.object_kind === 'letterboxd_short_code') return String(row.object_value);
  return row.code || '';
}

function present(row) {
  return {
    evidenceKey: row.evidence_key, filmId: row.film_id, relation: row.relation, subjectKind: row.subject_kind, subjectValue: row.subject_value,
    objectKind: row.object_kind, objectValue: row.object_value, polarity: row.polarity, route: row.route, method: row.method,
    sourceScope: row.source_scope, origin: row.origin, scopeEvidenceKey: row.scope_evidence_key, sourceOrder: row.source_order == null ? null : Number(row.source_order),
  };
}

// The map this returns is the one the read produced, including the admission film id.
export function verdictFromRead(read, {code, admission} = {}) {
  const archive = read && read.archive;
  if (!read || read.status !== 'read') return archiveEvidenceDisposition({admission, evidence: 'unreadable', archive, code, resolved: new Map()});
  if (read.unreadableCodes && read.unreadableCodes.has(code)) return archiveEvidenceDisposition({admission, evidence: 'unreadable', archive, code, resolved: read.resolved});
  return archiveEvidenceDisposition({admission, evidence: read.rows, archive, code, resolved: read.resolved});
}
