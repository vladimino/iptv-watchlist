// AIR-623 / ADR 0234 (Accepted, P1-A, P2-A regress). Inert: the live route does not call this.
import {filterRows, pageCandidateRows} from './identity-work-inventory.js';
// One archive page. Live `asserts same_work` `page_check` on `letterboxd_rated_archive` only.
// The stored admission link is not replaced. Canonical Film identity is used only to decide agreement.
// An unreadable redirect or evidence read is not a disagreement and is not a negative.

const TYPED = /^[1-9]\d{0,11}$/;

const movieOf = row => row.subjectKind === 'tmdb_movie' ? String(row.subjectValue) : row.objectKind === 'tmdb_movie' ? String(row.objectValue) : '';
const shortOf = row => row.subjectKind === 'letterboxd_short_code' ? String(row.subjectValue) : row.objectKind === 'letterboxd_short_code' ? String(row.objectValue) : '';

function shape(row, archive, code) {
  if (!row || row.relation !== 'same_work' || row.route !== 'letterboxd_rated_archive' || row.method !== 'page_check' || row.polarity !== 'asserts') return false;
  if (row.sourceScope !== archive || row.origin !== 'live') return false;
  const movie = movieOf(row);
  const short = shortOf(row);
  return short === code && TYPED.test(movie);
}

// A scoped refutes names the asserts by evidence key, whatever route wrote the refutes.
// source_order is comparable only when both sides have one. A page check has none, so the withdrawal stays unresolved: it neither confirms nor contradicts.
function withdrawn(row, refutesByKey) {
  const hits = refutesByKey.get(row.evidenceKey) || [];
  if (!hits.length) return 'no';
  if (row.sourceOrder == null || hits.some(item => item.sourceOrder == null)) return 'unresolved';
  return hits.some(item => item.sourceOrder > row.sourceOrder) ? 'yes' : 'no';
}

function linkOf(row, resolved) {
  const found = resolved ? resolved.get(row.filmId) : null;
  if (!found || found.status === 'unreadable') return 'unreadable';
  if (found.status !== 'film' || found.tmdb !== movieOf(row) || typeof found.filmId !== 'string') return null;
  return {filmId: found.filmId, tmdb: found.tmdb};
}

// `admission` is the current proof `{filmId, tmdb}`, null, or 'unreadable'. `evidence` is rows or 'unreadable'.
// `resolved` maps a raw film id to `{status:'film', filmId, tmdb}` | `{status:'unreadable'}` | `{status:'none'}`.
// The admission id is resolved only for comparison. A resolved admission still reports the stored film id.
export function archiveEvidenceDisposition({admission, evidence, archive, code, resolved, readReason = null} = {}) {
  const coverage = {evidence: evidence === 'unreadable' ? 'unreadable' : 'read', readReason: evidence === 'unreadable' ? readReason : null, qualifying: 0, reconstructedExcluded: false, filmUnresolved: 0, redirectUnreadable: false, negative: false};
  const stored = admission && admission !== 'unreadable' && TYPED.test(String(admission.tmdb)) && typeof admission.filmId === 'string' ? {filmId: admission.filmId, tmdb: String(admission.tmdb)} : null;
  const byAdmission = () => ({disposition: 'resolved', reason: null, film: {filmId: stored.filmId, proof: 'film_rated_admission'}, coverage, regression: false});
  if (evidence === 'unreadable') {
    if (stored) return byAdmission();
    if (admission === 'unreadable') return {disposition: 'waiting', reason: 'admission_unreadable', film: null, coverage, regression: false};
    return {disposition: 'waiting', reason: 'evidence_unreadable', film: null, coverage, regression: false};
  }
  const rows = Array.isArray(evidence) ? evidence : [];
  const refutesByKey = new Map();
  for (const row of rows) {
    if (row && row.origin === 'reconstruction' && row.route === 'letterboxd_rated_archive' && row.sourceScope === archive && shortOf(row) === code) coverage.reconstructedExcluded = true;
    if (row && row.polarity === 'refutes' && row.scopeEvidenceKey) {
      const list = refutesByKey.get(row.scopeEvidenceKey) || [];
      list.push(row);
      refutesByKey.set(row.scopeEvidenceKey, list);
    }
  }
  const asserts = rows.filter(row => shape(row, archive, code));
  const links = new Map();
  for (const row of asserts) {
    const state = withdrawn(row, refutesByKey);
    if (state === 'yes' || state === 'unresolved') continue;
    const link = linkOf(row, resolved);
    if (link === 'unreadable') {coverage.redirectUnreadable = true; continue;}
    if (!link) {coverage.filmUnresolved += 1; continue;}
    coverage.qualifying += 1;
    links.set(link.filmId + '\0' + link.tmdb, link);
  }
  const distinct = [...links.values()];
  if (distinct.length > 1) return {disposition: 'needs_owner_review', reason: 'evidence_conflict', film: null, coverage, regression: Boolean(stored)};
  if (distinct.length === 1) {
    const link = distinct[0];
    if (stored) {
      const admitted = resolved ? resolved.get(stored.filmId) : null;
      if (!admitted || admitted.status === 'unreadable' || admitted.status === 'none') return byAdmission();
      const sameFilm = admitted.status === 'film' && admitted.filmId === link.filmId;
      const sameMovie = link.tmdb === stored.tmdb;
      if (sameFilm && sameMovie) return byAdmission();
      return {disposition: 'needs_owner_review', reason: 'evidence_conflict', film: null, coverage, regression: true};
    }
    return {disposition: 'resolved', reason: null, film: {filmId: link.filmId, proof: 'identity_evidence'}, coverage, regression: false};
  }
  if (stored) return byAdmission();
  if (coverage.filmUnresolved > 0) return {disposition: 'needs_owner_review', reason: 'evidence_film_unresolved', film: null, coverage, regression: false};
  if (admission === 'unreadable') return {disposition: 'waiting', reason: 'admission_unreadable', film: null, coverage, regression: false};
  return {disposition: 'needs_owner_review', reason: 'admission_unconfirmed', film: null, coverage, regression: false};
}

// A verdict rewrites a verified candidate only. Removed, retryable, waiting and every other state keep their
// admission-only disposition, reason and film. Agreement keeps the stored admission proof and the source reason.
const EVIDENCE_OUTCOME = new Set(['evidence_conflict', 'evidence_film_unresolved']);

export function applyVerifiedVerdict(row, verdict) {
  if (!verdict) return row;
  const newProof = verdict.film?.proof === 'identity_evidence';
  if (verdict.regression === true || newProof || EVIDENCE_OUTCOME.has(verdict.reason)) {
    return {...row, disposition: verdict.disposition, reason: verdict.reason, film: verdict.film};
  }
  return row;
}

// Activation contract, not the live route. The route filters and then slices, so a response page never contains a row
// the admission-only filter already dropped. Evidence has to be applied to every candidate of the archive document
// before that filter, or a regression of a previously resolved row stays off the page. The cursor is the last short
// code actually served, so the next round continues after that code.
// The result also carries `evidence`, the coverage of the verified rows of the whole document: how many were decided,
// how many had unreadable evidence and why. A legacy row kept for an unreadable read must not look fully checked.
export function evidenceBeforeFilter({rows, verdictFor, query, after, room}) {
  const evidence = {verified: 0, unreadable: 0, byReason: {}};
  const decided = rows.map(row => {
    if (row?.status !== 'verified') return row;
    const verdict = verdictFor(row.shortCode);
    evidence.verified += 1;
    if (verdict?.coverage?.evidence === 'unreadable') {
      const reason = verdict.coverage.readReason || 'unknown';
      evidence.unreadable += 1;
      evidence.byReason[reason] = (evidence.byReason[reason] || 0) + 1;
    }
    return applyVerifiedVerdict(row, verdict);
  });
  return {...pageCandidateRows(filterRows(decided, query), after, room), evidence};
}
