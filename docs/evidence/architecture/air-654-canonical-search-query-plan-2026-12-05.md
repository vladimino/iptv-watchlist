# AIR-654: canonical Film search, query plan and load fixture (offline)

**Date:** 5 December 2026 (UTC). **Pinned code:** `main` `2c5a063`. **Method:** code inspection plus a synthetic scratch SQLite fixture (SQLite 3.53.1, in memory). No production read, no D1 or R2 access, no external call, no write. Timings are local-process figures for orientation only; they are **not** D1 latencies and are not a gate. The statement counts and the query plans are the evidence.

Input to [ADR 0243 (Proposed)](../../adr/0243-canonical-film-search-and-read-contract.md).

## 1. What the code does today (read at `2c5a063`)

| Surface | Collection searched | Match | Ids | Cost shape |
| --- | --- | --- | --- | --- |
| Main grid | watchlist members of `/api/programme`, in the browser (`public/app.js` `eligible`, `searchRank`) | `normalizeSearch` fold; exact, prefix, token substring; AND over tokens; scopes titles, people, plot | never | whole `programme.json` and `watchlist.json` documents per request, then in-memory scan |
| Finds | non-member catalog films airing with a fresh strong prediction, at most 5 | titles and original title only, no aliases | never | catalog copy, view index, programme document |
| Admin | `programme.films` of the pinned run (`AdminQuery.searchFilms`, `fold`) | exact id, exact name, prefix, substring | yes | whole programme document decode, in-memory scan, cursor pinned to the snapshot tuple |
| `/film/<id>` | one id | not search | `tmdb_<n>` and Letterboxd id; `film:<id>` does not match the route regex | `filmDocumentStatus`: member point read, then the whole-document owner map, then the catalog identity |

Confirmed absences: no `getById`, `getByLID` or `getByTmdbId` function exists; no normalized-title column or index exists; no `fts5` or search projection exists; `film_alias(film_id,kind,value)` has no index on `value`; `film.original_title` and the `film_dimension` localization `value` (the stored effective title) have no index. Four private normalizers exist (`normalizeSearch`, `normalizeTitle` in `public/app.js`, `fold` in `src/domain/admin-query.js`, `findsTitleKey` in `src/worker.js`, which does not strip Latin diacritics). Title consumers that do not use `resolveLocalization`: the programme presentation (`localizedTitleStore` reads provisional localization rows only), the non-member Film page (`PAGE_FILM_SQL`), Admin (`adminFilmRecord`), the Ratings Events bridge (`ratingsFilmLabels`), Started marks and Finds.

Existing typed identity resolution (reused, not redesigned): `resolveFilmIdentity` in `src/film-aggregate-resolver.js` (verdicts `found`, `redirected`, `absent`, `retired`, `conflict`, `unverified`, `cycle`, `unavailable`, `invalid`; at most 13 snapshot rounds, 8 redirect hops, request budget 40 statements) and `readFilms` in `src/canonical-read-model.js` (up to 200 ids, chunks of 80).

Historical size evidence (not re-measured here): 13,488 catalog Films in the AIR-746 aggregate production reads (2 December 2026) and 13,629 claims-known Films in the AIR-712 census (29 November 2026). The design below does not depend on the exact figure.

## 2. SQL facts that decide the design (scratch SQLite)

- `lower('ЁЖИК')` returned `ЁЖИК` and `lower('ÉCOLE')` returned `École`: SQLite `lower()` folds ASCII only. A Cyrillic or accented title therefore cannot be case-folded, ё→е-folded or diacritic-stripped inside an SQL expression index. D1 is SQLite without ICU; this is **expected to hold on D1 and is to be verified by the S1 conformance fixture before any schema is written**, not assumed.
- An FTS5 table with `unicode61 remove_diacritics 2` did **not** match `ежик` against `Ёжик в тумане` (0 rows). FTS5 alone does not give the product's ё→е fold either; it would need the same pre-normalization.
- Consequence: a stored normalized key is necessary for any indexed search, whichever structure holds it.

## 3. Query plans on a 20,000-Film synthetic fixture

Fixture: 20,000 Films, two to four names each (Cyrillic syllable words), `film_external_id` with a TMDB claim per Film, and a conceptual term table `film_search_term(term, film_id, kind)` `WITHOUT ROWID`, primary key `(term, film_id, kind)`: 209,259 rows, 10.5 rows per Film (one `name` row per normalized name and one `token` row per distinct token).

| Query | Plan | Rows returned |
| --- | --- | --- |
| exact normalized name | `SEARCH film_search_term USING PRIMARY KEY (term=?)` | 15 |
| name prefix, `LIMIT 26` | `SEARCH ... USING PRIMARY KEY (term>? AND term<?)` | 26 |
| token prefix (the driver token of an AND query), `LIMIT 200` | `SEARCH ... USING PRIMARY KEY (term>? AND term<?)`, `USE TEMP B-TREE FOR ORDER BY` over at most the cap | 200 |
| trusted external id | `SEARCH film_external_id USING INDEX film_external_id_by_scheme_value (scheme=? AND value=?)` | 1 |
| baseline: alias value lookup today | `SCAN film_alias` | whole table |

The only sort step is over the capped candidate set, not the collection. Local wall times were 0.1 to 1.2 ms per statement.

## 4. Read-count estimate for one result page of 25 (estimate, not a measurement)

| Step | Statements |
| --- | --- |
| id-shaped query: typed identity read (reuse `resolveFilmIdentity`) | 4 to 6 for a one-hop case, only when the query is id-shaped |
| exact name, prefix, token tiers (each stops at `LIMIT`) | at most 3 |
| hydrate the page: title projection, metadata and redirect check for at most 26 ids in one chunk | 3 |
| optional facts for the same 26 ids (membership by primary key; other domains only through their own seams) | at most 1 per requested domain |
| marker or fence check | 1 to 3 |

Total on the order of 8 to 15 statements per page, independent of the collection size, against whole-document reads today (F8, F9, F6 of the AIR-749 audit). The cap on candidate rows scanned per tier and the minimum token rule are provisional engineering defaults to be set from a D1 measurement in slice S5, not product constraints.

## 5. Limits

Synthetic names do not model real title skew (very common short tokens); the cap and the typed `partial` answer exist for that. No D1 measurement exists. No production count was read for this fixture. Index write amplification (about 10 rows per Film at this fixture) is a cost to be re-measured with real titles and is not a go or no-go threshold under the Workers Paid baseline.
