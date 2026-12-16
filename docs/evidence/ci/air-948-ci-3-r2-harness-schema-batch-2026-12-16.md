# AIR-948 CI-3, slice 7: the schema dry run of `film-search-r2-harness.mjs` ran one sqlite3 process per statement

16 Dec 2026. Offline. Built on `cbeb031`. No production read or write, no Worker runtime, schema, limit, classification or workflow change. The only non-test file touched is the local sqlite adapter of the offline R2 harness script (`createLocalSchemaAdapter`), which the Cloudflare adapters do not use.

## Finding

Audit 7 ([PR #1659](https://github.com/vladimino/iptv-watchlist/pull/1659)) ranked `film-search-r2-harness.mjs` fourth (81.9 s in CI, about 50 s direct, 1278 sqlite3 spawns). The persistent session serves only about 4 s of the 9528 `sqliteSync` calls. The 20 s of spawns are `schemaDryRun()`: `createLocalSchemaAdapter.rawBatch` started one `sqlite3` process per statement (1269 statements in 7 batches of the real `applyMigrationChain`), at about 13 ms each. One dry run took 18.0 s directly.

## Change

- `scripts/film-search-r2-harness.mjs`: `rawBatch` runs one batch in one `sqlite3 -bail` process, statements in order. The batch boundary (7 sends) is unchanged and `-bail` still stops at the first refused statement; the error is the same `batch_refused`.
- `tests/film-search-r2-harness.mjs`: a new check on the adapter: a batch of three statements runs, a batch whose middle statement is refused throws `batch_refused`, the statement before it ran, the one after did not, and `sends` counts both batches.

## Proof

- `schemaDryRun()` directly: 18.0 s before, 3.9 s after, with the same result (`ok`, version 75, 75 files, 1269 statements, 7 batches, DDL of the split chain equal to the reference chain).
- `node tests/film-search-r2-harness.mjs` (core path): 51.6 s before, 35.0 s after (single runs, same container); with `IPTV_TEST_SUITE=non-functional` (the `prove` child included) it passes in about 41 s.
- Also passing: `film-search-writer-inventory.mjs` (it counts writer statements in this script; the change adds none), `film-search-w2-connection.mjs`, `film-search-serving-harness.mjs`, `test-classification.mjs`.

## Disposition and limits

- The remaining 35 s are the lifecycle, load-pacing and traversal scenarios; not analysed further here. Retain.
- The adapter no longer starts a fresh process per statement, so a statement cannot rely on being isolated from the previous one. The dry run compares the resulting DDL with the reference chain, which is what it verifies.
- The direct times are single runs. The CI effect on the shard maximum is not claimed; CI-4 final acceptance measures it.
