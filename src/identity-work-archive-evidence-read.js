// AIR-623. Inert read of the short codes the caller is deciding. Nothing in the Worker imports this module.
// Live page-check asserts are read to completion, in keyset pages. Reconstruction is a separate existence check and never
// crowds out a live row. A scoped refutes is an existence check: a page check has no source_order, so any such refutes
// leaves that asserts unresolved. Lists use json_each. A failed read is unreadable. It is not "no evidence".

import {database, many} from './film-person-authority.js';
import {notRemoved, removalAware} from './film-removal-sql.js';
import {applyVerifiedVerdict, archiveEvidenceDisposition} from './domain/identity-work-archive-evidence.js';
import {admissionProof, compareCodes, filterRows} from './domain/identity-work-inventory.js';

export const LIVE_PAGE = 100;
// One statement carries at most this many list values, and the JSON of that list stays under PAYLOAD_MAX bytes.
export const LIST_CHUNK = 50;
export const PAYLOAD_MAX = 32 * 1024;
// One request budget for the whole read, not only a per-statement bound. Cloudflare allows 1000 D1 queries per Worker
// invocation (Workers Paid, https://developers.cloudflare.com/d1/platform/limits/). The read gets that limit minus a reserve
// for what the same request already reads (Limb lanes, admission proof, registry). Exhausting it is `unreadable`, never "no evidence".
export const D1_QUERIES_PER_INVOCATION = 1000;
export const ROUTE_QUERY_RESERVE = 200;
export const REQUEST_BUDGET = {queries: D1_QUERIES_PER_INVOCATION - ROUTE_QUERY_RESERVE};
// List elements are validated by the schema they come from, not by an arbitrary cap. A short code is a stored evidence value:
// film_identity_evidence.subject_value and object_value are CHECK length BETWEEN 1 AND 300 (migration 0041), counted in characters.
// A Film id is `film:` plus a suffix (film.id CHECK LIKE 'film:%', which has no length bound; film_identity_evidence.film_id is 6 to 300
// characters). An evidence key is exactly 64 hex characters. A value that cannot exist in the schema cannot carry evidence, so it is
// refused and counted in `stats.rejected`; a valid one is never dropped. Lists are split by the exact size of their JSON, and a
// schema-valid value that cannot fit one bound list at all is an explicit `unreadable` outcome, never a silent drop.
export const CODE_MAX_CHARS = 300;
// A value is sent inside a JSON list, so what must fit is its serialized form: quotes and escapes count, raw bytes do not.
const fitsList = value => bytesOf(JSON.stringify([value])) <= PAYLOAD_MAX;
const validCode = value => typeof value === 'string' && value.length > 0 && [...value].length <= CODE_MAX_CHARS && fitsList(value);
const schemaFilmId = value => typeof value === 'string' && value.startsWith('film:') && value.length > 5;
const validFilmId = value => schemaFilmId(value) && fitsList(value);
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

export const REDIRECT_SQL = 'WITH RECURSIVE seed(origin) AS (SELECT value FROM json_each(?)), chain(origin, cur, hops) AS (SELECT origin, origin, 0 FROM seed UNION ALL SELECT c.origin, r.to_film_id, c.hops+1 FROM chain c JOIN film_redirect r ON r.from_id=c.cur WHERE c.hops<' + HOPS + ') SELECT s.origin AS origin, c.cur AS cur, c.hops AS hops, EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.cur) AS open, EXISTS (SELECT 1 FROM film f WHERE f.id=c.cur) AS present, NOT ' + notRemoved('c.cur') + ' AS removed FROM seed s JOIN chain c ON c.origin=s.origin';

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
  const invalid = new Set(codes.filter(code => !validCode(code)));
  const codeSet = new Set(codes.filter(validCode));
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
  // An evidence key is a stored 64-hex value. Anything else is a read that cannot be trusted, not a key to drop.
  if (keys.some(key => !HEX64.test(key))) return unreadable('evidence_read', stats, budget.queries);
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
  const wantedIds = [...filmFromEvidence, ...(Array.isArray(filmIds) ? filmIds : [])];
  const ids = [...new Set(wantedIds.filter(validFilmId))];
  const refusedIds = new Set(wantedIds.filter(id => typeof id === 'string' && !validFilmId(id)));
  stats.rejected += refusedIds.size;
  let resolved;
  try {
    resolved = await resolveFilms(db, ids, ask);
    // A Film id that could not be sent is unreadable, which is an explicit outcome: it is not "no Film" and it is not dropped.
    for (const id of refusedIds) resolved.set(id, {status: 'unreadable'});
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
    const chains = await removalAware(sql => ask(sql(REDIRECT_SQL), [JSON.stringify(group)]));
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
    else if (Number(end.removed) === 1) resolved.set(id, {status: 'removed'});
    else if (!validFilmId(end.cur)) resolved.set(id, {status: 'unreadable'});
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

// The candidate's Film is the admitted one; without an admission it is any Film its evidence names.
function ofRemovedFilm(read, code, admission) {
  const removed = id => read?.resolved instanceof Map && read.resolved.get(id)?.status === 'removed';
  if (admission && admission !== 'unreadable') return removed(admission.filmId);
  return Boolean(read?.byCode instanceof Map && (read.byCode.get(code) || []).some(row => removed(row.filmId)));
}

// Bounded continuation for one candidate page (activation contract, not wired). Candidate rows are walked in short-code order
// after the cursor, and the evidence of the verified ones is read in groups only as far as the page needs it.
// - A full page stops reading.
// - A group is sized to the budget that is left (groupQueryEstimate) and a group that turns out denser than that is halved and
//   retried, so a dense group is reduced, never skipped. An attempt may spend at most half of what is left, so one dense group
//   cannot burn the request.
// - A spent budget stops the page BEFORE the group it could not read. `last` is the last short code actually decided, so the next
//   request continues there and every archive is traversed completely however large it is.
// - A group that was never read is never passed. When nothing could be decided at all (a single code that does not fit the whole
//   request budget, or a caller budget that is too small for one code) the result is `incomplete` with the code that blocks it, the
//   cursor does not move and the page cannot be taken for an exhausted scan.
// - A read that genuinely fails (storage error) keeps the admission-only verdict of that group and is reported in
//   `evidence.unreadable` and `complete: false`; it is never a complete decision.
// `last` is the last short code decided, so a cursor never goes backwards. The caller keeps its own document-etag check.
export const groupQueryEstimate = codes => 3 + 2 * Math.ceil((2 * codes) / LIST_CHUNK);
// A speculative attempt on a multi-code group may spend at most this multiple of its estimate, so probing a dense area costs a
// small bounded amount and the rest of the request is left for a single code read on its own.
export const PROBE_FACTOR = 4;

export async function evidenceCandidatePage(env, archive, {rows, admissions, query, after = '', room, budget = REQUEST_BUDGET, groupSize = GROUP_CODES} = {}) {
  if (!Array.isArray(rows) || !Number.isInteger(room) || room < 1) return {status: 'refused', reason: 'page'};
  if (!budget || !Number.isInteger(budget.queries) || budget.queries < 1) return {status: 'refused', reason: 'budget_invalid'};
  const allowance = Math.min(budget.queries, REQUEST_BUDGET.queries);
  let remaining = allowance;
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
  const evidence = {verified: 0, unreadable: 0, byReason: {}, stoppedBy: null, blocked: null};
  const spent = {queries: 0, groups: 0, splits: 0, rows: 0, payloadBytes: 0};
  const done = status => ({status, rows: served, exhausted: false, complete: false, last, evidence, spent, budget: allowance});
  // Why nothing could be decided. When this call spent part of the allowance probing larger groups, that is not proof that the code
  // does not fit: the same cursor is retried with `groupSize: 1`, which reads the blocked code alone with the whole allowance. Only a
  // code that failed with the whole allowance (no probing) is proven over budget.
  const incompleteReason = before => before < allowance
    ? {reason: 'retry_alone', retry: {groupSize: 1}}
    : {reason: allowance >= REQUEST_BUDGET.queries ? 'code_over_budget' : 'budget_too_small'};
  let last = after;
  let at = 0;
  let cap = Number.isInteger(groupSize) && groupSize >= 1 ? Math.min(groupSize, GROUP_CODES) : GROUP_CODES;
  let more = false;
  while (at < rest.length) {
    if (served.length >= room) {more = true; break;}
    let size = Math.min(cap, GROUP_CODES);
    while (size > 1 && groupQueryEstimate(size) > remaining) size = Math.max(1, Math.floor(size / 2));
    let end = at;
    let verified = 0;
    while (end < rest.length && verified < size) {
      if (rest[end]?.status === 'verified') verified += 1;
      end += 1;
    }
    const group = rest.slice(at, end);
    const codes = group.filter(row => row?.status === 'verified').map(row => row.shortCode);
    let read = null;
    if (codes.length) {
      if (remaining < groupQueryEstimate(codes.length)) {
        // Not enough budget left to start this group. It is not read and not passed.
        evidence.stoppedBy = 'budget';
        evidence.blocked = codes[0];
        if (last === after && !served.length) return {...done('incomplete'), ...incompleteReason(remaining)};
        more = true;
        break;
      }
      const before = remaining;
      const attempt = codes.length > 1 ? Math.min(remaining, PROBE_FACTOR * groupQueryEstimate(codes.length)) : remaining;
      read = await readArchiveEvidence(env, archive, {codes, filmIds: codes.map(code => admissionOf(code)).filter(proof => proof && proof !== 'unreadable').map(proof => proof.filmId), budget: {queries: Math.min(attempt, remaining)}});
      if (read.stats) {
        remaining -= read.stats.queries;
        spent.queries += read.stats.queries;
        spent.rows += read.stats.rows;
        spent.payloadBytes += read.stats.payloadBytes;
      }
      spent.groups += 1;
      if (read.status !== 'read' && read.reason === 'budget') {
        if (codes.length > 1) {
          // A group denser than its estimate: halve it and read the halves. It is reduced, not skipped.
          cap = Math.max(1, Math.floor(codes.length / 2));
          spent.splits += 1;
          continue;
        }
        evidence.stoppedBy = 'budget';
        evidence.blocked = codes[0];
        if (last === after && !served.length) return {...done('incomplete'), ...incompleteReason(before)};
        more = true;
        break;
      }
      cap = Math.min(GROUP_CODES, cap * 2);
    }
    for (const row of group) {
      if (served.length >= room) {more = true; break;}
      let decided = row;
      // ADR 0311: a candidate of a removed Film is not offered. It is passed, so the cursor still moves.
      if (row?.status === 'verified' && ofRemovedFilm(read, row.shortCode, admissionOf(row.shortCode))) {last = row.shortCode; continue;}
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
      if (filterRows([decided], query).length) served.push(decided);
    }
    at = end;
  }
  return {status: 'ok', rows: served, exhausted: !more, complete: evidence.unreadable === 0, last, evidence, spent, budget: allowance};
}
