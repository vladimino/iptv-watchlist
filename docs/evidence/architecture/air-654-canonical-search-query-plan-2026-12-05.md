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

## 3. Simple query plans (superseded as a bound by sections 6 to 8)

The plans below show only that the candidate reads are index ranges. A SEARCH plan or a LIMIT is **not** a bound on rows visited and does not prove correct ordered pages; sections 6 to 8 replace them as evidence.

Fixture: 20,000 Films, two to four names each (Cyrillic syllable words), `film_external_id` with a TMDB claim per Film, and a conceptual term table `film_search_term(term, film_id, kind)` `WITHOUT ROWID`, primary key `(term, film_id, kind)`: 209,259 rows, 10.5 rows per Film (one `name` row per normalized name and one `token` row per distinct token).

| Query | Plan | Rows returned |
| --- | --- | --- |
| exact normalized name | `SEARCH film_search_term USING PRIMARY KEY (term=?)` | 15 |
| name prefix, `LIMIT 26` | `SEARCH ... USING PRIMARY KEY (term>? AND term<?)` | 26 |
| token prefix (the driver token of an AND query), `LIMIT 200` | `SEARCH ... USING PRIMARY KEY (term>? AND term<?)`, `USE TEMP B-TREE FOR ORDER BY` over at most the cap | 200 |
| trusted external id | `SEARCH film_external_id USING INDEX film_external_id_by_scheme_value (scheme=? AND value=?)` | 1 |
| baseline: alias value lookup today | `SCAN film_alias` | whole table |

The only sort step is over the capped candidate set, not the collection. Local wall times were 0.1 to 1.2 ms per statement.

## 4. Read-count estimate (historical, withdrawn)

The first revision estimated 8 to 15 statements per page from the plans above. That estimate counted one capped read per tier and is withdrawn: it is not a bound on rows read and does not cover per-Film probes, up to eight query tokens, alias fan-out or hydration. Sections 6 to 9 are the evidence; the proportional bound for the real query classes is proved in implementation (S5).

## 5. Limits

Synthetic names do not model real title skew (very common short tokens); the cap and the typed `partial` answer exist for that. No D1 measurement exists. No production count was read for this fixture. Index write amplification (about 10 rows per Film at this fixture) is a cost to be re-measured with real titles and is not a go or no-go threshold under the Workers Paid baseline.

## 6. Skewed traversal fixture (offline, revised contract)

Synthetic SQLite 3.53.1 fixture: 20,000 Films, 194,445 term rows (`film_search_term(kind, term, film_id, src_mask)`, `WITHOUT ROWID`, primary key `(kind, term, film_id)`, plus index `(film_id, kind, term)`). Skew is deliberate: a very common token prefix with more than 8,000 matching Films (far above any per-request cap), duplicate aliases of one Film, Films matching in several tiers, and a member filter that keeps about 1 percent. The tool is a scratch script (not committed); the contract it checks is ADR 0243 decision 4.

Traversal: tier 1 exact normalized name, tier 2 name prefix, tier 3 every query token a prefix of some token of the Film (AND across that Film's names). Order is `(tier, matched term, film_id)`. A request reads at most `W` raw candidate rows in index order, emits a row only if it is the Film's best row (three probes on the by-film index), and returns the position of the last row visited as the cursor. The oracle is a brute-force Python evaluation of the same definition over all Films.

| Query | Filter | Results | Pages at W=50 | Empty intermediate pages | Equal to oracle in order |
| --- | --- | --- | --- | --- | --- |
| `кара` | none | 8,201 | 329 | 0 | yes |
| `кара` | member | 114 | many | 70 | yes |
| `кара те` | none | 40 | few | some | yes |
| `ми ка` | none | oracle count | | | yes |
| `мило` | member | oracle count | | | yes |
| `кара ро` | none | oracle count | | | yes |

All queries were identical to the oracle at W=50 and W=500. Raw rows visited per request stayed within about three to four times W (1,929 at W=500). `next` was absent only at exhaustion; empty intermediate pages carried a cursor and the concatenation was still complete.

## 7. Query plan of the ranked probes

The "no earlier row of the same Film" probe, written naively, was planned as a scan of the whole prefix range through the primary key. With `INDEXED BY film_search_term_by_film` every probe is `SEARCH ... USING COVERING INDEX film_search_term_by_film (film_id=? AND kind=? AND term>? AND term<?)`. The candidate read is `SEARCH ... USING PRIMARY KEY (kind=? AND term>? AND term<?)` ordered by the key, so no sort step exists. The ADR requires the plan to be asserted in S5 on the real schema and D1.

## 8. Live pagination under concurrent change

During one traversal, 937 Films had their names changed between pages. Result: Films repeated although their terms were not mutated: 0; Films missed although unchanged: 0. Mutated Films could be missed or repeated, as the live keyset contract states. No snapshot is involved.

## 9. Limits of sections 6 to 8

Local SQLite, synthetic names, no D1 runtime, no real title skew, no measurement of D1 rows read or latency. `W` is therefore not fixed; S5 sets it from a D1 measurement. The results table rows without counts were verified equal to the oracle but their counts were not recorded in this note.

## 10. Selected contract fixture: substring, same-name, alphabetical, browse (offline)

The owner selected true normalized substring matching, all tokens within one name, relevance by default with optional alphabetical order, and browse of the whole catalog. Sections 6 to 8 proved the earlier prefix design and remain historical feasibility evidence; they do not prove this contract. A second scratch fixture (SQLite 3.53.1, in memory, not committed) checks it against a brute-force oracle.

Fixture: 20,000 Films with two to five names each (canonical, original, aliases, some duplicate-spelling and cross-tier names), a skewed vocabulary, a 1 percent member filter. Derived rows: `name` rows, one `gram` (trigram) row per distinct trigram per name, `token` rows, and one `sort` row per Film, 837,662 rows in total, **41.9 rows per Film** (about four times the prefix-only fixture of 10.5). Term key `(kind, term, film_id, name_id)`, by-film covering index `(film_id, kind, name_id)`.

Queries (each at raw candidate budget W=100 and W=1000, page size 25, results compared with the oracle in order across all pages):

| Mode | Query | Filter | Results | Pages at W=100 | Empty intermediate pages at W=100 | Equal to oracle |
| --- | --- | --- | --- | --- | --- | --- |
| relevance, substring | `арол` (mid-word) | none | 249 | 60 | 1 | yes |
| relevance, substring | `арол` | member | 0 | 60 | 59 | yes |
| relevance, same-name | `кара те` | none | 40 | 278 | 275 | yes |
| relevance, short tokens | `ми ка` | none | 4,710 | 200 | 0 | yes |
| relevance, short tokens | `ми ка` | member | 35 | 182 | 148 | yes |
| relevance | `мило` | member | 69 | 159 | 106 | yes |
| relevance, same-name | `кара ро` | none | 828 | 276 | 12 | yes |
| alphabetical | `арол` | none | 249 | 201 | 62 | yes |
| alphabetical | `арол` | member | 0 | 201 | 200 | yes |
| alphabetical | `кара те` | none | 40 | 201 | 164 | yes |
| browse, alphabetical | none | none | 20,000 | 801 | 0 | yes |
| browse, alphabetical | none | member | 200 | 201 | 68 | yes |

All 24 runs (12 queries at two budgets) matched the oracle with no duplicate Film. The driver rows read per request never exceeded W. The first run of `ми ка` differed only because the oracle ordered tier 3 by `film_id`; the token driver orders by `(term, film_id)`, and the contract was corrected to "driver position" (ADR decision 4).

What it shows: the substring candidate (trigram) with verification against the full name, same-name token matching, the sort-row traversal for alphabetical and browse, and filters as probes all return the complete result set in a deterministic order with a resumable cursor. What it also shows, and must not be read as acceptable: a selective alphabetical query takes many requests at a small W (201 pages for a 40-result query at W=100) and one relevance case produced 275 empty intermediate pages. The complete resumable traversal is a **correctness fallback**, not a product cost. S5 must choose the indexed driver by access pattern and selectivity (or sort a demonstrably complete bounded candidate set), prove the identical full ordered sequence against the oracle, and measure end-to-end page work on D1 (ADR 0243 decision 4).

Limits: local SQLite and synthetic syllable names, no D1 runtime, no real title skew, no measurement of D1 rows read or latency; the row count per Film depends on real name lengths; the trigram driver chosen was the first trigram of the first long token, not a selectivity-optimized one. Probes (per-candidate reads) were counted in the statement text but not folded into the budget, and are not claimed bounded here: S5 proves a proportional bound for the real query classes on D1.
