// AIR-599 / ADR 0207 decision 4b: the read-only LEGACY report of the shared Letterboxd check, the input of the bounded owner recovery (card DR). Pure: no I/O, no clock.
// The old rules charged transport stops as attempts (Diary) and ended ledger rows by age (`age_exceeded`). The stored state keeps only the LAST reason of each entry or row, so the report says which ones
// MAY have been exhausted by transport; it does not claim to know. Nothing here resets anything: recovery is the owner `requeue`, in batches of at most 50 named ids, under an L2 contract.
// Inputs: `diary` the Diary check document {films:{lid:{reason,attempts,...}}}; `ledger` rows {lid,state,attempts,lastReason,onWatchlist}; `maxAttempts` the cap (6).
// ADR 0252: since the attempt cap, age and receipt exhaustion end nothing, recovery of these legacy items is AUTOMATIC (a fenced lazy reopening and the ordinary scheduled check); this report stays read-only visibility of the legacy bucket, and the owner `requeue` an owner tool.
// Counts are always returned; ids only with `withIds` (ids are private: they go to the owner's L2 contract, never to public evidence).

// The transport reasons of the OLD rules (letterboxd-diary-identity.js before AIR-599): `fetch_failed` then mixed a 404, a 5xx and a network error, and `oversized` was charged as transport.
export const LEGACY_TRANSPORT = ['forbidden', 'rate_limited', 'challenge', 'timeout', 'tmdb_unavailable'];
export const LEGACY_AMBIGUOUS = ['fetch_failed', 'oversized'];
const BATCH = 50;

const countBy = (items, key) => {
  const out = {};
  for (const item of items) out[key(item)] = (out[key(item)] || 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
};
const chunks = ids => {
  const out = [];
  for (let i = 0; i < ids.length; i += BATCH) out.push(ids.slice(i, i + BATCH));
  return out;
};

// `knownTerminalReasons` (optional): the reasons the ledger's own classifier (watchlist-d1 `classifyLegacyTerminal`: owner, age, exhaustion at or above the cap) recognises; every other terminal row is the UNKNOWN bucket of ADR 0252
// decision 10 (class 5), reported explicitly (never folded into another bucket) because it is reconciled by a scheduled check, not reopened in bulk. Without it only the report's own legacy sets count as known.
// The durable obligation marker of the Watchlist ledger (`legacy_unknown_recheck`, kept in `resolved_by`; src/watchlist-d1.js `legacyUnknownMarked`): a reopened unknown row that still owes its one reconciliation check. Literal prefix
// comparison, the same rule as the writer (an underscore is not a wildcard). A proof too long to be retained behind the marker (more than 177 characters) isolates its terminal row instead (never truncated).
const OBLIGATION_MARK = 'legacy_unknown_recheck';
const marked = value => typeof value === 'string' && (value === OBLIGATION_MARK || value.startsWith(OBLIGATION_MARK + '|'));
const MAX_RETAINED_PROOF = 200 - (OBLIGATION_MARK.length + 1);
// `diaryDisposition` (optional): the derived Diary disposition function of the shared classifier (`LetterboxdDiaryIdentity.dispositionOf`); entries it calls `unclassified` form the Diary unknown bucket (stored as an uncharged
// `not_now` with the fixed last-tier delay; nothing persisted, no owner terminal). `census` says which inputs this run actually had: a missing input is reported as unavailable, never as zero.
export function legacyReport({diary, ledger = [], maxAttempts = 6, withIds = false, knownTerminalReasons = [], classify = null, diaryDisposition = null} = {}) {
  const films = diary && typeof diary.films === 'object' && diary.films ? diary.films : {};
  const atCap = Object.entries(films).filter(([, entry]) => entry && entry.reason !== 'owner_dismissed' && (Number(entry.attempts) || 0) >= maxAttempts).map(([lid, entry]) => ({lid, reason: String(entry.reason || 'unknown')}));
  const rows = (Array.isArray(ledger) ? ledger : []).filter(row => row && typeof row.lid === 'string');
  const aged = rows.filter(row => row.state === 'terminal' && row.lastReason === 'age_exceeded');
  const exhaustedTransport = rows.filter(row => row.state === 'terminal' && LEGACY_TRANSPORT.includes(row.lastReason));
  const exhaustedAmbiguous = rows.filter(row => row.state === 'terminal' && LEGACY_AMBIGUOUS.includes(row.lastReason));
  // The bounded recovery set: `age_exceeded` rows whose id is still on the Watchlist, and entries and rows whose last reason is transport. Everything else stays for owner review, one at a time.
  const knownReasons = new Set(['owner_dismissed', 'age_exceeded', ...LEGACY_TRANSPORT, ...LEGACY_AMBIGUOUS, ...knownTerminalReasons]);
  // With `classify` (the recovery's own positive classifier: reason AND attempts) the report counts exactly the rows the scheduled reconciliation would treat as class 5; a row off the Watchlist is class 1 (not reopened) and
  // is not counted as unknown. Without it, reason membership only.
  const unknownTerminal = rows.filter(row => row.state === 'terminal' && (typeof classify === 'function'
    ? row.onWatchlist !== false && classify(row.lastReason ?? null, Number(row.attempts) || 0) === 'unknown'
    : (row.lastReason == null || !knownReasons.has(row.lastReason))));
  // Pending unknown obligations (rows reopened by the recovery that still owe their check) and isolated terminal rows (a proof that cannot be retained behind the marker) are part of the owner view, not only terminal rows.
  const obligations = rows.filter(row => row.state === 'pending' && marked(row.resolvedBy));
  const isolated = unknownTerminal.filter(row => typeof row.resolvedBy === 'string' && row.resolvedBy.length > MAX_RETAINED_PROOF);
  const unclassifiedEntries = typeof diaryDisposition === 'function'
    ? Object.entries(films).filter(([, entry]) => entry && diaryDisposition(entry) === 'unclassified').map(([lid, entry]) => ({lid, reason: String(entry.reason || 'unknown')}))
    : null;
  const recoverEntries = atCap.filter(item => LEGACY_TRANSPORT.includes(item.reason)).map(item => item.lid).sort();
  const recoverRows = [...new Set([...aged.filter(row => row.onWatchlist === true).map(row => row.lid), ...exhaustedTransport.map(row => row.lid)])].sort();
  const report = {
    note: 'The stored state keeps only the last reason; these entries and rows MAY have been exhausted by transport. Nothing is reset by this report.',
    diaryAtCap: {count: atCap.length, byLastReason: countBy(atCap, item => item.reason)},
    ledgerAgeExceeded: {count: aged.length, onWatchlist: aged.filter(row => row.onWatchlist === true).length, offWatchlist: aged.filter(row => row.onWatchlist === false).length, unknown: aged.filter(row => typeof row.onWatchlist !== 'boolean').length},
    ledgerExhaustedTransport: {count: exhaustedTransport.length, byLastReason: countBy(exhaustedTransport, row => row.lastReason)},
    ledgerUnknownTerminal: {count: unknownTerminal.length, onWatchlist: unknownTerminal.filter(row => row.onWatchlist === true).length, byLastReason: countBy(unknownTerminal, row => String(row.lastReason ?? 'null'))},
    ledgerUnknownObligation: {count: obligations.length, isolatedTerminal: isolated.length, byLastReason: countBy(obligations, row => String(row.lastReason ?? 'null'))},
    diaryUnclassified: unclassifiedEntries === null ? {available: false} : {available: true, count: unclassifiedEntries.length, byReason: countBy(unclassifiedEntries, item => item.reason)},
    census: {diary: diary && typeof diary.films === 'object' ? 'supplied' : 'unavailable', ledger: Array.isArray(ledger) && ledger.length ? 'supplied' : 'unavailable', note: 'Counts are of the supplied exports only; a missing export is unavailable, never zero. No production read is made by this report.'},
    ledgerExhaustedAmbiguous: {count: exhaustedAmbiguous.length, byLastReason: countBy(exhaustedAmbiguous, row => row.lastReason)},
    recovery: {entries: recoverEntries.length, rows: recoverRows.length, batches: chunks(recoverEntries).length + chunks(recoverRows).length, batchLimit: BATCH},
  };
  if (withIds) report.ids = {diaryAtCap: atCap.map(item => item.lid).sort(), recoverEntryBatches: chunks(recoverEntries), recoverRowBatches: chunks(recoverRows), ownerReview: [...new Set([...atCap.filter(item => !LEGACY_TRANSPORT.includes(item.reason)).map(item => item.lid), ...exhaustedAmbiguous.map(row => row.lid), ...aged.filter(row => row.onWatchlist !== true).map(row => row.lid)])].sort()};
  return report;
}
