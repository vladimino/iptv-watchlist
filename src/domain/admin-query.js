import {normalizeFilmSearchText as fold} from './film-search.js';

const FILM_QUEUES = new Set([
  'localization-missing',
  'localization-provisional',
  'localization-conflict',
  'identity-unresolved',
  'identity-ambiguous',
  'identity-rejected',
  'metadata-missing',
  'metadata-stale',
  'metadata-failed',
  'fingerprint-not-current',
  'prediction-not-current',
  'external-id-conflict',
]);
const PERSON_QUEUES = new Set([
  'localization-missing',
  'localization-provisional',
  'localization-conflict',
  'external-id-conflict',
]);

function values(list, read) {
  const fields = [];
  for (const item of list || []) {
    const folded = fold(read(item));
    if (folded) fields.push(folded);
  }
  return fields;
}

function searchFields(record, kind) {
  const preferred = fold(record?.preferred);
  const originals = kind === 'film'
    ? [fold(record?.originalTitle), fold(record?.epgTitle)].filter(Boolean)
    : [fold(record?.original)].filter(Boolean);
  const aliases = values(record?.aliases, item => item?.value ?? item);
  const externalIds = values(record?.externalIds, item => item?.value ?? item);
  return {preferred, originals, aliases, externalIds};
}

function tokenRank(token, fields) {
  let best = null;
  const consider = rank => {
    if (best === null || rank < best) best = rank;
  };
  for (const value of fields.externalIds) {
    if (value === token) consider(0);
    else if (value.startsWith(token)) consider(3);
    else if (value.includes(token)) consider(4);
  }
  if (fields.preferred) {
    if (fields.preferred === token) consider(1);
    else if (fields.preferred.startsWith(token)) consider(3);
    else if (fields.preferred.includes(token)) consider(4);
  }
  for (const value of [...fields.originals, ...fields.aliases]) {
    if (value === token) consider(2);
    else if (value.startsWith(token)) consider(3);
    else if (value.includes(token)) consider(4);
  }
  return best;
}

function matchRank(record, kind, normalized, tokens) {
  const fields = searchFields(record, kind);
  if (fields.externalIds.includes(normalized)) return 0;
  if (fields.preferred && fields.preferred === normalized) return 1;
  if (fields.originals.includes(normalized) || fields.aliases.includes(normalized)) return 2;
  let worst = -1;
  for (const token of tokens) {
    const rank = tokenRank(token, fields);
    if (rank === null) return null;
    if (rank > worst) worst = rank;
  }
  return worst;
}

function queueMatch(record, queue) {
  if (queue === 'localization-missing') return record?.localization?.status === 'missing';
  if (queue === 'localization-provisional') return record?.localization?.status === 'provisional';
  if (queue === 'localization-conflict') return (record?.localizationConflicts?.length || 0) > 0;
  if (queue === 'identity-unresolved') return record?.identity?.status === 'unresolved';
  if (queue === 'identity-ambiguous') return record?.identity?.status === 'ambiguous';
  if (queue === 'identity-rejected') return record?.identity?.status === 'rejected';
  if (queue === 'metadata-missing') return record?.metadata?.status === 'missing';
  if (queue === 'metadata-stale') return record?.metadata?.status === 'stale';
  // ADR 0273: a live record carries `failed` beside `status`, because missing and failed are separate predicates there.
  if (queue === 'metadata-failed') return record?.metadata?.status === 'failed' || record?.metadata?.failed === true;
  if (queue === 'fingerprint-not-current') return record?.fingerprint?.status !== 'current';
  if (queue === 'prediction-not-current') return record?.prediction?.status !== 'current';
  if (queue === 'external-id-conflict') return (record?.externalIds || []).some(item => item?.conflicting === true);
  return false;
}

function queueCounts(records, allowed) {
  if (!Array.isArray(records)) return {error: 'invalid_records'};
  const counts = {};
  for (const code of allowed) counts[code] = 0;
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    for (const code of allowed) if (queueMatch(record, code)) counts[code] += 1;
  }
  return counts;
}

export function filmQueueCounts(records) {
  return queueCounts(records, FILM_QUEUES);
}

export function personQueueCounts(records) {
  return queueCounts(records, PERSON_QUEUES);
}

// A query of punctuation only folds to nothing: it names no record, so it is never read as "no query".
export function queryHasText(query) {
  return fold(query) !== '';
}

// ADR 0273: one batch of a live keyset. The queue predicate and, with a query, the text match, in the ORDER of the records (the stored key).
function matches(records, queue, query, kind, allowed) {
  if (!Array.isArray(records) || !allowed.has(queue)) return [];
  if (query !== null && query !== undefined && !queryHasText(query)) return [];
  const normalized = fold(query);
  const tokens = normalized ? normalized.split(' ') : [];
  const rows = records.filter(record => record && typeof record === 'object' && queueMatch(record, queue) && (!tokens.length || matchRank(record, kind, normalized, tokens) !== null));
  if (!tokens.length) return rows;
  const titles = new Map();
  for (const row of rows) {
    const title = fold(row.preferred);
    if (title) titles.set(title, (titles.get(title) || 0) + 1);
  }
  return rows.map(row => ({...row, collision: (titles.get(fold(row.preferred)) || 0) > 1}));
}

export function filmQueueMatches(records, queue, query) {
  return matches(records, queue, query, 'film', FILM_QUEUES);
}

export function personQueueMatches(records, queue, query) {
  return matches(records, queue, query, 'person', PERSON_QUEUES);
}
