// AIR-982 (ADR 0270 decision 3, slice S1): the pure builder of the derived Person search index rows and the D1 statement plan that replaces one Person's rows as a unit.
//
// OFFLINE and INERT: no Worker, browser or Admin path imports it yet (S2 calls it from every Person writer, S3 from the reconciler, S4 reads the rows). It is the one place that
// knows the row shapes of migrations/staged/person-search-index.sql. It reads no storage, makes no external call and decides no identity: a normalized name is a search key,
// never a Person identity, and `person_id` is only the pointer to the canonical Person. The fold is the Film fold (`normalizeFilmSearchText`, ADR 0243 decision 2): no fourth variant.
//
// buildPersonSearchRows({personId, preferredName, originalName, nameFacts, aliases}) -> {personId, names, terms, sort}
//   The name set is a pure function of authority, passed by the caller and never read back from the index: `preferredName` (the OUTPUT of the S7 `preferredName`), `originalName`
//   (the original-alphabet name), `nameFacts` [{value, tier}] (accepted name facts of every member record; tier is owner, external, ai, historical_bridge or unverified) and
//   `aliases` [{recordId, kind, value, source}] (stored `person_record_alias` rows of kind name). The builder does not select a display name and decides no conflict.
//   Fixed priority order (the order is the contract, whatever order a caller or the reconciler lists the inputs in): preferred name, original name, name facts by (tier rank,
//   normalized text), aliases by (recordId, kind, value, source) in code point order. Names are normalized, coalesced (one normalized name from several sources is ONE name with the
//   union of SRC_* bits) and numbered 0.. in that order. At most PERSON_SEARCH_MAX_NAMES (64) distinct names are indexed; the rest are NOT indexed and the Person is marked
//   `indexed_partial` in its sort row. A name longer than PERSON_SEARCH_NAME_CHARS (120) normalized code points is cut for term generation (cut at 120, trailing space removed); the
//   verification against the stored full text is the reader's. Rows per name: one `name`, at most 118 `gram` (distinct trigrams in code points, none spanning a space) and at most
//   PERSON_SEARCH_TOKEN_CAP (20) `token` rows (the first 20 distinct words).
//   sort: the normalized preferred name, else the normalized original name (the display rule of a `missing` preferred name), else an unnamed Person (sorts last by person_id).
//   The result is a pure function of the name set: the same input always gives the same rows in the same order.
// planPersonSearchReplace(rows) -> [{sql, params}]
//   The unit replacement: delete the term rows, delete the sort row, insert the sort row, insert the term rows in chunks of 20 (100 bound parameters). Fixed SQL with `?` placeholders; every
//   statement is checked against the provider limits and refused with a typed RangeError (nothing is truncated).
import {normalizeFilmSearchText} from './film-search.js';

// The contract version of the unit this builder produces. Raise it with any change that makes a stored unit differ: a parity pass made under another version cannot open the marker.
// The same holds for the rules outside this file that feed the unit; tests/person-search-index-inputs-golden.mjs guards them (runbook person-search-index-backfill.md, "After a change of the unit rules").
export const PERSON_SEARCH_BUILDER_VERSION = 1;
export const PERSON_SEARCH_SRC_PREFERRED = 1;
export const PERSON_SEARCH_SRC_FACT = 2;
export const PERSON_SEARCH_SRC_ORIGINAL = 4;
export const PERSON_SEARCH_SRC_ALIAS = 8;
// The bounds of ADR 0270 decision 3 (provisional there, measured by S1: tests/person-search-index-unit-batch.mjs; the 64-name cap fits one fenced batch, so it is not lowered).
export const PERSON_SEARCH_MAX_NAMES = 64;
export const PERSON_SEARCH_NAME_CHARS = 120;
export const PERSON_SEARCH_GRAM_CAP = PERSON_SEARCH_NAME_CHARS - 2;
export const PERSON_SEARCH_TOKEN_CAP = 20;
// The contract bound of the unit (ADR 0270): 64 x (1 + 118 + 20) + 1 = 8 897. It is an upper bound of the formula; the rows a name can really reach are fewer
// (one long word gives 1 + 118 + 1, twenty words give far fewer grams), see PERSON_SEARCH_REACHABLE_UNIT_ROWS.
export const PERSON_SEARCH_UNIT_ROW_BOUND = PERSON_SEARCH_MAX_NAMES * (1 + PERSON_SEARCH_GRAM_CAP + PERSON_SEARCH_TOKEN_CAP) + 1;
export const PERSON_SEARCH_REACHABLE_UNIT_ROWS = PERSON_SEARCH_MAX_NAMES * (1 + PERSON_SEARCH_GRAM_CAP + 1) + 1;
export const D1_MAX_BOUND_PARAMETERS = 100;
export const D1_MAX_STATEMENT_BYTES = 100000;
export const D1_MAX_ROW_BYTES = 2000000;

const TERM_COLUMNS = 5;
const SORT_COLUMNS = 4;
const TIER_RANK = {owner: 0, external: 1, ai: 2, historical_bridge: 3};
const encoder = new TextEncoder();

function compareCodePoints(a, b) {
  const left = Array.from(String(a));
  const right = Array.from(String(b));
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const diff = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (diff) return diff;
  }
  return left.length - right.length;
}

function cut(text) {
  const points = Array.from(text);
  return points.length <= PERSON_SEARCH_NAME_CHARS ? text : points.slice(0, PERSON_SEARCH_NAME_CHARS).join('').trimEnd();
}

export function buildPersonSearchRows({personId, preferredName = null, originalName = null, nameFacts = [], aliases = []} = {}) {
  if (typeof personId !== 'string' || !/^person:./.test(personId)) throw new TypeError('person_search_index_person_id');
  const preferred = typeof preferredName === 'string' ? normalizeFilmSearchText(preferredName) : '';
  const original = typeof originalName === 'string' ? normalizeFilmSearchText(originalName) : '';
  const candidates = [];
  if (preferred) candidates.push([preferred, PERSON_SEARCH_SRC_PREFERRED]);
  if (original) candidates.push([original, PERSON_SEARCH_SRC_ORIGINAL]);
  const facts = [];
  for (const fact of Array.isArray(nameFacts) ? nameFacts : []) {
    const text = typeof fact?.value === 'string' ? normalizeFilmSearchText(fact.value) : '';
    if (text) facts.push({text, rank: Object.hasOwn(TIER_RANK, fact.tier) ? TIER_RANK[fact.tier] : 4});
  }
  facts.sort((a, b) => a.rank - b.rank || compareCodePoints(a.text, b.text));
  for (const fact of facts) candidates.push([fact.text, PERSON_SEARCH_SRC_FACT]);
  const stored = [];
  for (const alias of Array.isArray(aliases) ? aliases : []) {
    const text = typeof alias?.value === 'string' ? normalizeFilmSearchText(alias.value) : '';
    if (text) stored.push({text, key: [alias.recordId, alias.kind, alias.value, alias.source].map(part => String(part ?? ''))});
  }
  stored.sort((a, b) => {
    for (let i = 0; i < 4; i += 1) {
      const diff = compareCodePoints(a.key[i], b.key[i]);
      if (diff) return diff;
    }
    return 0;
  });
  for (const alias of stored) candidates.push([alias.text, PERSON_SEARCH_SRC_ALIAS]);

  // Coalesce in priority order. A distinct name beyond the cap is not indexed (partial); a repeat of an indexed name only widens its mask.
  const names = [];
  const byText = new Map();
  let partial = 0;
  const dropped = new Set();
  for (const [text, bit] of candidates) {
    const known = byText.get(text);
    if (known) {
      known.srcMask |= bit;
      continue;
    }
    if (dropped.has(text)) continue;
    if (names.length >= PERSON_SEARCH_MAX_NAMES) {
      dropped.add(text);
      partial = 1;
      continue;
    }
    const name = {nameId: names.length, text, srcMask: bit};
    byText.set(text, name);
    names.push(name);
  }

  const terms = [];
  for (const name of names) {
    const text = cut(name.text);
    terms.push({kind: 'name', term: text, personId, nameId: name.nameId, srcMask: name.srcMask});
    const points = Array.from(text);
    const grams = new Set();
    for (let index = 0; index + 3 <= points.length; index += 1) {
      const gram = points.slice(index, index + 3).join('');
      if (!gram.includes(' ')) grams.add(gram);
    }
    for (const gram of grams) terms.push({kind: 'gram', term: gram, personId, nameId: name.nameId, srcMask: name.srcMask});
    for (const word of [...new Set(text.split(' '))].slice(0, PERSON_SEARCH_TOKEN_CAP)) terms.push({kind: 'token', term: word, personId, nameId: name.nameId, srcMask: name.srcMask});
  }
  const key = cut(preferred || original);
  return {personId, names, terms, sort: {personId, sortKey: key, unnamed: key ? 0 : 1, indexedPartial: partial}};
}

const utf8Bytes = text => encoder.encode(text).length;

function checked(sql, params) {
  if (params.length > D1_MAX_BOUND_PARAMETERS) throw new RangeError('person_search_index_too_many_parameters');
  if (utf8Bytes(sql) > D1_MAX_STATEMENT_BYTES) throw new RangeError('person_search_index_statement_too_large');
  for (const value of params) if (typeof value === 'string' && utf8Bytes(value) > D1_MAX_ROW_BYTES) throw new RangeError('person_search_index_row_too_large');
  const width = /^INSERT INTO person_search_term/.test(sql) ? TERM_COLUMNS : /^INSERT INTO person_search_sort/.test(sql) ? SORT_COLUMNS : 0;
  if (width) for (let start = 0; start < params.length; start += width) {
    let row = 0;
    for (const value of params.slice(start, start + width)) row += typeof value === 'string' ? utf8Bytes(value) : 8;
    if (row > D1_MAX_ROW_BYTES) throw new RangeError('person_search_index_row_too_large');
  }
  return {sql, params};
}

export function planPersonSearchReplace(rows) {
  const {personId, terms, sort} = rows;
  const plan = [
    checked('DELETE FROM person_search_term WHERE person_id = ?', [personId]),
    checked('DELETE FROM person_search_sort WHERE person_id = ?', [personId]),
    checked('INSERT INTO person_search_sort (person_id, sort_key, unnamed, indexed_partial) VALUES (?, ?, ?, ?)', [personId, sort.sortKey, sort.unnamed, sort.indexedPartial]),
  ];
  const head = 'INSERT INTO person_search_term (kind, term, person_id, name_id, src_mask) VALUES ';
  const perStatement = Math.floor(D1_MAX_BOUND_PARAMETERS / TERM_COLUMNS);
  for (let start = 0; start < terms.length; start += perStatement) {
    const chunk = terms.slice(start, start + perStatement);
    plan.push(checked(head + chunk.map(() => '(?, ?, ?, ?, ?)').join(', '), chunk.flatMap(row => [row.kind, row.term, row.personId, row.nameId, row.srcMask])));
  }
  return plan;
}
