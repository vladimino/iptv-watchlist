// AIR-758 / ADR 0236 card S7 (Accepted), ADR 0242. The PURE part of the Canonical Person read model: the one display-name hierarchy (decision 6), the
// alias projection and the filmography cursor. No I/O, no clock, no storage. The D1 reader (src/canonical-person-reader.js) loads bounded rows and calls this.

// Decision 6: owner, credible external, validated provisional AI, historical bridge, missing. Exactly this order everywhere.
export const NAME_TIERS = Object.freeze(['owner', 'external', 'ai', 'historical_bridge']);
// Credible external sources in the order of decision 6: Wikidata `ru` label, TMDB person `translations`, TMDB `also_known_as`. An unlisted automatic
// source is still external but ranks after the listed ones; it never outranks them and never reaches the owner tier.
export const EXTERNAL_SOURCE_ORDER = Object.freeze(['wikidata', 'tmdb_translation', 'tmdb_also_known_as']);

const externalRank = source => {
  const index = EXTERNAL_SOURCE_ORDER.indexOf(source);
  return index === -1 ? EXTERNAL_SOURCE_ORDER.length : index;
};

// One stored localization fact of one source record -> its tier, or null when it is NOT an accepted display name.
// `fact`: {recordId, status, source, authority, value, language, observedAt, origin: 'dimension'|'source'}. `language` is `'ru'` ONLY when the reader proved it with the existing
// value-bound evidence of the automatic localization source module (`declaredLanguage`: explicit language, the value itself and a Russian letter). A source name, a cache label or Cyrillic alone is never proof.
//  - owner: person_dimension `reviewed` with owner authority. Any non-empty value, the owner's own decision.
//  - external: a credible source of decision 6 (EXTERNAL_SOURCE_ORDER) AND value-bound Russian evidence. An unlisted source token (`legacy`, `epg`, ...) or a value without evidence is never external.
//  - ai: source `ai` with a Russian letter AND the validation provenance of the Person Enrichment AI writer (AIR-756, ADR 0236 decision 7): a non-empty `model` and `promptVersion` in the stored provenance, the evidence that the
//    value passed the item-by-item validation of that writer (src/person-enrichment-ai.js validateBatch) before it was stored. A raw `ai` row with no such provenance (a legacy or hand-written row) is NOT validated AI:
//    it stays a searchable `unverified` alias. The reader never validates a model answer itself; it only refuses to promote a value that carries no proof it was validated.
//  - historical_bridge: a dictionary value (reviewed or provisional). It stays historical and never outranks anything above it.
//  - null: every other value (an English name, an unverified candidate, a reviewed value of no known authority). It is not a display name; it stays a searchable alias (`unverified`).
const RUSSIAN_LETTER = /[\u0430-\u044f\u0451]/i;
const present = value => typeof value === 'string' && value.trim().length > 0;
export const validatedAi = fact => Boolean(fact) && typeof fact.value === 'string' && RUSSIAN_LETTER.test(fact.value) && present(fact.provenance?.model) && present(fact.provenance?.promptVersion);
export function tierOf(fact) {
  if (!fact || typeof fact.value !== 'string' || !fact.value.trim()) return null;
  const external = () => (EXTERNAL_SOURCE_ORDER.includes(fact.source) && fact.language === 'ru' ? 'external' : null);
  if (fact.origin === 'source') return fact.source === 'ai' ? (validatedAi(fact) ? 'ai' : null) : external();
  if (fact.status === 'reviewed') {
    if (fact.authority === 'owner') return 'owner';
    return fact.authority === 'dictionary' || fact.source === 'dictionary' ? 'historical_bridge' : null;
  }
  if (fact.status === 'provisional') {
    if (fact.source === 'ai') return validatedAi(fact) ? 'ai' : null;
    return fact.source === 'dictionary' ? 'historical_bridge' : external();
  }
  return null;
}

// The provenance the read contract keeps beside a name (never dropped): the model and prompt version of a validated AI value, the declared language of an external one, the source version of the stored row.
const EVIDENCE_KEYS = Object.freeze(['model', 'promptVersion', 'confidence', 'language', 'languageBasis']);
function evidenceOf(fact) {
  const out = {};
  for (const key of EVIDENCE_KEYS) if (fact.provenance && Object.hasOwn(fact.provenance, key)) out[key] = fact.provenance[key];
  return Object.keys(out).length ? out : null;
}
const tierIndex = tier => NAME_TIERS.indexOf(tier);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const clock = value => { const ms = Date.parse(value); return Number.isFinite(ms) ? ms : 0; };

// The preferred display name of one Person from the facts of its member records. Deterministic and independent of input order:
// tier, then (external only) source order, then the NEWEST observation (the most recent owner decision wins across a merge, ADR 0236 decision 6; the same newer-first rule
// as resolveLocalization), then record id, then value. A name is never derived from identity evidence.
// `original` is the original-alphabet name used as search and identity evidence; it is returned beside a missing name and is not the preferred value.
// `conflicts` keeps every other value of the SAME tier (never dropped, never promoted); `signal` is `owner_name_conflict` or `name_conflict` when there is one, the input of the later owner queue.
export function preferredName(facts, original = null) {
  const accepted = [];
  for (const fact of Array.isArray(facts) ? facts : []) {
    const tier = tierOf(fact);
    if (tier) accepted.push({tier, fact});
  }
  accepted.sort((a, b) => tierIndex(a.tier) - tierIndex(b.tier)
    || (a.tier === 'external' ? externalRank(a.fact.source) - externalRank(b.fact.source) : 0)
    || clock(b.fact.observedAt) - clock(a.fact.observedAt)
    || byText(a.fact.recordId, b.fact.recordId)
    || byText(a.fact.value, b.fact.value));
  const top = accepted[0];
  if (!top) return {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, sourceVersion: null, evidence: null, original, conflicts: [], signal: null};
  const seen = new Set([top.fact.value]);
  const conflicts = [];
  for (const item of accepted.slice(1)) {
    if (item.tier !== top.tier || seen.has(item.fact.value)) continue;
    seen.add(item.fact.value);
    conflicts.push({value: item.fact.value, source: item.fact.source ?? null, recordId: item.fact.recordId});
  }
  return {
    value: top.fact.value,
    status: top.tier === 'owner' ? 'owner' : top.tier === 'external' ? 'external' : top.tier === 'ai' ? 'provisional' : 'historical',
    tier: top.tier,
    source: top.fact.source ?? null,
    authority: top.fact.authority ?? null,
    recordId: top.fact.recordId,
    sourceVersion: top.fact.sourceVersion ?? null,
    evidence: evidenceOf(top.fact),
    original,
    conflicts,
    signal: conflicts.length ? (top.tier === 'owner' ? 'owner_name_conflict' : 'name_conflict') : null,
  };
}

// The original-alphabet name: a `name` alias, preferring the type the source gave it (`original`, then `credit`), then the record id, then the value.
const ORIGINAL_TYPES = Object.freeze(['original', 'credit', 'legacy']);
export function originalName(aliases) {
  const names = (Array.isArray(aliases) ? aliases : []).filter(item => item && item.kind === 'name' && typeof item.value === 'string' && item.value);
  const rank = item => { const index = ORIGINAL_TYPES.indexOf(item.type); return index === -1 ? ORIGINAL_TYPES.length : index; };
  names.sort((a, b) => rank(a) - rank(b) || byText(a.recordId, b.recordId) || byText(a.value, b.value));
  return names[0]?.value ?? null;
}

// The search and display alias list: the original, every stored alias and every accepted localization value, one entry per folded value, each keeping its
// provenance of the first contributor (deterministic order). The preferred value is listed too, flagged `preferred`, so a search finds either spelling.
export const foldName = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
export function projectAliases({aliases, facts, preferred}) {
  const items = [];
  for (const item of Array.isArray(aliases) ? aliases : []) if (item && typeof item.value === 'string' && item.value) items.push({value: item.value, kind: item.kind ?? 'name', source: item.source ?? null, language: item.language ?? null, type: item.type ?? null, recordId: item.recordId ?? null, observedAt: item.observedAt ?? null, accepted: false});
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (!fact || typeof fact.value !== 'string' || !fact.value.trim()) continue;
    const tier = tierOf(fact);
    // An unverified value is searchable evidence, never a display name.
    items.push({value: fact.value, kind: 'name', source: fact.source ?? null, language: tier ? 'ru' : null, type: tier ?? 'unverified', recordId: fact.recordId, observedAt: fact.observedAt ?? null, accepted: tier !== null});
  }
  items.sort((a, b) => byText(foldName(a.value), foldName(b.value)) || (a.accepted === b.accepted ? 0 : a.accepted ? -1 : 1) || byText(a.recordId || '', b.recordId || '') || byText(a.source || '', b.source || '') || byText(a.value, b.value));
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = foldName(item.value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({...item, preferred: Boolean(preferred?.value) && foldName(preferred.value) === key});
  }
  return out;
}

// ---- cursors ----
// Opaque, URL-safe, bound to the REQUESTED Person id, the role filter, the kind of list and the MEMBERSHIP of the Person at the first page (`m`: a digest of the resolved Person id and
// its member record ids). It carries only the last key of the previous page. The reads are live keyset reads, not snapshots: a credit or alias written after the first page that sorts before
// the cursor is not served on a later page (a restart sees it). A change of MEMBERSHIP (a merge, a split, a redirect) changes the digest, and the next page is refused as stale (`person_cursor_stale`):
// the caller restarts from the first page, so a traversal never claims completeness over two different memberships.
export const PAGE_DEFAULT_LIMIT = 50;
// 90, not 100: the page probe binds the Person id, the film ids and the redirect lookup binds the film ids, and D1 allows 100 bound parameters per statement.
export const PAGE_MAX_LIMIT = 90;
export const FILMOGRAPHY_DEFAULT_LIMIT = PAGE_DEFAULT_LIMIT;
export const FILMOGRAPHY_MAX_LIMIT = PAGE_MAX_LIMIT;
export const ROLES = Object.freeze(['director', 'actor']);
const CURSOR_KINDS = Object.freeze(['film', 'alias']);

const b64 = text => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = text => {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return new TextDecoder().decode(Uint8Array.from(atob(padded), char => char.charCodeAt(0)));
};
// The membership of one Person: its resolved id and its member record ids (sorted). Two memberships are the same only when both are.
export async function membershipDigest(personId, recordIds) {
  const text = JSON.stringify([personId, [...recordIds].sort()]);
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(bytes.slice(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
}
export function encodeCursor({kind = 'film', personId, role = null, after, member}) {
  return b64(JSON.stringify({v: 2, k: kind, p: personId, r: role, a: after, m: member}));
}
// Returns {kind, personId, role, after, member} or null for anything that is not exactly a cursor this module issued.
export function decodeCursor(token) {
  if (typeof token !== 'string' || !token || token.length > 2600 || /[^A-Za-z0-9_-]/.test(token)) return null;
  let value;
  try { value = JSON.parse(unb64(token)); } catch { return null; }
  if (!value || typeof value !== 'object' || value.v !== 2 || !CURSOR_KINDS.includes(value.k) || typeof value.p !== 'string' || !value.p || typeof value.a !== 'string' || !value.a) return null;
  if (typeof value.m !== 'string' || !/^[0-9a-f]{16}$/.test(value.m)) return null;
  if (value.r !== null && !ROLES.includes(value.r)) return null;
  return {kind: value.k, personId: value.p, role: value.r, after: value.a, member: value.m};
}
export function pageLimit(value) {
  if (value === undefined || value === null) return PAGE_DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > PAGE_MAX_LIMIT) return null;
  return value;
}

// Merges the per-role ascending film-id lists (each fetched with limit + 1 ids after the cursor) into ONE page of distinct Films.
// Correct because each list holds its smallest ids after the cursor: a Film inside the first limit + 1 distinct ids overall is inside every list that has it.
// The roles of a Film are NOT taken from here: the role filter decides INCLUSION only, and the reader loads every role of the page's Films.
export function mergeFilmIds(lists, limit) {
  const ids = new Set();
  for (const list of Object.values(lists || {})) for (const id of list) ids.add(id);
  const ordered = [...ids].sort(byText);
  return {page: ordered.slice(0, limit), hasMore: ordered.length > limit};
}
