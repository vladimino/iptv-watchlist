// AIR-758 / ADR 0236 card S7 (Accepted), ADR 0242. The PURE part of the Canonical Person read model: the one display-name hierarchy (decision 6), the
// alias projection and the filmography cursor. No I/O, no clock, no storage. The D1 reader (src/canonical-person-reader.js) loads bounded rows and calls this.

import {candidateOfFact, compareCandidates, displayable, evidenceOf, rankOf, tierOf} from './person-name-policy.js';

// Decision 6: owner, credible external, validated provisional AI, missing (AIR-980: the historical bridge tier is retired). The ranking, the proof each tier needs and the mapping of a persisted fact to a candidate are the ONE
// shared leaf `person-name-policy.js` (the Person Enrichment writer, card S5, consumes the same functions); nothing here validates a name. The public `tier` is the decision 6 group.
export const NAME_TIERS = Object.freeze(['owner', 'external', 'ai']);
const GROUP = Object.freeze({owner: 'owner', wikidata_ru_label: 'external', tmdb_ru_translation: 'external', tmdb_aka: 'external', ai: 'ai'});
const STATUS = Object.freeze({owner: 'owner', external: 'external', ai: 'provisional'});

// One stored fact -> its decision 6 group, or null when it is NOT an accepted display name (it stays a searchable alias of type `unverified`): an English or unproven value, a bare external or AI row without the
// persisted proof of person-name-policy.js, a reviewed value of no known authority.
export function groupOfFact(fact) {
  const candidate = candidateOfFact(fact);
  return candidate && displayable(candidate) ? GROUP[tierOf(candidate)] : null;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The preferred display name of one Person from the facts of its member records. Deterministic and independent of input order: the rank of person-name-policy.js, then the NEWEST observation (the most recent
// owner decision wins across a merge, ADR 0236 decision 6), then record id, then value. A name is never derived from identity evidence.
// `original` is the original-alphabet name used as search and identity evidence; it is returned beside a missing name and is not the preferred value.
// `conflicts` keeps every other value of the SAME tier (never dropped, never promoted); `signal` is `owner_name_conflict` or `name_conflict` when there is one, the input of the later owner queue.
const acceptedFacts = facts => {
  const accepted = [];
  for (const fact of Array.isArray(facts) ? facts : []) {
    const candidate = candidateOfFact(fact);
    if (candidate && displayable(candidate)) accepted.push({candidate, fact});
  }
  return accepted.sort((a, b) => compareCandidates(a.candidate, b.candidate));
};
// The PERSISTED fact behind the preferred display (the same selection as preferredName), or null; Person Enrichment reads it as the stored display it may or may not replace (AIR-756).
export const topNameFact = facts => acceptedFacts(facts)[0]?.fact ?? null;
export function preferredName(facts, original = null) {
  const accepted = acceptedFacts(facts);
  const top = accepted[0];
  if (!top) return {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, sourceVersion: null, evidence: null, original, conflicts: [], signal: null};
  const seen = new Set([top.fact.value]);
  const conflicts = [];
  for (const item of accepted.slice(1)) {
    if (rankOf(item.candidate) !== rankOf(top.candidate) || seen.has(item.fact.value)) continue;
    seen.add(item.fact.value);
    conflicts.push({value: item.fact.value, source: item.fact.source ?? null, recordId: item.fact.recordId});
  }
  const group = GROUP[tierOf(top.candidate)];
  return {
    value: top.fact.value,
    status: STATUS[group],
    tier: group,
    source: top.fact.source ?? null,
    authority: top.fact.authority ?? null,
    recordId: top.fact.recordId,
    sourceVersion: top.fact.sourceVersion ?? null,
    evidence: evidenceOf(top.fact),
    original,
    conflicts,
    signal: conflicts.length ? (group === 'owner' ? 'owner_name_conflict' : 'name_conflict') : null,
  };
}

// The original-alphabet name: a `name` alias, preferring the type the source gave it (`original`, then `credit`), then the record id, then the value.
const ORIGINAL_TYPES = Object.freeze(['original', 'credit', 'legacy']);
// One persisted localization row (person_dimension or person_localization_source of a member record) -> the fact the name policy ranks. `language` proves the language
// from the value-bound evidence (the declaredLanguage of the localization source module), injected so this module stays pure. The S7 reader and the canonical credit selection share it.
const provenanceOf = text => { if (text == null) return null; try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; } };
export function nameFactOf(row, language) {
  const provenance = provenanceOf(row.provenance_json);
  const lang = language({value: row.value, provenance});
  if (row.origin === 'dimension') return {origin: 'dimension', recordId: row.record_id, status: row.status, source: row.source, authority: row.authority, value: row.value, language: lang, provenance, sourceVersion: null, observedAt: row.observed_at};
  return {origin: 'source', recordId: row.record_id, status: null, source: row.source, authority: null, value: row.value, language: lang, provenance, sourceVersion: row.source_version, observedAt: row.observed_at, scopeSpans: Number(row.scope_spans) === 1};
}
const NAME_FACT_COLUMNS = ['origin', 'record_id', 'status', 'source', 'authority', 'value', 'provenance_json', 'source_version', 'observed_at', 'scope_spans'];
// The dictionary status of an accepted name, as the Person dictionary reads publish it: an owner or external name is reviewed; an AI name stays provisional.
export const dictionaryNameStatus = status => (status === 'owner' || status === 'external' ? 'reviewed' : 'provisional');
// The display name of one canonical credit row of CREDIT_SELECTION_SQL (src/film-person-authority.js): the decision 6 preferred name of the holder over the facts of ALL its
// member records; a missing name keeps status `missing` and displays the original-alphabet name, as a legacy credit displays its alias. A legacy row (name_facts NULL)
// keeps the name the legacy selection resolved. Malformed facts are an unusable read, never a guessed name.
export function canonicalCreditName(row, language) {
  // ADR 0334: a stored row (person_display_name) holds what this function derives from the facts.
  if (row.stored_status != null) {
    const name = row.preferred_name ?? null, original = row.stored_original ?? null;
    return {name: name ?? original, status: row.stored_status, accepted: name, original, conflicts: JSON.parse(row.conflicts_json)};
  }
  if (row.name_facts == null) return {name: row.name ?? null, status: null};
  const facts = JSON.parse(row.name_facts), first = row.original == null ? null : JSON.parse(row.original);
  if (!Array.isArray(facts) || (first !== null && !Array.isArray(first))) throw new TypeError('canonical_credit_name_malformed');
  const original = first ? originalName([{kind: 'name', value: first[0], type: first[1], recordId: first[2]}]) : null;
  const preferred = preferredName(facts.map(item => nameFactOf(Object.fromEntries(NAME_FACT_COLUMNS.map((key, index) => [key, item[index]])), language)), original);
  return {name: preferred.value ?? original, status: preferred.status, accepted: preferred.status==='missing'?null:preferred.value ?? null, original, conflicts: preferred.conflicts||[]};
}

// AIR-1013: a Person joined from a Letterboxd and a TMDB record keeps showing the Russian spelling TMDB gave as its `name`; otherwise the record id alone would prefer the Latin Letterboxd one. This orders only the
// fallback of a Person without an accepted name; the same order is in `PERSON_ORIGINAL_SQL` and in the Person reader.
const tmdbRussian = item => (/^person:tmdb_/.test(item.recordId) && /[А-Яа-яЁё]/.test(item.value) ? 0 : 1);
export function originalName(aliases) {
  const names = (Array.isArray(aliases) ? aliases : []).filter(item => item && item.kind === 'name' && typeof item.value === 'string' && item.value);
  const rank = item => { const index = ORIGINAL_TYPES.indexOf(item.type); return index === -1 ? ORIGINAL_TYPES.length : index; };
  names.sort((a, b) => tmdbRussian(a) - tmdbRussian(b) || rank(a) - rank(b) || byText(a.recordId, b.recordId) || byText(a.value, b.value));
  return names[0]?.value ?? null;
}

// The search and display alias list: the original, every stored alias and every accepted localization value, one entry per folded value, each keeping its
// provenance of the first contributor (deterministic order). The preferred value is listed too, flagged `preferred`, so a search finds either spelling.
export const foldName = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
// AIR-1320. May the owner edit or delete this name (not the main one: the main owner name always may)? `contributors`: every stored row of one value, `{source, fact?}` (`fact` marks a localization row:
// `owner` or `other`). A variant the owner added: yes. A name `prefer` replaced, or an owner localization: only when no source holds the value too. A source name is never the owner's to delete.
export function ownerNameRemovable(contributors) {
  const list = Array.isArray(contributors) ? contributors : [];
  if (list.some(item => !item.fact && item.source === 'owner')) return true;
  const owns = item => (item.fact ? item.fact === 'owner' : item.source === 'previous');
  return list.some(owns) && list.every(item => owns(item) || (!item.fact && item.source === 'previous'));
}
export function projectAliases({aliases, facts, preferred}) {
  const items = [];
  for (const item of Array.isArray(aliases) ? aliases : []) if (item && typeof item.value === 'string' && item.value) items.push({value: item.value, kind: item.kind ?? 'name', source: item.source ?? null, language: item.language ?? null, type: item.type ?? null, recordId: item.recordId ?? null, observedAt: item.observedAt ?? null, accepted: false});
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (!fact || typeof fact.value !== 'string' || !fact.value.trim()) continue;
    const tier = groupOfFact(fact);
    // An unverified value is searchable evidence, never a display name.
    items.push({value: fact.value, kind: 'name', source: fact.source ?? null, language: tier ? 'ru' : null, type: tier ?? 'unverified', recordId: fact.recordId, observedAt: fact.observedAt ?? null, accepted: tier !== null, fact: fact.authority === 'owner' ? 'owner' : 'other'});
  }
  items.sort((a, b) => byText(foldName(a.value), foldName(b.value)) || (a.accepted === b.accepted ? 0 : a.accepted ? -1 : 1) || byText(a.recordId || '', b.recordId || '') || byText(a.source || '', b.source || '') || byText(a.value, b.value));
  // The owner's mark of any contributor of a value survives the choice of the listed one.
  const marks = new Map();
  for (const item of items) if (item.source === 'owner' || item.source === 'previous') { const key = foldName(item.value); if (marks.get(key) !== 'owner') marks.set(key, item.source); }
  // AIR-1320: what the owner may edit or delete, judged over every contributor of the value.
  const contributors = new Map();
  for (const item of items) { const key = foldName(item.value); contributors.set(key, [...(contributors.get(key) || []), item]); }
  // When the owner added a value, named the Person with it, or replaced it: the card's journal is derived from these stored times.
  const times = new Map();
  for (const item of items) {
    const field = item.source === 'previous' ? 'previousAt' : item.source === 'owner' ? (item.accepted ? 'namedAt' : 'addedAt') : null;
    if (!field || !item.observedAt) continue;
    const key = foldName(item.value), own = times.get(key) || {};
    if (!own[field] || own[field] < item.observedAt) own[field] = item.observedAt;
    times.set(key, own);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = foldName(item.value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const mark = marks.get(key);
    const {fact, ...listed} = item;
    out.push({...listed, ...times.get(key), ...(mark && mark !== item.source ? {mark} : {}), ...(ownerNameRemovable(contributors.get(key)) ? {removable: true} : {}), preferred: Boolean(preferred?.value) && foldName(preferred.value) === key});
  }
  return out;
}

// ---- the primary portrait (AIR-757, ADR 0236 decision 8) ----
// One effective portrait per Person, projected deterministically from the per-record source rows of its member records: a validated-license
// `present` row first (a row is stored `present` only after its source license/attribution was validated at acquisition), then the source rank
// (TMDB before Wikidata/Commons), then the oldest observation, then the record id. An `unusable` row is reported as the portrait's status with
// its license evidence and NO reference (it is never displayed); with only `absent` rows (or none at all) the status is `absent`. The projection
// is pure and order-independent; the D1 reader loads the rows through the current membership, so a merge picks the best row of its members and a
// split returns each record's own row - another record's portrait is never inherited because the rows are keyed by record_id.
export const PORTRAIT_SOURCE_RANK = Object.freeze({tmdb: 0, wikidata: 1});
export function effectivePortrait(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row.recordId === 'string' && row.recordId && PORTRAIT_SOURCE_RANK[row.source] !== undefined && ['present', 'absent', 'unusable'].includes(row.status));
  const ordered = [...list].sort((a, b) => PORTRAIT_SOURCE_RANK[a.source] - PORTRAIT_SOURCE_RANK[b.source] || byText(a.observedAt || '', b.observedAt || '') || byText(a.recordId, b.recordId) || byText(a.status, b.status));
  const present = ordered.find(row => row.status === 'present' && typeof row.reference === 'string' && row.reference);
  if (present) return {reference: present.reference, source: present.source, license: present.license ?? null, attribution: present.attribution ?? null, licenseUrl: present.licenseUrl ?? null, status: 'present', recordId: present.recordId};
  const unusable = ordered.find(row => row.status === 'unusable');
  if (unusable) return {reference: null, source: unusable.source, license: unusable.license ?? null, attribution: unusable.attribution ?? null, licenseUrl: unusable.licenseUrl ?? null, status: 'unusable', recordId: unusable.recordId};
  const absent = ordered[0] || null;
  return {reference: null, source: absent ? absent.source : null, license: null, attribution: null, licenseUrl: null, status: 'absent', recordId: absent ? absent.recordId : null};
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
export function pageLimit(value){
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
