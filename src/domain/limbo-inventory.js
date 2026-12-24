// Limbo inventory: the per-subject view of a data health evaluation. It takes the issues the health model produced
// for films and unresolved observations, names the cause each subject is waiting on, keeps the model's order, and
// filters and pages the list deterministically by keyset. No I/O, no clock: the evaluation already carries `now`, and a
// later page is evaluated under the clock of the first one. Nothing here retries, resets or writes; `action` is a statement
// about the subject, not a button.

export const LIMBO_INVENTORY_VERSION = 2;
export const LIMBO_KINDS = ['film', 'observation'];
export const LIMBO_SUBSYSTEMS = ['identity', 'metadata', 'localization', 'fingerprint', 'prediction'];
export const LIMBO_CAUSES = ['retry_eligible', 'stalled', 'backoff', 'pending', 'manual_review', 'stale_projection', 'external_archive', 'unknown'];
export const LIMBO_CONTEXT_KINDS = ['generation', 'queue', 'continuation', 'catalog', 'archive'];
export const LIMBO_LIMIT_MAX = 25;
export const LIMBO_AGE_MAX_DAYS = 365;

const LIMBO_DAY = 86400000;
const LIMBO_RETRY_CODES = ['discovery_retry', 'metadata_refresh', 'prediction_retry'];

function limboObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function limboText(left, right) {
  return String(left ?? '').localeCompare(String(right ?? ''), 'en');
}

// The cause a subject is waiting on, decided in this order so that one issue has one cause.
export function limboCause(issue) {
  const action = issue?.action || {};
  const progress = issue?.progress || {};
  const evidence = issue?.evidence || {};
  const anomalies = Array.isArray(evidence.anomalies) ? evidence.anomalies : [];
  if (action.reason === 'generation_changed' || issue?.reason === 'projection_generation_differs' || anomalies.includes('projection_generation_differs')) return 'stale_projection';
  if (issue?.category === 'external_refresh') return 'external_archive';
  if (issue?.category === 'conflict' || progress.status === 'terminal') return 'manual_review';
  if (evidence.completeness === 'missing' || action.eligible === null || progress.status === 'unknown') return 'unknown';
  if (progress.status === 'due' || progress.status === 'overdue') return 'retry_eligible';
  if (progress.status === 'stalled') return 'stalled';
  if (progress.status === 'waiting') return 'backoff';
  if (action.suggested === 'bounded_action' && action.eligible === true && LIMBO_RETRY_CODES.includes(action.code)) return 'retry_eligible';
  if (progress.status === 'progressing' || progress.status === 'not_applicable') return 'pending';
  return 'unknown';
}

function limboTitle(record) {
  if (!record) return null;
  return record.preferred || record.originalTitle || record.epgTitle || null;
}

function limboIdentity(record) {
  if (!record) return null;
  const externalIds = Array.isArray(record.externalIds) ? record.externalIds : [];
  return {
    status: record.identity?.status ?? null,
    canonicalIdentity: record.canonicalIdentity ?? null,
    trustedExternalIds: externalIds.filter(item => item?.trusted === true && item.conflicting !== true).map(item => `${item.scheme ?? 'id'}:${item.value}`).sort(limboText),
    conflicting: externalIds.some(item => item?.conflicting === true),
  };
}

function limboAge(issue) {
  const progress = issue.progress || {};
  const freshness = issue.freshness || {};
  if (typeof progress.sinceProgressMs === 'number') return {ms: progress.sinceProgressMs, days: Math.floor(progress.sinceProgressMs / LIMBO_DAY), lastProgressAt: issue.lastProgressAt ?? null, basis: 'progress'};
  if (typeof freshness.ageMs === 'number') return {ms: freshness.ageMs, days: Math.floor(freshness.ageMs / LIMBO_DAY), lastProgressAt: issue.lastProgressAt ?? null, basis: 'freshness'};
  return {ms: null, days: null, lastProgressAt: issue.lastProgressAt ?? null, basis: null};
}

const LIMBO_DIAGNOSTIC_KEYS = ['status', 'nextAction', 'failureReason', 'retryScope', 'lastRunId', 'queued', 'terminalReason', 'queueRefreshedAt'];

function limboDiagnostics(source, attempts) {
  const provenance = limboObject(source) ? source : {};
  const picked = {};
  for (const key of LIMBO_DIAGNOSTIC_KEYS) if (provenance[key] !== undefined) picked[key] = provenance[key];
  picked.attempts = attempts;
  picked.rule = provenance.rule ?? null;
  return picked;
}

// A link is given only for a record that came from the published programme; anything else names why there is no link.
// The link carries the stored key, not the record id (ADR 0273 S0): the card resolves a `film:` segment as a canonical
// `film.id`, and `film:<lid>` of a record is not the id of a Film admitted as `film:tmdb:<n>`, while the stored key
// (a lid or `tmdb_<n>`) is resolved through the Film's claims.
function limboLinks(kind, record) {
  if (kind !== 'film') return {film: null, filmUnavailable: 'observation', identityReview: null};
  if (!record?.id) return {film: null, filmUnavailable: 'record_not_observed', identityReview: null};
  if (record.inProgramme === false || !record.storedId) return {film: null, filmUnavailable: 'not_in_programme', identityReview: null};
  return {film: '/admin?kind=film&id=' + encodeURIComponent(record.storedId), filmUnavailable: null, identityReview: null};
}

function limboObservation(key, record) {
  return {key, title: typeof record?.title === 'string' ? record.title : null, year: record?.year ?? null, programmeRunId: record?.programmeRunId ?? null};
}

// The evaluation shares one frozen object between the issues that carry an equal value. What an item derives from such a part is built once and shared the same way; a part that belongs to one
// issue is not kept here.
function limboOnce(build) {
  const built = new Map();
  return (part, ...rest) => {
    if (!part || !Object.isFrozen(part)) return build(part, ...rest);
    let known = built.get(part);
    if (!known) built.set(part, known = new Map());
    const key = JSON.stringify(rest);
    if (!known.has(key)) known.set(key, Object.freeze(build(part, ...rest)));
    return known.get(key);
  };
}

function limboProgress(progress) {
  return {status: progress?.status ?? 'not_applicable', reason: progress?.reason ?? null, retryAt: progress?.retryAt ?? null, attempts: progress?.attempts ?? null, thresholdMs: progress?.thresholdMs ?? null, overdueMs: progress?.overdueMs ?? null};
}

function limboFilm(issue, record) {
  return {id: record?.id ?? issue.subject.id, storedId: record?.storedId ?? null, title: limboTitle(record), year: record?.year ?? null, inProgramme: Boolean(record && record.storedId && record.inProgramme !== false), identity: limboIdentity(record)};
}

// One item per film or observation issue of the inventory subsystems, in the order of the health result. `context.films`
// maps a record id to the Film record the evaluation saw, so an item can name the film and link to it; `context.observations`
// lists the observation index records the evaluation saw, so an observation item can name its title.
export function limboItems(health, context) {
  const issues = Array.isArray(health?.issues) ? health.issues : [];
  const films = context?.films instanceof Map ? context.films : new Map((Array.isArray(context?.films) ? context.films : []).filter(record => record && typeof record.id === 'string').map(record => [record.id, record]));
  const observations = new Map((Array.isArray(context?.observations) ? context.observations : []).filter(record => record && typeof record.key === 'string').map(record => [record.key, record]));
  const items = [];
  const progressOf = limboOnce(limboProgress);
  const evidenceOf = limboOnce((evidence, observedAt) => ({...(evidence || {}), observedAt}));
  const diagnosticsOf = limboOnce(limboDiagnostics);
  // Several issues of one film name the same film: its description and its links are one object.
  const described = new Map();
  const filmOf = (issue, record) => {
    if (!described.has(issue.subject.id)) described.set(issue.subject.id, {film: limboFilm(issue, record), links: limboLinks('film', record)});
    return described.get(issue.subject.id);
  };
  // `release` lets a caller that owns the issue array drop each issue once its item exists, so the two lists are never both whole.
  const release = context?.release === true;
  for (let index = 0; index < issues.length; index++) {
    const issue = issues[index];
    if (release) issues[index] = undefined;
    const kind = issue?.subject?.kind;
    if (!LIMBO_KINDS.includes(kind) || !LIMBO_SUBSYSTEMS.includes(issue.subsystem)) continue;
    const record = kind === 'film' ? films.get(issue.subject.id) || null : null;
    const about = kind === 'film' ? filmOf(issue, record) : {film: null, links: limboLinks(kind, record)};
    items.push({
      id: issue.id,
      kind,
      subjectId: issue.subject.id,
      subsystem: issue.subsystem,
      cause: limboCause(issue),
      category: issue.category,
      severity: issue.severity,
      reason: issue.reason,
      film: about.film,
      age: limboAge(issue),
      progress: progressOf(issue.progress),
      freshness: issue.freshness ?? null,
      action: issue.action,
      evidence: evidenceOf(issue.evidence, issue.observedAt ?? null),
      threshold: issue.threshold ?? null,
      diagnostics: diagnosticsOf(issue.provenance, issue.progress?.attempts ?? null),
      affected: issue.affected ?? null,
      links: about.links,
      ...(kind === 'observation' ? {observation: limboObservation(issue.subject.id, observations.get(issue.subject.id))} : {}),
    });
  }
  return items;
}

// Pipeline context beside the items: the whole-object issues of the same evaluation (the published generation, the
// prediction queue and whatever else the caller read) and the subsystems the caller did not read at all.
export function limboContext(health) {
  const issues = (Array.isArray(health?.issues) ? health.issues : []).filter(issue => LIMBO_CONTEXT_KINDS.includes(issue?.subject?.kind));
  const unread = Object.entries(health?.subsystems || {}).filter(([, entry]) => entry?.evidence !== 'observed').map(([name, entry]) => ({subsystem: name, evidence: entry.evidence})).sort((left, right) => limboText(left.subsystem, right.subsystem));
  return {issues, unread};
}

export function limboCounts(items) {
  const counts = {
    total: items.length,
    byCause: Object.fromEntries(LIMBO_CAUSES.map(value => [value, 0])),
    bySubsystem: Object.fromEntries(LIMBO_SUBSYSTEMS.map(value => [value, 0])),
    byKind: Object.fromEntries(LIMBO_KINDS.map(value => [value, 0])),
  };
  for (const item of items) {
    counts.byCause[item.cause]++;
    counts.bySubsystem[item.subsystem]++;
    counts.byKind[item.kind]++;
  }
  return counts;
}

// One signature per canonical film in the inventory already evaluated. Several issue rows of one film are one film.
// Age, a retry clock and the read time are not a change of diagnostic state. An observation is not a film. A film
// with no canonical id makes the whole set incomparable: the caller must not invent a count.
export function limboFilmStates(items) {
  const byId = new Map();
  let unnamed = false;
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.kind !== 'film') continue;
    const id = typeof item.film?.id === 'string' && item.film.id ? item.film.id : typeof item.subjectId === 'string' && item.subjectId ? item.subjectId : '';
    if (!id) {unnamed = true; continue;}
    const part = [item.subsystem || '', item.cause || '', item.category || '', item.progress?.status || '', item.reason || ''].join('|');
    const parts = byId.get(id);
    if (parts) parts.push(part);
    else byId.set(id, [part]);
  }
  const films = [...byId.entries()].sort((left, right) => limboText(left[0], right[0])).map(([id, parts]) => ({id, signature: parts.slice().sort(limboText).join(';')}));
  return {comparable: !unnamed, count: films.length, films};
}

// How many canonical films were added, removed or changed between two comparable sets of the same generation.
// A signature change counts once. The caller passes `programmeRunId`; a missing or different generation is not a count.
export function limboFilmDelta(previous, next) {
  if (!previous || previous.comparable !== true || !next || next.comparable !== true) return {comparable: false, changed: null};
  if (!previous.programmeRunId || previous.programmeRunId !== next.programmeRunId) return {comparable: false, changed: null};
  const before = new Map((Array.isArray(previous.films) ? previous.films : []).map(film => [film.id, film.signature]));
  const after = new Map((Array.isArray(next.films) ? next.films : []).map(film => [film.id, film.signature]));
  let changed = 0;
  for (const [id, signature] of after) if (before.get(id) !== signature) changed += 1;
  for (const id of before.keys()) if (!after.has(id)) changed += 1;
  return {comparable: true, changed};
}

// The filter is validated before it is applied: an unknown value is an error, never "everything". An age filter keeps
// items whose age is at least that many days and items whose age is unknown: a missing clock never proves youth.
// `cause` is one cause. `causes` is an OR of several, and an empty array keeps nothing: an unpressed set is not "all".
// Passing both is `conflicting_cause`. `attention: 'now'` keeps only items whose `ownerAction.now` is true; omitted and
// `'all'` keep every item. The default key stays `|||` so an old single-cause cursor still names the same filter.
export function limboFilter(filter) {
  const kind = filter?.kind ?? null, subsystem = filter?.subsystem ?? null, cause = filter?.cause ?? null, minAgeDays = filter?.minAgeDays ?? null;
  const causes = filter && Object.prototype.hasOwnProperty.call(filter, 'causes') && filter.causes != null ? filter.causes : null;
  let attention = filter?.attention ?? null;
  if (attention === 'all' || attention === '') attention = null;
  if (kind !== null && !LIMBO_KINDS.includes(kind)) return {error: 'unknown_kind'};
  if (subsystem !== null && !LIMBO_SUBSYSTEMS.includes(subsystem)) return {error: 'unknown_subsystem'};
  if (cause !== null && !LIMBO_CAUSES.includes(cause)) return {error: 'unknown_cause'};
  if (causes !== null) {
    if (cause !== null) return {error: 'conflicting_cause'};
    if (!Array.isArray(causes) || causes.some(value => typeof value !== 'string' || !LIMBO_CAUSES.includes(value))) return {error: 'unknown_cause'};
  }
  if (attention !== null && attention !== 'now') return {error: 'unknown_attention'};
  if (minAgeDays !== null && (!Number.isInteger(minAgeDays) || minAgeDays < 0 || minAgeDays > LIMBO_AGE_MAX_DAYS)) return {error: 'invalid_age'};
  const unique = causes ? [...new Set(causes)].sort(limboText) : null;
  let key = [kind ?? '', subsystem ?? '', cause ?? '', minAgeDays ?? ''].join('|');
  if (unique) key += '~' + unique.join(',');
  if (attention === 'now') key += '@now';
  return {kind, subsystem, cause: unique ? null : cause, causes: unique, minAgeDays, attention, key};
}

export function filterLimboItems(items, filter) {
  const parsed = limboFilter(filter);
  if (parsed.error) return parsed;
  const kept = items.filter(item =>
    (parsed.kind === null || item.kind === parsed.kind)
    && (parsed.subsystem === null || item.subsystem === parsed.subsystem)
    && (parsed.causes ? parsed.causes.includes(item.cause) : (parsed.cause === null || item.cause === parsed.cause))
    && (parsed.attention !== 'now' || item.ownerAction?.now === true)
    && (parsed.minAgeDays === null || item.age.ms === null || item.age.ms >= parsed.minAgeDays * LIMBO_DAY));
  return {items: kept, key: parsed.key};
}

function limboEncode(payload) {
  const binary = Array.from(new TextEncoder().encode(JSON.stringify(payload)), byte => String.fromCharCode(byte)).join('');
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

// The contract, the filter key, the limit, the evaluation clock of the first page and the order key of the last item served.
// Anything else (another contract, filter or limit, a damaged value) is null.
export function limboCursor(raw, {key, limit}) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const padded = raw.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - raw.length % 4) % 4);
    const bytes = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (payload?.v !== LIMBO_INVENTORY_VERSION || payload.key !== key || payload.limit !== limit || !Number.isInteger(payload.now) || payload.now <= 0) return null;
    if (!Array.isArray(payload.last) || payload.last.length !== 6 || payload.last.some(part => typeof part !== 'string')) return null;
    return payload;
  } catch {
    return null;
  }
}

// The health model's order key of an item: severity, category, subsystem, subject kind, subject id, issue id.
const limboOrder = item => [item.severity, item.category, item.subsystem, item.kind, String(item.subjectId), item.id];
const limboIssue = ([severity, category, subsystem, kind, subject, id]) => ({severity, category, subsystem, subject: {kind, id: subject}, id});

// One page of an already filtered list in the health model's order; `compare` is that model's comparator. `limit` is
// required, an integer from 1 to 25. The next page starts strictly after the order key of the last item served, so an
// item that appears, leaves or changes elsewhere in the list never invalidates the cursor.
export function pageLimboItems(items, options) {
  if (!Array.isArray(items)) return {error: 'invalid_items'};
  const limit = options?.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMBO_LIMIT_MAX) return {error: 'invalid_limit'};
  const key = typeof options?.key === 'string' ? options.key : '';
  const compare = options.compare;
  let start = 0;
  let now = options.now;
  if (options.cursor !== undefined && options.cursor !== null) {
    const payload = limboCursor(options.cursor, {key, limit});
    if (!payload) return {error: 'stale_cursor'};
    now = payload.now;
    const last = limboIssue(payload.last);
    start = items.findIndex(item => compare(limboIssue(limboOrder(item)), last) > 0);
    if (start < 0) start = items.length;
  }
  const slice = items.slice(start, start + limit);
  const more = start + slice.length < items.length;
  return {items: slice, total: items.length, nextCursor: more ? limboEncode({v: LIMBO_INVENTORY_VERSION, key, limit, now, last: limboOrder(slice.at(-1)), ...(options.observed === true ? {o: 1} : {}), ...(options.unread?.length ? {u: options.unread} : {})}) : null};
}
