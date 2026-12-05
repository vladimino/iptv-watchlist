// AIR-780 (ADR 0243 decision 3, slice S2): the pure builder of the derived Film search index rows and the D1 statement plan that replaces one Film's rows as a unit.
//
// OFFLINE and INERT: no Worker, browser or Admin path imports it yet (S3 calls it from every inventory writer, S3b from the reconciler, S5 reads the rows).
// It is the one place that knows the row shapes of migrations/0060_film_search_index.sql. It reads no storage, makes no external call and decides no identity:
// a normalized name is a search key, never a Film identity, and `film_id` is only the pointer to the canonical Film.
//
// buildFilmSearchRows({filmId, displayTitle, originalTitle, aliases}) -> {filmId, names, terms, sort}
//   The authoritative name set is the title projection (`displayTitle`: the OUTPUT of the canonical title resolution, passed by the caller, never read back from
//   the index), `film.original_title` and every alias. Names are normalized with the S1 fold and coalesced: the same normalized name from several sources is ONE name
//   (one name_id) whose src_mask is the union of SRC_TITLE (1), SRC_ORIGINAL (2) and SRC_ALIAS (4). name_id is the first-seen ordinal (title, original, aliases).
//   terms: a `name` row per name, a `gram` row per distinct trigram (code points) of each name, a `token` row per distinct word of each name; each carries the
//   name's name_id and src_mask. sort: the normalized display title, else the normalized original title, else an unnamed Film (sorts last by film_id).
//   The result is a pure function of the name set: the same input always gives the same rows in the same order, so a rebuild from authority is reproducible.
// planFilmSearchReplace(rows) -> [{sql, params}]
//   The unit replacement of one Film (the maintenance primitive of every writer): delete its term rows, delete its sort row, insert the new sort row, insert the
//   term rows in chunks. Chunks respect the two hard D1 limits (100 bound parameters, 100 000 bytes of statement text plus bound text); they are not product caps.
import {normalizeFilmSearchText} from './film-search.js';

export const FILM_SEARCH_SRC_TITLE = 1;
export const FILM_SEARCH_SRC_ORIGINAL = 2;
export const FILM_SEARCH_SRC_ALIAS = 4;
export const D1_MAX_BOUND_PARAMETERS = 100;
export const D1_MAX_STATEMENT_BYTES = 100000;

const TERM_COLUMNS = 5;
const encoder = new TextEncoder();

function codePoints(text) {
  return Array.from(text);
}

export function buildFilmSearchRows({filmId, displayTitle = null, originalTitle = null, aliases = []} = {}) {
  if (typeof filmId !== 'string' || !/^film:./.test(filmId)) throw new TypeError('film_search_index_film_id');
  const names = [];
  const byText = new Map();
  const add = (value, bit) => {
    if (typeof value !== 'string') return;
    const text = normalizeFilmSearchText(value);
    if (!text) return;
    const known = byText.get(text);
    if (known) {
      known.srcMask |= bit;
      return;
    }
    const name = {nameId: names.length, text, srcMask: bit};
    byText.set(text, name);
    names.push(name);
  };
  add(displayTitle, FILM_SEARCH_SRC_TITLE);
  add(originalTitle, FILM_SEARCH_SRC_ORIGINAL);
  for (const alias of Array.isArray(aliases) ? aliases : []) add(alias, FILM_SEARCH_SRC_ALIAS);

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

function statementBytes(sql, params) {
  return encoder.encode(sql).length + params.reduce((sum, value) => sum + (typeof value === 'string' ? encoder.encode(value).length : 8), 0);
}

export function planFilmSearchReplace(rows) {
  const {filmId, terms, sort} = rows;
  const plan = [
    {sql: 'DELETE FROM film_search_term WHERE film_id = ?', params: [filmId]},
    {sql: 'DELETE FROM film_search_sort WHERE film_id = ?', params: [filmId]},
    {sql: 'INSERT INTO film_search_sort (film_id, sort_key, unnamed) VALUES (?, ?, ?)', params: [filmId, sort.sortKey, sort.unnamed]},
  ];
  const head = 'INSERT INTO film_search_term (kind, term, film_id, name_id, src_mask) VALUES ';
  const group = '(?, ?, ?, ?, ?)';
  let current = [];
  const flush = () => {
    if (!current.length) return;
    plan.push({sql: head + current.map(() => group).join(', '), params: current.flatMap(row => [row.kind, row.term, row.filmId, row.nameId, row.srcMask])});
    current = [];
  };
  for (const row of terms) {
    const params = [row.kind, row.term, row.filmId, row.nameId, row.srcMask];
    const next = current.length + 1;
    const sql = head + Array(next).fill(group).join(', ');
    const bytes = statementBytes(sql, [...current.flatMap(r => [r.kind, r.term, r.filmId, r.nameId, r.srcMask]), ...params]);
    if (current.length && (next * TERM_COLUMNS > D1_MAX_BOUND_PARAMETERS || bytes > D1_MAX_STATEMENT_BYTES)) flush();
    current.push(row);
    if (statementBytes(head + group, params) > D1_MAX_STATEMENT_BYTES) throw new RangeError('film_search_index_row_too_large');
  }
  flush();
  return plan;
}
