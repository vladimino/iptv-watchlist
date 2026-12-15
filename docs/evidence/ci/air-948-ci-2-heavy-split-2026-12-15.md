# AIR-948 CI-2: heavy setup leaves the core path

15 Dec 2026. Offline. No production read or write. Built on CI-1 (`5b9bf7e1`), which is not on `main` yet.

The required suite still runs the contract. The workload that only measures scale, RSS or a real 10-second join runs when `IPTV_TEST_SUITE=non-functional`.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `availability-source-refs.mjs` | Cap 3 kB (no refs) and 9 kB (all refs), a binary search of the legacy statement limit, resume/rollback, one wide cap | Step-150 cap sweep, the 10-byte statement walk, the 1,665-film payload, the wide-cap sweep |
| `film-history-work.mjs` | Parity, caps, cursor, version, refusal on the small fixture | RSS child and the dense history it reads |
| `film-prediction-selection.mjs` | Ranking, eligibility, keyset, plans, and the long-rejection cases that are not the 2k/8k scale | VM steps at 2,000 and 8,000 Films, the 6,000-Film research prefix, catalog-scale fills |
| `identity-work-archive-evidence.mjs` | Completeness, budget stop including one 11,096-entry document, cursor, encoded byte boundary | 15,000 unrelated rows and the second 11,096-entry continuation |
| `prediction-task-id.mjs`, `prediction-batch-start-keyed.mjs` | Pending, join, lease and refusal, with a virtual clock in the Worker context | The same join on the real clock, bounded by `JOIN_WAIT_MS` (unchanged at 10s in `src/enrichment.js`) |
| `catalog-available-retention.mjs` | Finds equivalence stays in `catalog-available-field-bytes.mjs` | The whole WeakRef lifetime check, including the `--expose-gc` re-exec. The core-path exception is removed |

Not in this slice: `film-search-r2-harness.mjs`, `film-aggregate.mjs`, `canonical-producer-stage3-matrix.mjs`, `generation-stage.mjs`, `generation-stage-withheld.mjs`, `prediction-hot-parity.mjs`, `local-dev-smoke.mjs`, `epg-r2-known-length.mjs`, `run-tests-runner.mjs`, `prediction-hot-reconcile-same-generation.mjs`, `film-search-index-unit-budget.mjs`, and the mixed-measurement review list on the card. O3c #1574 is untouched. CI-3 and CI-4 are untouched.

Core commands that exited 0: `node tests/test-classification.mjs`, `node tests/run-tests-runner.mjs`, `node tests/availability-source-refs.mjs`, `node tests/film-history-work.mjs`, `node tests/film-prediction-selection.mjs`, `node tests/identity-work-archive-evidence.mjs`, `node tests/prediction-task-id.mjs`, `node tests/prediction-batch-start-keyed.mjs`. The nightly callbacks were not executed in this turn.
