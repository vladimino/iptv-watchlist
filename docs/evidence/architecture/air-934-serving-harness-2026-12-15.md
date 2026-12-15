# AIR-934 Operation B: offline serving harness

15 Dec 2026. Offline package only. No production SELECT was sent by this package.

`scripts/film-search-serving-harness.mjs` is the invocation for the bounded serving measurement in `docs/runbooks/film-search-read-activation.md`. It reuses `searchFilms`, `createReadOnlyTraversalDb` and `createW2Adapter({readOnly:true})`. It does not call `runShadowLifecycle`, `exportAll`, `runClass`, `drainSearch` or `traversalDbFromW2Adapter`.

The class digest stays `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b`. Caps are 50 000 provider `rows_read`, 400 sends, 120 seconds wall, 10 seconds per call, and `rows_written` 0. A missing meta, an unknown statement, or a crossed cap stops before the next send. There is no retry.

Each statement has one exact shape, including the unnamed browse continuation `film_id>?` and a watchlist membership statement on its own, which is probe. Reader statement counts reconcile to `work.statements`, and driver-returned statements fold into `probeStatements`. `workBound` and `indexLag` are read from the response body. Authority and display-title reads stay beside the reader total. A run returns PASS, INCOMPLETE or STOP with the wall clock, attempted sends, a measured `rows_read` subtotal, and null overall rows when any response lacked meta. Known writes stay separate from an unknown write total. A stop keeps the completed pages of the current class, with class elapsed time and per-page statement and row counts. A missing sample or a phase that did not run is INCOMPLETE. The receipt has no query text and no bound parameters.

`EXPLAIN QUERY PLAN` uses typed binds (numeric `LIMIT` and `name_id`, text terms and film ids). The asserted plans are indexed lookups, including `SEARCH film_search_term USING PRIMARY KEY`, `SEARCH film_search_sort USING COVERING INDEX film_search_sort_order`, `SEARCH film_search_term USING INDEX film_search_term_by_film`, and `SEARCH film_redirect USING INDEX film_redirect_by_target`. The fixture has 26 named sort rows and 30 unnamed rows. Browse reaches a third page through the unnamed `film_id>?` continuation, and that page has no further cursor. A second run fills the exact-name phase so the gram driver does not run and that class stays INCOMPLETE.

`node scripts/film-search-serving-harness.mjs run` exits 2 and sends nothing. The production entry collects its own indexed samples. An injected sample object is only for a targeted offline case. The Controller command, after review, is `node scripts/film-search-serving-harness.mjs run --confirm-go` with `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN` loaded and `D1_BACKFILL_DATABASE_ID` equal to `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. `tests/film-search-serving-harness.mjs` runs the eight classes on the migration chain through schema 77, including a nonempty hydration, owner and redirect reads, a later browse page, the unnamed continuation, a phase that does not run, and the real read-only adapter stop paths (missing meta, reported writes, a failed dispatch, a slow identity read before any SQL).

## One production invocation, 15 Dec 2026

HEAD `19b0d139`. One `run --confirm-go` after exact-head CI run 49505045594 was green. Identity `iptv`, database uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. No retry.

Terminal status **STOP**, code `cap_provider_rows_exceeded`, during browse page index 2. Wall 40448 ms. Identity read 359 ms. Attempted 260, sends 260, metadata GETs 1. `rowsReadMeasured` 50632, `rowsReadProvider` 50632, `rowsWrittenKnown` 0, `rowsWrittenUnknown` false.

| Class | Result |
| --- | --- |
| exact_name | complete, one page, plan relevance, witnesses exact/prefix/gram |
| prefix_name | complete, two pages, plan relevance |
| substring_rare | complete, one page, plan relevance, witnesses exact/prefix/gram |
| substring_dense | INCOMPLETE, `no_sample` (no gram in the eight-term range with bounded count 501) |
| short_tokens | INCOMPLETE: two pages ran, witnesses on those pages are exact/prefix, not token |
| browse | two completed pages, plan walk, witness walk; the class flag stayed incomplete because the third page crossed the provider-row cap before the class closed |

Bucket statements: selectivity 36 (input 27), control 109, driver-returned 15, probe 7, title-hydration 93. The repeated control reads are about 5020 provider rows each page. The receipt has no query text and no bound parameters. Nothing was written. The run was not repeated.
