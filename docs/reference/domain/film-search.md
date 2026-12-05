# Film search normalization and name matching

Contract of [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) decisions 2 and 4 (Accepted 2026-12-05), delivered by slice S1 ([AIR-779](https://trello.com/c/EQQxgpTg)). One pure module, `src/domain/film-search.js`, holds the single search fold and the single name-matching rule. It is **offline and inert**: no Worker route, browser script, Admin page, build asset, index or schema uses it yet. The term index and the search read (S2, S3, S5) and the Main and Admin consumers call it later; until each of those is delivered, the private folds in `public/app.js` (`normalizeSearch`, `normalizeTitle`), `src/domain/admin-query.js` (`fold`) and the Finds suppression key `findsTitleKey` (`src/worker.js`) keep running unchanged, so the live grid, Finds and Admin do not change behavior.

A normalized name is a **search key, never a Film identity**. The module reads no storage, makes no external call and decides nothing about which Film an identifier belongs to.

## Normalization

`normalizeFilmSearchText(value)` is byte-for-byte the existing product fold of `normalizeSearch` and `fold`:

1. every Latin-script run is decomposed (NFD) and loses its combining marks (`Amélie` becomes `amelie`);
2. `ё` and `Ё` become `е`;
3. `toLocaleLowerCase('ru')`;
4. every run of characters that are not letters or digits becomes one space, and the result is trimmed.

`null` and `undefined` give an empty string; any other non-string value is stringified. Cyrillic `й` is not folded to `и`. Two behaviors are **retained deliberately** and pinned by the fixture, because changing the fold would silently change what existing consumers match: there is no NFKC (a full-width Latin letter stays full-width), and a combining mark on a non-Latin letter acts as a separator.

`findsTitleKey` answers a different question (does a listed find duplicate a known film), keeps NFKC and diacritics, and **stays in Finds**. S1 only measures the difference against this fold (`findsSuppressionDiffers` in the fixture); the suppression is not retired by this slice.

## Matching

A query is normalized and split into at most **eight** tokens (`FILM_SEARCH_MAX_TOKENS`); `truncated` reports extra words, which are not used. A **name** matches when **every token matches that one name** (the canonical title, the original title or one alias). Tokens never combine across the names of one Film or across Films.

| Token length (code points) | Rule |
| --- | --- |
| three or more (`FILM_SEARCH_SUBSTRING_MIN`) | occurs in the normalized name as a substring, including mid-word |
| one or two | is the prefix of a word of the name |

Matching reads the **full normalized name**, so a candidate from any index (trigram, token) that does not really match is rejected here: no false positive. An empty query is a browse, not a text match: every function returns `false` or `null` for it.

Tier of a name (`filmSearchNameTier`): **1** equals the whole normalized query, **2** starts with it, **3** matches by the token rule. `filmSearchBestMatch` returns the lowest tier over a Film's names (ties to the lowest index), so one Film yields one result.

## Interface for S2, S3 and S5

| Export | Contract |
| --- | --- |
| `normalizeFilmSearchText(value)` | The fold above |
| `normalizeFilmSearchNames(values)` | Distinct non-empty normalized names in first-seen order: the `name` rows of one Film (authoritative display title, `original_title`, every alias). The array index is the Film-local ordinal |
| `parseFilmSearchQuery(query)` | `{normalized, tokens, truncated}` |
| `filmSearchNameMatches(normalizedName, tokens)` | The verification step |
| `filmSearchNameTier(normalizedName, parsedQuery)` | `1`, `2`, `3` or `null` |
| `filmSearchBestMatch(normalizedNames, parsedQuery)` | `{tier, name, nameIndex}` or `null` |

The module has no imports, so `scripts/bundle-scope.mjs` `scoped()` can serve the same source to the Worker bundle and to the browser (the pattern of `film-availability.js`); `tests/film-search.mjs` proves the bundle, but S1 adds no asset. Out of scope here: term, trigram and token rows, ranking beyond the tier, cursors and pagination, identifier queries, and the Finds suppression key.

## Conformance

`fixtures/film-search-conformance.json` is the contract each consumer must reproduce: normalization, query parsing, name sets, match and tier rows (Cyrillic and Latin, `ё`/`е`, punctuation, diacritics, whitespace, one- and two-character tokens, mid-word substrings, an empty query and an empty name), same-name versus cross-name matching across two names of one Film and across Films, and best-match selection. `tests/film-search.mjs` runs it against the ES module and against the scoped bundle, checks the module against the actual old functions (`normalizeSearch`, `fold`) on a wider corpus, shows where `findsTitleKey` differs, and asserts that no consumer imports the module and the build does not serve it.
