# AIR-948 CI-2: hot parity and same-generation reconcile at catalog scale

15 Dec 2026. Offline. No production read or write. Built on `695e9fa5`.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `prediction-hot-parity.mjs` | The same verdicts on 48 films: match, mismatch, degraded, unknown, a read-only parity call, and the clock window | The same verdicts on 3,200 films, plus the statement and round-trip measurement (25 D1 round trips, 41 statements, 340 ms) |
| `prediction-hot-reconcile-same-generation.mjs` | Signature identity on a few rows, a 40-film same-generation rebuild, the empty-queue admission, the 15-minute clock edge and the lease races | A signature over 3,600 assigned shows (7.8 ms first read, 5.4 ms mean of five, one statement) and the batch catalog on 3,200 films |

Nightly, `IPTV_TEST_SUITE=non-functional`, both exited 0 on 15 Dec 2026 (UTC): parity 13:58:46–13:59:03, reconcile 13:59:03–13:59:12.

Not in this slice: `film-search-index-unit-budget`, `local-dev-smoke`, `epg-r2-known-length`, `run-tests-runner`, the mixed-measurement audit, CI-3 and CI-4.
