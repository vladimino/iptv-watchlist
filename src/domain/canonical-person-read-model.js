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

// One stored localization fact of one source record -> its tier, or null when it is not an accepted display name.
// `fact`: {recordId, status, source, authority, value, observedAt?, origin: 'dimension'|'source'}.
//  - person_dimension (the legacy per-record state): reviewed + owner authority is the owner; reviewed + dictionary is the historical bridge;
//    provisional + ai is AI; any other accepted value is an external one.
//  - person_localization_source (automatic candidates only): source `ai` is AI, every other source is external. It can never be owner or dictionary.
export function tierOf(fact) {
  if (!fact || typeof fact.value !== 'string' || !fact.value.trim()) return null;
  if (fact.origin === 'source') return fact.source === 'ai' ? 'ai' : 'external';
  if (fact.status === 'reviewed') {
    if (fact.authority === 'owner') return 'owner';
    if (fact.authority === 'dictionary' || fact.source === 'dictionary') return 'historical_bridge';
    return 'external';
  }
  if (fact.status === 'provisional') return fact.source === 'ai' ? 'ai' : fact.source === 'dictionary' ? 'historical_bridge' : 'external';
  return null;
}

const tierIndex = tier => NAME_TIERS.indexOf(tier);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The preferred display name of one Person from the facts of its member records. Deterministic and independent of input order:
// tier, then (external only) source order, then the oldest observation, then record id, then value. A name is never derived from identity evidence.
// `original` is the original-alphabet name used as search and identity evidence; it is returned beside a missing name and is not the preferred value.
export function preferredName(facts, original = null) {
  const accepted = [];
  for (const fact of Array.isArray(facts) ? facts : []) {
    const tier = tierOf(fact);
    if (tier) accepted.push({tier, fact});
  }
  accepted.sort((a, b) => tierIndex(a.tier) - tierIndex(b.tier)
    || (a.tier === 'external' ? externalRank(a.fact.source) - externalRank(b.fact.source) : 0)
    || byText(a.fact.observedAt || '￿', b.fact.observedAt || '￿')
    || byText(a.fact.recordId, b.fact.recordId)
    || byText(a.fact.value, b.fact.value));
  const top = accepted[0];
  if (!top) return {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, original, conflicts: []};
  // Two different values of the SAME tier are never dropped: the others are reported as conflicts and stay aliases.
  const conflicts = accepted.slice(1).filter(item => item.tier === top.tier && item.fact.value !== top.fact.value).map(item => ({value: item.fact.value, source: item.fact.source ?? null, recordId: item.fact.recordId}));
  return {
    value: top.fact.value,
    status: top.tier === 'owner' ? 'owner' : top.tier === 'external' ? 'external' : top.tier === 'ai' ? 'provisional' : 'historical',
    tier: top.tier,
    source: top.fact.source ?? null,
    authority: top.fact.authority ?? null,
    recordId: top.fact.recordId,
    original,
    conflicts,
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
    const tier = tierOf(fact);
    if (tier) items.push({value: fact.value, kind: 'name', source: fact.source ?? null, language: 'ru', type: tier, recordId: fact.recordId, observedAt: fact.observedAt ?? null, accepted: true});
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

// ---- the filmography cursor ----
// Opaque, URL-safe, bound to the REQUESTED Person id and the role filter, and carrying only the last film id of the previous page. The keyset is the film id,
// so a merge, a split or a redirect between two pages cannot skip or repeat a Film: the next page resolves the Person again and continues after that id.
export const FILMOGRAPHY_DEFAULT_LIMIT = 50;
export const FILMOGRAPHY_MAX_LIMIT = 100;
export const ROLES = Object.freeze(['director', 'actor']);

const b64 = text => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = text => {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return new TextDecoder().decode(Uint8Array.from(atob(padded), char => char.charCodeAt(0)));
};
export function encodeCursor({personId, role, after}) {
  return b64(JSON.stringify({v: 1, p: personId, r: role ?? null, a: after}));
}
// Returns {personId, role, after} or null for anything that is not exactly a cursor this module issued.
export function decodeCursor(token) {
  if (typeof token !== 'string' || !token || token.length > 1200 || /[^A-Za-z0-9_-]/.test(token)) return null;
  let value;
  try { value = JSON.parse(unb64(token)); } catch { return null; }
  if (!value || typeof value !== 'object' || value.v !== 1 || typeof value.p !== 'string' || !value.p || typeof value.a !== 'string' || !value.a) return null;
  if (value.r !== null && !ROLES.includes(value.r)) return null;
  return {personId: value.p, role: value.r, after: value.a};
}
export function pageLimit(value) {
  if (value === undefined || value === null) return FILMOGRAPHY_DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > FILMOGRAPHY_MAX_LIMIT) return null;
  return value;
}

// Merges the per-role ascending film-id lists (each fetched with limit + 1 rows after the cursor) into ONE page of distinct Films, each with every role.
// Correct because each list holds its smallest ids after the cursor: a Film inside the first limit + 1 distinct ids overall is inside every list that has it.
export function mergeRoleLists(lists, limit) {
  const roles = new Map();
  for (const [role, ids] of Object.entries(lists || {})) for (const id of ids) { if (!roles.has(id)) roles.set(id, new Set()); roles.get(id).add(role); }
  const ordered = [...roles.keys()].sort(byText);
  const page = ordered.slice(0, limit).map(filmId => ({filmId, roles: ROLES.filter(role => roles.get(filmId).has(role))}));
  return {page, hasMore: ordered.length > limit};
}
