# AIR-948 CI-2: mixed-measurement audit

15 Dec 2026. Read of the sixteen files named on the card, on `main` `8f6200f2`. No production read or write. No file moved: each large fixture is the thing the contract checks, or the measurement is already outside core.

| File | Decision | Reason |
| --- | --- | --- |
| `catalog-available-retention.mjs` | already nightly | The `--expose-gc` WeakRef lifetime check. Route equivalence stays in `catalog-available-field-bytes.mjs` |
| `discovery-chunk-budget.mjs` | already split | Fences, the replay slice and the batch bound stay in core. The runner ratios are the nightly scenarios |
| `film-person-reader.mjs` | already split | The lifecycle, including the 2,500-film result, stays in core. The 8-second runner bound is nightly |
| `discovery-admission-packed.mjs` | retain | The 8,312-film write is the packed-admission contract. `newTrips * 350` is a modelled round-trip cap, and `localMs` is only logged |
| `discovery-chunk-memory.mjs` | retain | The chunk must release its inputs and keep the same decisions. That is a resource bound |
| `discovery-status-memory.mjs` | retain | Status must not follow ledger size in statement count. Milliseconds are only logged |
| `discovery-replay-timeline.mjs` | retain | Round trips use a modelled clock. Nothing asserts production wall time |
| `epg-commit-memory.mjs` | retain | The commit must fold a large ledger without holding it. That bound is part of a safe deploy |
| `prediction-overlay-index.mjs` | retain | The production-shaped overlay asserts query counts and field parity. Wall time is only logged |
| `prediction-queue-budget.mjs` | retain | The 8,704-film generation must exceed the plain cap and fit once encoded. Write time is only logged |
| `prediction-aux-budget.mjs` | retain | Exact statement and R2 counts on manifests of 5, 7 and 10. The wall-clock arm is a separate benchmark |
| `prediction-coverage-reader.mjs` | retain | Coverage and the fat-record chunk bound. Heap is logged, not asserted |
| `prediction-identity-reader.mjs` | retain | Sixteen films prove the read binding. Heap is logged, not asserted |
| `film-prediction-computed-diagnostics.mjs` | retain | Four hundred films must not load the 2 MB object, and the heap delta under 48 MB is that bound |
| `film-enrichment-d3-measured-writer.mjs` | retain | Three thousand receipts and five thousand outcome rows prove the lifetime counts and the additive migration. Timings are logged |
| `receipt-operation-key.mjs` | retain | The contract includes the absence of a wall clock. There is no measurement to move |

No assertion was deleted and no threshold was changed. CI-3 and CI-4 are not in this slice.
