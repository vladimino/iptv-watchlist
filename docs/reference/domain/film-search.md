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

## Dark search reader (S5a, not reachable)

`src/film-search-reader.js` is the offline, dark reader and route contract of [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) decisions 2, 4, 5, 7, 8 and 10 ([AIR-809](https://trello.com/c/s6zWcXfD)). **Current state:** no route, Admin or UI path imports it, no permalink is emitted and the schema it reads is not applied; `tests/film-search-reader.mjs` scans for that. Activation, real D1 measurement (S5b) and the permalink (S6) are separate cards; S5b has no card link yet. Offline evidence shows logical page work, not D1 latency.

**Entry points.** Both `searchFilms(env, input, deps)` and `filmSearchResponse(env, input, deps)` return `{http, body}`; `searchFilms` throws the typed `FilmSearchError` (400, 409, 503) and `filmSearchResponse` turns it into the same envelope with `body.error`. All collaborators are injected: `deps.db`, `deps.authority` (Film/Person authority read at the start and again at the end of a request), `deps.identity` (typed identity read), `deps.displayTitles` (`{titles, resolverVersion}`, default `ReadModel.displayTitles`, the shared canonical title resolver, which reports `FILM_DISPLAY_TITLE_RESOLVER_VERSION`), `deps.permalink` (S6 seam, default none), `deps.options` (`workBound`, `setMax`) and `deps.now`.

**Request.** `q` (at most 200 characters and 8 normalized tokens, refused with `invalid_request` and never truncated), `sort` (`relevance`, `alphabetical`), `direction`, `limit`, `cursor` and the filters `watchlist`, `year_min/max`, `runtime_min/max`, `genre`. No text and no filter is a browse of every admitted non-redirect Film. Sorts `predicted_rating`, `own_rating`, `year`, `availability` and filters `available`, `rated`, `watched`, `has_prediction` are typed `unavailable` (HTTP 200, empty items) until their domains are keyed by `film.id`.

**Identity.** A typed id is translated by a pure function. A bare positive integer is both a TMDB candidate and a title query: the identity item comes first and that Film is excluded from the title pages. A Letterboxd slug is an untrusted lookup of the `letterboxd_slug` external id and is returned as one `unverified` item per owning Film, never passed to the identity resolver. The owner set is complete and resumable with no total cap: owners are paged by `film_id` keyset, `limit` per request, and the cursor of such an identity-only request carries the last Film shown. Verdicts (`found`, `redirected`, `retired`, `conflict`, `unverified`, `absent`, `unavailable`) are per item inside HTTP 200 with a reason code, never competing ids.

**Order and traversal.** Relevance has three phases in driver order: tier 1 name rows equal to the query by `(film_id, name_id)`, tier 2 name-prefix rows by `(term, film_id, name_id)`, tier 3 the rows of one trigram of the query (the most selective of at most 8 measured candidates) or, when every token is shorter than three characters, token rows. A Film is emitted once, in its best tier. Alphabetical is a keyset walk of `film_search_sort` (named phase, then unnamed phase, ascending or descending) or, only when a candidate source is demonstrably complete (count at most `setMax`), an in-memory set plan; both give one identical sequence. `nameId` is never a relevance rank. The per-plan limits are provisional engineering defaults, not product constraints, to be measured on D1 in S5b. In the walk plans `workBound` (default 200) caps the raw driver rows visited by one request. The set plan is separate: it is chosen only when the candidate source holds at most `setMax` (default 500) rows, reads that complete source (plus its verification probes) and can therefore visit more than `workBound` rows in one request; `workBound` does not bound it, `setMax` does. Returned items are bounded by `limit` in every plan. The `work` object counts this reader's own statements and rows (`driverRows` fetched from the driver, `rowsRead` over every statement including probes and hydration); reads made inside the injected authority and title resolver are outside those counters (only `identityResolved` counts identity resolver calls), so the figures are logical page work of this module, not end-to-end work, until S5b measures it. A request that spends its budget answers `workBound: true`, possibly with no items, and a cursor; `next` is absent exactly when the driver has no further row. Semantics are live keyset, not a snapshot.

**Cursor.** Base64url JSON with an FNV-1a-64 checksum (corruption detection, not authentication). It binds sort, direction, phase, position, the chosen text driver, the query digest (the canonical translated query including its identity semantics, so `603` and `603!` do not share cursors, plus sort, direction and filters), the identity Film excluded from title pages and the authority generation. Errors: `invalid_request`, `invalid_cursor`, `cursor_mismatch` (400), `stale_cursor` (409), `unavailable` (503) with typed reasons for an absent or incomplete schema, a held or moved Film/Person authority and an unavailable title resolver.

**Titles and lag.** The display title is the canonical resolver's; `title_missing` and `title_conflict` stay distinct. Only `title_missing` carries the `titleFallback` (the original title, labelled); a `title_conflict` item exposes the conflict candidates and `originalTitle` as a separate fact and no display fallback. A Film in the index but not in `film`, or in `film_redirect`, is dropped and counted in `indexLag`; a matched term that is not among the current names yields `matchedStale: true`. S3 owns title changes and the index rewrite; the reader only exposes the `resolverVersion` seam.

**Instrumentation.** Every answer carries a `work` object (statements and round trips by bucket, rows read, driver rows, selectivity measurements, plan, latency). The AIR-781 policy stays inert.

**Evidence.** `tests/film-search-reader.mjs` runs on the real migration 0060 schema in SQLite: traversals equal a brute-force oracle across relevance and alphabetical, ascending and descending, with tiny and large work bounds and both plans, every executed statement shape is explained with no term-table scan or temporary sort (the one-slug identity lookup is the documented exception), plus cursor tamper and phase cases, mixed identity verdicts, fail-closed cases and the live keyset.

**Resolver version seam (S3, [AIR-808](https://trello.com/c/qLmLUQ4t)).** The display-title policy identity has one dependency-free descriptor, `src/film-title-policy.js`, owned by AIR-808 (S5a carries a byte-identical copy so the two PRs merge in either order): `FILM_TITLE_POLICY` (`{version: 1, order}`, the existing projection receipt resolver identity, shape and digest unchanged) and `filmTitlePolicyId(policy)` (`fixed_order/v1`). `ReadModel.displayTitles` returns `filmTitlePolicyId(FILM_TITLE_POLICY)` as `resolverVersion` and search answers echo it as `titleResolver.version`, so the reader has no literal of its own. Tests bind the descriptor to `PROJECTION_RESOLVER`, `AUTOMATIC_SOURCE_ORDER` and `POLICY_FIXED_ORDER`. No policy is activated (AIR-781 stays inert) and no title writer is added; the integration is not a prerequisite for either slice.


### Localization writers (AIR-808 S3.2c)

`recordLocalizationSources` (Film) and `writeFilmLocalizationProjection` plan the Film's index unit in their own fenced batch, before the revision bump, with the source rows (and the projected dimension row) the same batch writes overlaid on the stored ones, so the display title is the resolution *after* the write. The source writer uses the unbounded owner evidence with its set-wise proof; the projection keeps its bounded owner token and passes it to the planner, which then adds no second proof (the batch already asserts it). Inert while the index tables are absent; a partial schema fails closed `film_search_index_schema_inconsistent`; a non-D1 owner domain refuses `localization_owner_unavailable`. Person writes are unchanged. Test: `tests/film-search-index-localization-writers.mjs`.

### Dark compatibility gate (AIR-808)

Migration 0060 must be applicable without switching any writer over to the index. `FILM_SEARCH_INDEX_MAINTENANCE` in `src/film-search-index-writer.js` is a static constant, `false` in the shipped code, read by `planFilmSearchIndexUnit` before anything else. While it is closed every deployed writer keeps its exact legacy behavior whatever the schema state (tables absent, both present, or partial): no index planning, no schema probe, no owner-evidence read made only for the index, no term or sort write or cleanup, no merged-name addition, and no refusal because of the index schema. The index tables stay empty and a partial schema is not treated as ready or as an error (the schema operator checks structural completeness; the active path, reachable only in the offline test mode, still uses `filmSearchIndexSchemaState` and refuses on a partial schema). The production bundle is built with the test slot removed (`closeFilmSearchGate` in `scripts/bundle-scope.mjs`; the build fails if the expected shape is not found), so the Worker cannot open the gate. It is not a runtime flag, route, table, schedule or environment setting, and nothing in the Worker can open it.

The executable tests of the active path run in an explicit offline test mode (`tests/film-search-index-offline-mode.mjs`, imported first by those tests; it sets a process-local slot only test code sets). `tests/film-search-index-dark-gate.mjs` proves, per writer path and for the merge, that the statements and reads are identical for absent, present and partial schemas, that the index stays empty, and that no source file other than the gate names the slot.

**Exit (a later, separately reviewed change):** the constant is removed only when every writer of the inventory (`tests/film-search-writer-inventory.mjs`) is covered, independently of the backfill and of reader activation (ADR 0243). Later slices (S3.3 to S3.6) keep the guard.

### Merge writer (AIR-808 S3.3)

Active only when the dark gate above is open (offline test mode); with the gate closed `mergeFilms` is the exact legacy merge.

`mergeFilms` maintains the index in the same fenced batch as the merge: owner proof of both closures first, preserved retired names after the alias copy (`merged_title` for the original and authoritative resolved display title, `merged_owner_candidate` for each candidate of an owner conflict, never a winner), the retired Film's `film_search_term` and `film_search_sort` rows before its Film delete, and the survivor's unit from the post-merge original title, aliases, merged localization sources and owner evidence over the union of both closures. An owner commit or redirect race between plan and commit refuses the whole batch; a partial schema or an unavailable owner domain fails closed; the generated `merged_*` alias rows of the retired Film are appended (deduplicated) to a colliding survivor row, never dropped, and every touched row is measured by the database in the same transaction (`film_search_index_row_too_large` only for the guard's own rollback); a repeated merge writes nothing. Absent tables keep the old path. The legacy repository merge path is outside this slice. Measurement: [the merge batch budget](../../evidence/architecture/air-808-s33-merge-batch-budget-2026-12-06.md).

### Admission writers (AIR-808 S3.5)

The four admission Film insertion paths maintain the index unit in their own fenced batch, active only when the dark gate above is open (offline test mode); with the gate closed every admission batch is exactly the legacy one, with no index-only read. The paths: `admitRatedFilm` (the legacy `r2` route and the D1 rated writer), `admitLidOnlyFilm` and `commitUnifiedAdmission` (`src/film-admission-unified.js`). All plan the unit through the shared `planFilmSearchIndexUnit`. The Film row keeps a stored original title (`COALESCE(film.original_title, excluded.original_title)`), so the planner option `keepOriginalTitle` makes the pending admission title only fill a missing one (an exact stored empty string is kept); the pending alias is the Letterboxd short code the batch itself writes. The authoritative display title and the owner evidence come from the existing resolver and owner proof; admission identity, ledger and ownership proofs, LID-only constraints and the no-op, replay, held and refusal outcomes are unchanged.

Placement: the index and owner-proof statements stand immediately BEFORE the revision bump (`placeIndex` finds the bump, it is never assumed to be last), outside `MUTATION_STATEMENT_CAP`; the receipt tails, including both tails of the unified admission, stay AFTER the bump and no digest or operation key changes. Evidence: `tests/film-search-index-admission-writers.mjs` (ordering, COALESCE keep/fill, replay, rollback, exact readback, budget) and `docs/evidence/architecture/air-808-s35-admission-batch-budget-2026-12-07.md`.

### Legacy repository exemption (AIR-808, owner decision A, 7 December 2026)

`src/canonical-repository.js` (applyFilm, retireFilm, applyLink, adoptRetired, the localization upsert; 10 inventory entries / 14 SQL sites) is the frozen ADR 0218 W2/W3 importer for schema v3/v4. It is a justified **offline exemption**, not a covered writer, and no legacy index maintenance is planned: no Worker route, job or cron constructs it (only `scripts/offline-import.mjs` and `scripts/d1-backfill.mjs` call `createCanonicalRepository`, behind `verifyImportFence`, which refuses a schema outside the frozen contract before any write). `tests/film-search-writer-inventory.mjs` asserts that reachability permanently: a new importer or constructor under `src/` fails the test, so a runtime writer cannot appear silently. Removing the dead code is AIR-875, after AIR-808.

### Writer batch cost and the activation measurement obligation (AIR-808 S3.2b)

The fenced canonical Film writers (`mutateFilm`, `writeFilmFacts`) replace the Film's index unit in their own batch. [The measurement](../../evidence/architecture/air-808-s32b-writer-batch-budget-2026-12-06.md) (`tests/film-search-index-unit-budget.mjs`, the complete captured batch through `measureStatements`) gives the cost model; it is a measured budget of fixed fixtures on a local SQLite stand-in, **not a runtime ceiling and not a D1 latency claim**:

- **Unit replacement** is the only cost that grows with the Film's names: about 0.5 statements and 0.75 to 1.1 KB per alias (100 and 300 characters), on top of a 15 (`mutateFilm`) or 18 (`writeFilmFacts`) statement, 5.2 to 7.6 KB base batch (receipt tail included, measured).
- **Owner-evidence proof** is `1 + ceil(links/30) + ceil(edges/40)` statements (at most 93 and 81 bound parameters), independent of the names; the evidence read costs one round trip per redirect level plus concurrent chunks of 50 ids and keyset pages of 500 rows. 1,000 retired ids and 200 owner rows: 60 proof statements, 57 to 66 planning queries.
- **Provider limits** hold for every single statement in every measured scenario (bound parameters, SQL bytes, string and row bytes). The whole-set reference of the repository (950 statements, 1 000 000 bytes) is crossed only beyond roughly 900 to 1,300 accumulated aliases of those lengths on one Film.

No writer refuses an edit because of these numbers. **Before maintenance is enabled (the gate removed in the activation slice, with the owner-readiness proof; applying schema 0060 does not need it), the activation owner must:** (1) take the distribution of accumulated aliases per Film and of redirect fan-in and owner rows per survivor from an authorized read-only source and place the heaviest real Films on the measured curve; (2) measure the complete batch of the heaviest real Films on the real provider path that the activation plan authorizes (elapsed time, rows written, any provider refusal) rather than infer it from the stand-in; (3) bring any Film that does not fit one provider batch to the owner as a material decision, not as a silent cap. ADR 0243 requires the index to move in the writer's own batch; deferring ordinary index maintenance to the S3b reconcile path would be deferred freshness and would need an explicit amendment of that accepted contract, not an implementation choice. This slice runs no production read and no production experiment.
