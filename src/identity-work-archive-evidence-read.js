// AIR-623. Inert read of the short codes the caller is deciding. Nothing in the Worker imports this module.
// Live page-check asserts are read to completion, in keyset pages. Reconstruction is a separate existence check and never
// crowds out a live row. A scoped refutes is an existence check: a page check has no source_order, so any such refutes
// leaves that asserts unresolved. Lists use json_each. A failed read is unreadable. It is not "no evidence".

import {database, many} from './film-person-authority.js';
import {applyVerifiedVerdict, archiveEvidenceDisposition} from './domain/identity-work-archive-evidence.js';
import {admissionProof, compareCodes, filterRows} from './domain/identity-work-inventory.js';

export const LIVE_PAGE = 100;
// One statement carries at most this many list values, and the JSON of that list stays under PAYLOAD_MAX bytes.
export const LIST_CHUNK = 50;
export const PAYLOAD_MAX = 32 * 1024;
// One request budget for the whole read, not only a per-statement bound. Cloudflare allows 1000 D1 queries per Worker
// invocation (Workers Paid, https://developers.cloudflare.com/d1/platform/limits/). The read gets that limit minus a reserve
// for what the same request already reads (Limbo lanes, admission proof, registry). Exhausting it is `unreadable`, never "no evidence".
export const D1_QUERIES_PER_INVOCATION = 1000;
export const ROUTE_QUERY_RESERVE = 200;
export const REQUEST_BUDGET = {queries: D1_QUERIES_PER_INVOCATION - ROUTE_QUERY_RESERVE};
// A list element is a short code or a Film id. Longer than this is not one, so it is refused before it can reach a statement:
// 50 elements of at most this size always stay under PAYLOAD_MAX, which is what keeps the bound by construction.
export const ELEMENT_MAX_BYTES = 256;
// The group of codes one continuation step reads.
export const GROUP_CODES = LIST_CHUNK;
const HOPS = 8;
const HEX64 = /^[0-9a-f]{64}$/;

const LIVE = `SELECT evidence_key, film_id, relation, subject_kind, subject_value, object_kind, object_value, polarity, route, method, source_scope, origin, scope_evidence_key, source_order
FROM film_identity_evidence
WHERE source_scope=? AND origin='live' AND route='letterboxd_rated_archive' AND relation='same_work' AND method='page_check' AND polarity='asserts' AND evidence_key>?
AND ((subject_kind='letterboxd_short_code' AND subject_value IN (SELECT value FROM json_each(?)))
 OR (object_kind='letterboxd_short_code' AND object_value IN (SELECT value FROM json_each(?))))
ORDER BY evidence_key LIMIT ${LIVE_PAGE}`;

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

// An unreadable read keeps the reason and what was spent, so a caller can report degraded coverage instead of losing it.
const unreadable = (reason, stats = null, budget = null) => ({status: 'unreadable', reason, negative: false, stats, budget});
const encoder = new TextEncoder();
const bytesOf = value => encoder.encode(value).length;

function chunks(values) {
  const out = [];
  let batch = [];
  let bytes = 2;
  for (const value of values) {
    const extra = bytesOf(JSON.stringify(value)) + (batch.length ? 1 : 0);
    if (batch.length && (batch.length >= LIST_CHUNK || bytes + extra > PAYLOAD_MAX)) {
      out.push(batch);
      batch = [];
      bytes = 2;
    }
    batch.push(value);
    bytes += extra;
  }
  if (batch.length) out.push(batch);
  return out;
}

const shortOf = row => row.subjectKind === 'letterboxd_short_code' ? String(row.subjectValue) : row.objectKind === 'letterboxd_short_code' ? String(row.objectValue) : '';

export async function readArchiveEvidence(env, archive, {codes, filmIds, budget = REQUEST_BUDGET} = {}) {
  if (!HEX64.test(archive || '')) return unreadable('archive');
  if (!Array.isArray(codes) || codes.length < 1) return unreadable('page');
  const db = database(env);
  if (!db) return unreadable('database');
  if (!budget || !Number.isInteger(budget.queries) || budget.queries < 1) return unreadable('budget_invalid');
  // The caller asks for a budget; it never gets more than the provider allowance minus the route reserve.
  const allowance = Math.min(budget.queries, REQUEST_BUDGET.queries);
  budget = {queries: allowance};
  const validValue = value => typeof value === 'string' && value.length > 0 && bytesOf(value) <= ELEMENT_MAX_BYTES;
  const invalid = new Set(codes.filter(code => !validValue(code)));
  const codeSet = new Set(codes.filter(validValue));
  if (codeSet.size < 1) return unreadable('page');
  const byCode = new Map();
  const codeOfKey = new Map();
  const filmFromEvidence = [];
  const reconstructed = new Set();
  const stats = {queries: 0, liveQueries: 0, rows: 0, maxPayload: 0, payloadBytes: 0, rejected: invalid.size};
  const ask = async (sql, params) => {
    if (stats.queries >= budget.queries) throw Object.assign(new Error('budget'), {budget: true});
    stats.queries += 1;
    if (sql === LIVE) stats.liveQueries += 1;
    for (const param of params) if (typeof param === 'string' && param.startsWith('[')) {
      const size = bytesOf(param);
      stats.maxPayload = Math.max(stats.maxPayload, size);
      stats.payloadBytes += size;
    }
    const page = await many(db, sql, params);
    if (Array.isArray(page)) stats.rows += page.length;
    return page;
  };
  try {
    for (const group of chunks([...codeSet])) {
      const wanted = JSON.stringify(group);
      let after = '';
      for (;;) {
        const page = await ask(LIVE, [archive, after, wanted, wanted]);
        if (!Array.isArray(page)) return unreadable('evidence_read', stats, budget.queries);
        for (const raw of page) {
          const row = present(raw);
          const code = shortOf(row);
          if (!codeSet.has(code)) continue;
          const list = byCode.get(code) || [];
          list.push(row);
          byCode.set(code, list);
          if (row.evidenceKey) codeOfKey.set(row.evidenceKey, code);
          if (row.filmId) filmFromEvidence.push(row.filmId);
        }
        if (page.length < LIVE_PAGE) break;
        const next = page[page.length - 1].evidence_key;
        if (!next || next === after) return unreadable('evidence_read', stats, budget.queries);
        after = next;
      }
      const marks = await ask(RECONSTRUCTED, [archive, wanted, wanted]);
      if (!Array.isArray(marks)) return unreadable('evidence_read', stats, budget.queries);
      for (const row of marks) if (codeSet.has(row.code)) reconstructed.add(row.code);
    }
  } catch (error) {
    return unreadable(error?.budget ? 'budget' : 'evidence_read', stats, budget.queries);
  }
  const keys = [];
  for (const list of byCode.values()) for (const row of list) if (row.evidenceKey) keys.push(row.evidenceKey);
  try {
    for (const group of chunks(keys)) {
      const found = await ask(WITHDRAWN_KEYS, [JSON.stringify(group)]);
      if (!Array.isArray(found)) return unreadable('evidence_read', stats, budget.queries);
      for (const row of found) {
        const code = row.evidence_key && codeOfKey.get(row.evidence_key);
        const list = code && byCode.get(code);
        if (list) list.push({polarity: 'refutes', scopeEvidenceKey: row.evidence_key, sourceOrder: null});
      }
    }
  } catch (error) {
    return unreadable(error?.budget ? 'budget' : 'evidence_read', stats, budget.queries);
  }
  const ids = [...new Set([...filmFromEvidence, ...(Array.isArray(filmIds) ? filmIds : [])].filter(validValue))];
  let resolved;
  try {
    resolved = await resolveFilms(db, ids, ask);
  } catch (error) {
    return unreadable(error?.budget ? 'budget' : 'redirect_read', stats, budget.queries);
  }
  return {status: 'read', archive, codes: codeSet, invalid, byCode, reconstructed, resolved, stats, budget: budget.queries};
}

async function resolveFilms(db, ids, ask) {
  const resolved = new Map();
  if (!ids.length) return resolved;
  const ends = new Map();
  for (const group of chunks(ids)) {
    const chains = await ask(REDIRECT_SQL, [JSON.stringify(group)]);
    for (const row of chains || []) {
      const previous = ends.get(row.origin);
      if (!previous || Number(row.hops) > Number(previous.hops)) ends.set(row.origin, row);
    }
  }
  const survivors = [];
  for (const id of ids) {
    const end = ends.get(id);
    if (!end || end.open) resolved.set(id, {status: 'unreadable'});
    else if (!end.present) resolved.set(id, {status: 'none'});
    else {resolved.set(id, {status: 'pending', filmId: end.cur}); survivors.push(end.cur);}
  }
  const unique = [...new Set(survivors)];
  const byFilm = new Map();
  for (const group of chunks(unique)) {
    const movies = await ask(MOVIE_SQL, [JSON.stringify(group)]);
    for (const row of movies || []) {
      const list = byFilm.get(row.film_id) || [];
      list.push(String(row.value));
      byFilm.set(row.film_id, list);
    }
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
  if (!read || read.status !== 'read' || !(read.codes instanceof Set) || !read.codes.has(code) || !(read.byCode instanceof Map)) return archiveEvidenceDisposition({admission, evidence: 'unreadable', archive, code, resolved, readReason: read && read.status === 'unreadable' ? read.reason : read && read.invalid instanceof Set && read.invalid.has(code) ? 'invalid_value' : 'not_in_read'});
  const own = read.byCode.get(code) || [];
  const evidence = read.reconstructed && read.reconstructed.has(code)
    ? [...own, {origin: 'reconstruction', route: 'letterboxd_rated_archive', sourceScope: archive, subjectKind: 'letterboxd_short_code', subjectValue: code}]
    : own;
  return archiveEvidenceDisposition({admission, evidence, archive, code, resolved});
}

// Bounded continuation for one candidate page (activation contract, not wired). Candidate rows are walked in short-code order
// after the cursor, and the evidence of the verified ones is read in groups of GROUP_CODES only as far as the page needs it.
// A page that is full stops reading. A page that has spent the request budget stops BEFORE the group it could not read and
// hands back the last short code it examined, so the next request continues there and every archive is traversed completely
// however large it is. There is no permanent ceiling and no archive stays unreadable because of its size.
// The first group of a request is always decided: if it cannot be read, its rows keep the admission-only verdict and the
// result says why. After that a failed group ends the page, and a short or empty page with `exhausted: false` is expected.
// `last` is the last short code that was served or examined, so a cursor never goes backwards. A cursor built from it is valid
// for the same archive document only; the caller keeps its own etag check.
export async function evidenceCandidatePage(env, archive, {rows, admissions, query, after = '', room, budget = REQUEST_BUDGET} = {}) {
  if (!Array.isArray(rows) || !Number.isInteger(room) || room < 1) return {status: 'refused', reason: 'page'};
  if (!budget || !Number.isInteger(budget.queries) || budget.queries < 1) return {status: 'refused', reason: 'budget_invalid'};
  let remaining = Math.min(budget.queries, REQUEST_BUDGET.queries);
  const proofs = new Map();
  if (Array.isArray(admissions)) {
    for (const item of admissions) {
      const proof = item ? admissionProof([item], archive, item.source_code) : null;
      if (proof && !proofs.has(item.source_code)) proofs.set(item.source_code, proof);
    }
  }
  const admissionOf = code => admissions === null ? 'unreadable' : proofs.get(code) || null;
  const rest = after ? rows.filter(row => compareCodes(row.shortCode, after) > 0) : rows;
  const served = [];
  const evidence = {verified: 0, unreadable: 0, byReason: {}, stoppedBy: null};
  const spent = {queries: 0, groups: 0, rows: 0, payloadBytes: 0};
  let last = after;
  let at = 0;
  let progressed = false;
  let more = false;
  while (at < rest.length) {
    if (served.length >= room) {more = true; break;}
    let end = at;
    let verified = 0;
    while (end < rest.length && verified < GROUP_CODES) {
      if (rest[end]?.status === 'verified') verified += 1;
      end += 1;
    }
    const group = rest.slice(at, end);
    const codes = group.filter(row => row?.status === 'verified').map(row => row.shortCode);
    let read = null;
    if (codes.length) {
      if (remaining < 1) {
        if (progressed) {evidence.stoppedBy = 'budget'; more = true; break;}
        read = {status: 'unreadable', reason: 'budget'};
      } else {
        const filmIds = codes.map(code => admissionOf(code)).filter(proof => proof && proof !== 'unreadable').map(proof => proof.filmId);
        read = await readArchiveEvidence(env, archive, {codes, filmIds, budget: {queries: remaining}});
        if (read.stats) {
          remaining -= read.stats.queries;
          spent.queries += read.stats.queries;
          spent.rows += read.stats.rows;
          spent.payloadBytes += read.stats.payloadBytes;
        }
        spent.groups += 1;
        if (read.status !== 'read' && progressed) {evidence.stoppedBy = read.reason; more = true; break;}
      }
    }
    for (const row of group) {
      if (served.length >= room) {more = true; break;}
      let decided = row;
      if (row?.status === 'verified') {
        const verdict = verdictFromRead(read, {code: row.shortCode, admission: admissionOf(row.shortCode)});
        evidence.verified += 1;
        if (verdict.coverage.evidence === 'unreadable') {
          const reason = verdict.coverage.readReason || 'unknown';
          evidence.unreadable += 1;
          evidence.byReason[reason] = (evidence.byReason[reason] || 0) + 1;
        }
        decided = applyVerifiedVerdict(row, verdict);
      }
      last = row.shortCode;
      if (filterRows([decided], query).length) {served.push(decided);}
    }
    progressed = true;
    at = end;
  }
  return {status: 'ok', rows: served, exhausted: !more, last, evidence, spent, budget: Math.min(budget.queries, REQUEST_BUDGET.queries)};
}
