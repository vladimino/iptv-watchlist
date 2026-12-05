// AIR-779 (ADR 0243 decisions 2 and 4, slice S1): the one pure search normalization and the one name-matching semantic for Film search.
//
// This module is OFFLINE and INERT: nothing in the Worker, the browser or Admin imports it yet. S2/S5 (the term builder and the search read) and the later
// consumer slices (Main UI, Admin) call it; until then the private folds in public/app.js (`normalizeSearch`, `normalizeTitle`), src/domain/admin-query.js
// (`fold`) and the Finds suppression key `findsTitleKey` (src/worker.js) keep running unchanged. It is a pure fold plus string predicates: it has no imports,
// reads no storage, makes no external call and decides no identity. A normalized name is a search key, never a Film identity (ADR 0243 decision 1).
//
// It follows the pattern of src/domain/film-availability.js: plain exports, no imports, so scripts/bundle-scope.mjs `scoped()` can serve the same source to the
// Worker bundle and to the browser. The test proves that bundling works; this slice does not add the asset.
//
// Public internal interface (for S2/S3 builder and S5 reader; the names are stable, the shapes below are the contract):
//   normalizeFilmSearchText(value) -> string
//       The product fold, byte-for-byte the existing `normalizeSearch` of public/app.js and `fold` of admin-query.js: Latin-script runs lose their combining marks
//       (NFD, drop \p{M}: `Amélie` -> `amelie`), then `ё` -> `е` (any case), then `toLocaleLowerCase('ru')`, every run of characters that are neither letters nor digits
//       becomes one space, trimmed. Non-string values: null and undefined -> '', anything else is stringified. Cyrillic `й` is NOT folded to `и`.
//       Retained as-is, pinned by the conformance fixture: no NFKC (a full-width Latin letter stays full-width, unlike `findsTitleKey`), and a combining mark on a
//       non-Latin letter is a separator, as for the existing folds.
//   normalizeFilmSearchNames(values) -> string[]
//       The distinct non-empty normalized names of one Film in first-seen order (the `name` rows of the term index: authoritative display title, original title,
//       every alias). The array index is the Film-local ordinal; the module assigns no other meaning to it.
//   parseFilmSearchQuery(query) -> {normalized, tokens, truncated}
//       `normalized` is the folded query, `tokens` its words, at most FILM_SEARCH_MAX_TOKENS (8). `truncated` is true when more words were typed; the extra words are
//       not used and the caller decides whether to say so. An empty `tokens` is NOT a text query (browse, ADR 0243 decision 4): every match function below
//       returns false/null for it.
//   filmSearchNameMatches(normalizedName, tokens) -> boolean
//       A name matches when EVERY token matches THIS one name: a token of FILM_SEARCH_SUBSTRING_MIN (3) or more characters occurs in the normalized name as a
//       substring; a token of one or two characters is the prefix of a word of the name. Characters are Unicode code points. Tokens never combine across names.
//       This is the verification step: it always reads the full normalized name, so a candidate from any index is rejected here if it does not really match.
//   filmSearchNameTier(normalizedName, parsedQuery) -> 1 | 2 | 3 | null
//       1: the name equals the whole normalized query; 2: the name starts with it; 3: the name matches by the token rule; null: no match. Tiers 1 and 2 compare the
//       whole normalized query, so they hold even when the token list was truncated; tier 3 uses the tokens.
//   filmSearchBestMatch(normalizedNames, parsedQuery) -> {tier, name, nameIndex} | null
//       The Film-level result over its names: the lowest tier, ties to the lowest index. One result per Film by construction.
//
// Deliberately NOT here: the term index, trigram or token rows (S2/S3), the ranking beyond the tier, cursors and pagination (S5), identity or ID queries (S5), the
// Finds suppression key. `findsTitleKey` answers a different question (does a listed find duplicate a known film), keeps NFKC and diacritics and stays in Finds;
// S1 only measures its difference against this fold in the fixture.

export const FILM_SEARCH_MAX_TOKENS = 8;
export const FILM_SEARCH_SUBSTRING_MIN = 3;

export function normalizeFilmSearchText(value) {
  return String(value ?? '')
    .replace(/\p{Script=Latin}+/gu, chunk => chunk.normalize('NFD').replace(/\p{M}+/gu, ''))
    .replace(/ё/gi, 'е')
    .toLocaleLowerCase('ru')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeFilmSearchNames(values) {
  const names = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== 'string') continue;
    const name = normalizeFilmSearchText(value);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function parseFilmSearchQuery(query) {
  const normalized = normalizeFilmSearchText(query);
  const words = normalized ? normalized.split(' ') : [];
  return {
    normalized,
    tokens: words.slice(0, FILM_SEARCH_MAX_TOKENS),
    truncated: words.length > FILM_SEARCH_MAX_TOKENS,
  };
}

function characterCount(text) {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function tokenMatches(name, words, token) {
  if (characterCount(token) >= FILM_SEARCH_SUBSTRING_MIN) return name.includes(token);
  return words.some(word => word.startsWith(token));
}

export function filmSearchNameMatches(normalizedName, tokens) {
  if (typeof normalizedName !== 'string' || !normalizedName || !Array.isArray(tokens) || !tokens.length) return false;
  const words = normalizedName.split(' ');
  return tokens.every(token => typeof token === 'string' && token !== '' && tokenMatches(normalizedName, words, token));
}

export function filmSearchNameTier(normalizedName, parsedQuery) {
  if (typeof normalizedName !== 'string' || !normalizedName || !parsedQuery?.tokens?.length) return null;
  if (normalizedName === parsedQuery.normalized) return 1;
  if (normalizedName.startsWith(parsedQuery.normalized)) return 2;
  return filmSearchNameMatches(normalizedName, parsedQuery.tokens) ? 3 : null;
}

export function filmSearchBestMatch(normalizedNames, parsedQuery) {
  let best = null;
  (Array.isArray(normalizedNames) ? normalizedNames : []).forEach((name, nameIndex) => {
    const tier = filmSearchNameTier(name, parsedQuery);
    if (tier !== null && (best === null || tier < best.tier)) best = { tier, name, nameIndex };
  });
  return best;
}
