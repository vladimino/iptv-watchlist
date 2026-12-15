# AIR-948 CI-2: mixed-measurement audit

15 Dec 2026. The sixteen files named on the card, refreshed onto `main` `b46ac5b0`. No production read or write.

Wall times are one core job of the delivered run [49578759839](https://github.com/vladimino/iptv-watchlist/actions/runs/49578759839) on `8f6200f2`. They are that run's file time, not a promised saving. `catalog-available-retention.mjs` is nightly and was not in that core job.

| File | Core job | Decision | Reason |
| --- | --- | --- | --- |
| `discovery-chunk-budget.mjs` | 24.9 s | already split | Core keeps the fences and the `WIDE=20001` walk. A ledger page is 500 rows, so 20,001 rows are 40 full pages plus one row: the walk must see every key once, the short last page, and the same order as the sequential read. The runner ratio stays nightly |
| `prediction-aux-budget.mjs` | 19.6 s | retain | Exact statement and R2 counts on manifests of 5, 7 and 10. The wall-clock arm is a separate benchmark |
| `receipt-operation-key.mjs` | 18.0 s | retain | The contract includes the absence of a wall clock. There is no measurement to move |
| `film-enrichment-d3-measured-writer.mjs` | 13.1 s | retain | Three thousand receipts and five thousand outcome rows prove the lifetime counts and the additive migration. Timings are logged |
| `prediction-queue-budget.mjs` | 12.7 s | retain | The 8,704-film generation must exceed the plain cap and fit once encoded. Write time is only logged |
| `film-person-reader.mjs` | 8.5 s | split | The lifecycle stays in core, with a two-film check that the last catalog item is hot. The 2,500-film setup, the read and the 8-second bound run together nightly |
| `discovery-replay-timeline.mjs` | 7.7 s | retain | Round trips use a modelled clock. Nothing asserts production wall time |
| `discovery-admission-packed.mjs` | 7.3 s | retain | The 8,312-film write is the packed-admission contract. `newTrips * 350` is a modelled round-trip cap, and `localMs` is only logged |
| `prediction-identity-reader.mjs` | 6.5 s | retain | Sixteen films prove the read binding. Heap is logged, not asserted |
| `prediction-coverage-reader.mjs` | 6.2 s | retain | Coverage and the fat-record chunk bound. Heap is logged, not asserted |
| `film-prediction-computed-diagnostics.mjs` | 5.1 s | split | Two films prove the limbo read does not GET the 2 MB object and that both films are projected. The 400-film setup and the host heap delta under 48 MB run nightly. That delta is host heap, not a provider limit |
| `discovery-chunk-memory.mjs` | 4.6 s | retain | The chunk must release its inputs and keep the same decisions. That is a resource bound |
| `prediction-overlay-index.mjs` | 4.3 s | retain | The production-shaped overlay asserts query counts and field parity. Wall time is only logged |
| `discovery-status-memory.mjs` | 3.0 s | retain | Status must not follow ledger size in statement count. Milliseconds are only logged |
| `epg-commit-memory.mjs` | 0.9 s | retain | The commit must fold a large ledger without holding it. That bound is part of a safe deploy |
| `catalog-available-retention.mjs` | nightly | already nightly | The `--expose-gc` WeakRef lifetime check. The compact witness is `catalog-available-retention-contract.mjs` |

No assertion was deleted and no threshold was raised. CI-3 may look at repeated setup. CI-4 owns shard weights. Neither is in this slice.
