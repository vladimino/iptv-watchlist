// AIR-780 (ADR 0243 decision 3, slice S2): the pure builder of the derived Film search index rows and the D1 statement plan that replaces one Film's rows as a unit.
//
// OFFLINE and INERT: no Worker, browser or Admin path imports it yet (S3 calls it from every inventory writer, S3b from the reconciler, S5 reads the rows).
// It is the one place that knows the row shapes of migrations/0060_film_search_index.sql. It reads no storage, makes no external call and decides no identity:
// a normalized name is a search key, never a Film identity, and `film_id` is only the pointer to the canonical Film.
//
// buildFilmSearchRows({filmId, displayTitle, originalTitle, aliases}) -> {filmId, names, terms, sort}
//   The authoritative name set is the title projection (`displayTitle`: the OUTPUT of the canonical title resolution, passed by the caller, never read back from
//   the index), `film.original_title` and every alias. Names are normalized with the S1 fold and coalesced: the same normalized name from several sources is ONE name
//   (one name_id) whose src_mask is the union of SRC_TITLE (1), SRC_ORIGINAL (2) and SRC_ALIAS (4). name_id is a DETERMINISTIC ordinal of the name set, not of the
//   caller's enumeration order: the display title is 0, the original title next when it is a distinct name, then every other alias name in ascending code point
//   order of its normalized text. So the same authoritative name set gives byte-identical rows whatever order a writer or the reconciler lists the aliases in
//   (no caller convention to remember). This ordinal is an index key, not a relevance rank: relevance and traversal order belong to S5; the S1 first-seen helper
//   `normalizeFilmSearchNames` is unchanged.
//   terms: a `name` row per name, a `gram` row per distinct trigram (code points) of each name, a `token` row per distinct word of each name; each carries the
//   name's name_id and src_mask. sort: the normalized display title, else the normalized original title, else an unnamed Film (sorts last by film_id).
//   The result is a pure function of the name set: the same input always gives the same rows in the same order, so a rebuild from authority is reproducible.
// planFilmSearchReplace(rows) -> [{sql, params}]
//   The unit replacement of one Film (the maintenance primitive when the stored unit is missing, stale or different): delete its term rows, delete its sort row, insert the new sort row, insert the
//   term rows in chunks. The statements are fixed SQL with `?` placeholders, so the bound text never lengthens the SQL (D1_MAX_STATEMENT_BYTES is checked for every
//   returned statement and is never the binding limit). Chunks respect the one provider limit that does bind, 100 bound parameters. A single bound string above
//   D1_MAX_ROW_BYTES (the documented D1 string and row size, to be re-verified live before S3) is refused with a typed RangeError for every statement of the plan
//   (the sort row included); nothing is truncated and no other cap is imposed, so a representable title is never rejected by an invented bound.
// planFilmSearchKeepConditions(rows) -> [{sql, params}]
//   AIR-966: when the stored unit already equals `rows`, the writer asserts that exact image in the same fenced batch and writes no term or sort row.
//   Each `sql` is a boolean CONDITION for the caller's fence builder, not a standalone statement. COUNT plus every expected term plus the sort row is exact:
//   an extra stored term raises the count. Chunks stay inside the provider statement-byte limit.
import {normalizeFilmSearchText} from './film-search.js';

export const FILM_SEARCH_SRC_TITLE = 1;
export const FILM_SEARCH_SRC_ORIGINAL = 2;
export const FILM_SEARCH_SRC_ALIAS = 4;
export const D1_MAX_BOUND_PARAMETERS = 100;
export const D1_MAX_STATEMENT_BYTES = 100000;
// The documented D1 limit on one string, BLOB or row. Verify against the live provider limits before S3 relies on it; an offline test cannot measure it.
export const D1_MAX_ROW_BYTES = 2000000;

const TERM_COLUMNS = 5;
const encoder = new TextEncoder();

// Code point order (the order of UTF-8 bytes and of SQLite BINARY), not the UTF-16 code unit order of `<` on strings: they differ for astral characters.
function compareCodePoints(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const diff = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (diff) return diff;
  }
  return left.length - right.length;
}

function codePoints(text) {
  return Array.from(text);
}

export function buildFilmSearchRows({filmId, displayTitle = null, originalTitle = null, aliases = []} = {}) {
  if (typeof filmId !== 'string' || !/^film:./.test(filmId)) throw new TypeError('film_search_index_film_id');
  const names = [];
  const byText = new Map();
  const add = (value, bit) => {
    if (typeof value !== 'string') return null;
    const text = normalizeFilmSearchText(value);
    if (!text) return null;
    const known = byText.get(text);
    if (known) {
      known.srcMask |= bit;
      return known;
    }
    const name = {nameId: names.length, text, srcMask: bit};
    byText.set(text, name);
    names.push(name);
    return name;
  };
  add(displayTitle, FILM_SEARCH_SRC_TITLE);
  add(originalTitle, FILM_SEARCH_SRC_ORIGINAL);
  // Aliases are a set: normalize, then merge duplicates (also into the title or original name) before any ordinal is assigned, and order the rest canonically.
  const aliasTexts = new Set();
  for (const alias of Array.isArray(aliases) ? aliases : []) {
    if (typeof alias !== 'string') continue;
    const text = normalizeFilmSearchText(alias);
    if (text) aliasTexts.add(text);
  }
  for (const text of [...aliasTexts].sort(compareCodePoints)) {
    if (byText.has(text)) byText.get(text).srcMask |= FILM_SEARCH_SRC_ALIAS;
    else add(text, FILM_SEARCH_SRC_ALIAS);
  }

  const terms = [];
  for (const name of names) {
    terms.push({kind: 'name', term: name.text, filmId, nameId: name.nameId, srcMask: name.srcMask});
    const points = codePoints(name.text);
    const grams = new Set();
    for (let index = 0; index + 3 <= points.length; index += 1) {
      const gram = points.slice(index, index + 3).join('');
      if (!gram.includes(' ')) grams.add(gram);
    }
    for (const gram of grams) terms.push({kind: 'gram', term: gram, filmId, nameId: name.nameId, srcMask: name.srcMask});
    for (const word of new Set(name.text.split(' '))) terms.push({kind: 'token', term: word, filmId, nameId: name.nameId, srcMask: name.srcMask});
  }

  const titleKey = normalizeFilmSearchText(displayTitle) || normalizeFilmSearchText(originalTitle);
  return {filmId, names, terms, sort: {filmId, sortKey: titleKey, unnamed: titleKey ? 0 : 1}};
}

function utf8Bytes(text) {
  return encoder.encode(text).length;
}

function checked(sql, params) {
  if (params.length > D1_MAX_BOUND_PARAMETERS) throw new RangeError('film_search_index_too_many_parameters');
  if (utf8Bytes(sql) > D1_MAX_STATEMENT_BYTES) throw new RangeError('film_search_index_statement_too_large');
  for (const value of params) if (typeof value === 'string' && utf8Bytes(value) > D1_MAX_ROW_BYTES) throw new RangeError('film_search_index_row_too_large');
  // The row limit is on the WHOLE row (every column), not on one string: a term row binds five columns, a sort row three.
  const width = /^INSERT INTO film_search_term/.test(sql) ? TERM_COLUMNS : /^INSERT INTO film_search_sort/.test(sql) ? 3 : 0;
  if (width) for (let start = 0; start < params.length; start += width) {
    let row = 0;
    for (const value of params.slice(start, start + width)) row += typeof value === 'string' ? utf8Bytes(value) : 8;
    if (row > D1_MAX_ROW_BYTES) throw new RangeError('film_search_index_row_too_large');
  }
  return {sql, params};
}

const KEEP_CHUNK_BYTES = 40000;
const KEEP_TERM_CONDITION = "NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (SELECT 1 FROM film_search_term s WHERE s.film_id=? AND s.kind=json_extract(e.value,'$.kind') AND s.term=json_extract(e.value,'$.term') AND s.name_id=json_extract(e.value,'$.nameId') AND s.src_mask=json_extract(e.value,'$.srcMask')))";

export function filmSearchUnitExact(stored, expected) {
  const key = row => row.kind + '\u0000' + row.term + '\u0000' + Number(row.nameId ?? row.name_id) + '\u0000' + Number(row.srcMask ?? row.src_mask);
  const want = expected.terms.map(key).sort();
  const have = (stored?.terms || []).map(key).sort();
  const sort = stored?.sort;
  const sortSame = !!sort && String(sort.sortKey ?? sort.sort_key) === expected.sort.sortKey && Number(sort.unnamed) === expected.sort.unnamed;
  return want.length === have.length && want.every((item, index) => item === have[index]) && sortSame;
}

export function planFilmSearchKeepConditions(rows) {
  const {filmId, terms, sort} = rows;
  const plan = [checked('(SELECT COUNT(*) FROM film_search_term WHERE film_id = ?)=?', [filmId, terms.length])];
  let part = [], size = 2;
  const emit = () => {
    if (!part.length) return;
    plan.push(checked(KEEP_TERM_CONDITION, [JSON.stringify(part), filmId]));
    part = [];
    size = 2;
  };
  for (const term of terms) {
    const image = {kind: term.kind, term: term.term, nameId: term.nameId, srcMask: term.srcMask};
    const bytes = utf8Bytes(JSON.stringify(image)) + 1;
    if (part.length && size + bytes > KEEP_CHUNK_BYTES) emit();
    part.push(image);
    size += bytes;
  }
  emit();
  plan.push(checked('EXISTS (SELECT 1 FROM film_search_sort WHERE film_id = ? AND sort_key = ? AND unnamed = ?)', [filmId, sort.sortKey, sort.unnamed]));
  return plan;
}

export function planFilmSearchReplace(rows) {
  const {filmId, terms, sort} = rows;
  const plan = [
    checked('DELETE FROM film_search_term WHERE film_id = ?', [filmId]),
    checked('DELETE FROM film_search_sort WHERE film_id = ?', [filmId]),
    checked('INSERT INTO film_search_sort (film_id, sort_key, unnamed) VALUES (?, ?, ?)', [filmId, sort.sortKey, sort.unnamed]),
  ];
  const head = 'INSERT INTO film_search_term (kind, term, film_id, name_id, src_mask) VALUES ';
  const group = '(?, ?, ?, ?, ?)';
  const perStatement = Math.floor(D1_MAX_BOUND_PARAMETERS / TERM_COLUMNS);
  for (let start = 0; start < terms.length; start += perStatement) {
    const chunk = terms.slice(start, start + perStatement);
    plan.push(checked(head + chunk.map(() => group).join(', '), chunk.flatMap(row => [row.kind, row.term, row.filmId, row.nameId, row.srcMask])));
  }
  return plan;
}

// planFilmSearchReplaceMany(unitRows) -> [{sql, params}]   (AIR-808 S3.6)
//   The same replacement for SEVERAL Films in one batch, with the rows of each unit unchanged: every Film's term and sort rows are deleted by one `film_id IN (...)` per hundred Films, then the sort rows
//   (33 per statement) and the term rows (20 per statement, across Films) are inserted. The statements are fixed SQL with `?` placeholders under the same single provider limit, 100 bound parameters,
//   and each is `checked` like the single-Film plan. Used by the owner write path, whose atomic batch also carries the owner rows, so the per-Film plan (at least 5 statements each) is not spent on
//   every affected Film. A Film must appear once.
export function planFilmSearchReplaceMany(unitRows) {
  const ids = unitRows.map(unit => unit.filmId);
  if (new Set(ids).size !== ids.length) throw new TypeError('film_search_index_duplicate_film');
  const plan = [];
  for (let start = 0; start < ids.length; start += D1_MAX_BOUND_PARAMETERS) {
    const chunk = ids.slice(start, start + D1_MAX_BOUND_PARAMETERS);
    plan.push(checked(`DELETE FROM film_search_term WHERE film_id IN (${chunk.map(() => '?').join(', ')})`, chunk));
  }
  for (let start = 0; start < ids.length; start += D1_MAX_BOUND_PARAMETERS) {
    const chunk = ids.slice(start, start + D1_MAX_BOUND_PARAMETERS);
    plan.push(checked(`DELETE FROM film_search_sort WHERE film_id IN (${chunk.map(() => '?').join(', ')})`, chunk));
  }
  const sortsPerStatement = Math.floor(D1_MAX_BOUND_PARAMETERS / 3);
  for (let start = 0; start < unitRows.length; start += sortsPerStatement) {
    const chunk = unitRows.slice(start, start + sortsPerStatement);
    plan.push(checked('INSERT INTO film_search_sort (film_id, sort_key, unnamed) VALUES ' + chunk.map(() => '(?, ?, ?)').join(', '), chunk.flatMap(unit => [unit.filmId, unit.sort.sortKey, unit.sort.unnamed])));
  }
  const terms = unitRows.flatMap(unit => unit.terms);
  const perStatement = Math.floor(D1_MAX_BOUND_PARAMETERS / TERM_COLUMNS);
  for (let start = 0; start < terms.length; start += perStatement) {
    const chunk = terms.slice(start, start + perStatement);
    plan.push(checked('INSERT INTO film_search_term (kind, term, film_id, name_id, src_mask) VALUES ' + chunk.map(() => '(?, ?, ?, ?, ?)').join(', '), chunk.flatMap(row => [row.kind, row.term, row.filmId, row.nameId, row.srcMask])));
  }
  return plan;
}
