# AIR-934 Operation B: offline serving harness

15 Dec 2026. Offline package only. No production SELECT was sent by this package.

`scripts/film-search-serving-harness.mjs` is the invocation for the bounded serving measurement in `docs/runbooks/film-search-read-activation.md`. It reuses `searchFilms`, `createReadOnlyTraversalDb` and `createW2Adapter({readOnly:true})`. It does not call `runShadowLifecycle`, `exportAll`, `runClass`, `drainSearch` or `traversalDbFromW2Adapter`.

The class digest stays `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b`. Caps are 50 000 provider `rows_read`, 400 sends, 120 seconds wall, 10 seconds per call, and `rows_written` 0. A missing meta, an unknown statement, or a crossed cap stops before the next send. There is no retry.

Each statement has one exact shape. The watchlist membership text is probe or title-hydration according to the batch it is in. Reader rows reconcile to `work.rowsRead`. Authority and display-title reads stay beside that total. A run returns PASS, INCOMPLETE or STOP with the wall clock, attempted sends, provider rows, bucket totals and the class witnesses. A missing sample or a phase that did not run is INCOMPLETE. The receipt has no query text and no bound parameters.

`node scripts/film-search-serving-harness.mjs run` exits 2 and sends nothing. The Controller command, after review, is `node scripts/film-search-serving-harness.mjs run --confirm-go` with `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN` loaded and `D1_BACKFILL_DATABASE_ID` equal to `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. `tests/film-search-serving-harness.mjs` runs the eight classes on the migration chain through schema 77, including a nonempty hydration, and proves the stop paths. No production SELECT was sent.
