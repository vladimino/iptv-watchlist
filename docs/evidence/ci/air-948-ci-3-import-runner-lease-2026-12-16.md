# AIR-948 CI-3: identity evidence import runner, bounded artificial delay in the lease case

16 Dec 2026. Offline. No production read or write. Built on `2ac8294`. Direct file times on one machine, run one after another, not a CI critical path. No runtime, schema, authority, flag or Task change. No assertion changed or removed; the fixture (120 staged rows), the 1000 ms and 60 000 ms leases and the real database clock are unchanged.

## Audit of the next twelve core files

Direct uncontended run time and `spawnSync` cost, by CI ranking (mean over 11 successful runs, 30 to 46 s there; CI runs six processes at once):

| File | Direct | Time in sqlite3 child processes |
| --- | ---: | ---: |
| `identity-evidence-family-b-import-runner.mjs` | 31 s | 1 s |
| `catalog-enrichment-producer.mjs` | 27 s | 1 s |
| `canonical-producer-telemetry.mjs` | 20 s | 1 s |
| `canonical-producer-ensure-successor.mjs` | 19 s | 1 s |
| `personal-g1-window.mjs` | 17 s | 8 s |
| `d1-migration-window-production.mjs` | 16 s | 6 s |
| `film-aggregate-route-audit.mjs` | 16 s | 4 s |
| `canonical-producer-epoch-budget.mjs` | 16 s | 1 s |
| `event-generation-staging.mjs` | 15 s | 1 s |
| `canonical-producer-stage3-matrix.mjs` | 14 s | 1 s |
| `letterboxd-claim-historical-production.mjs` | 13 s | 5 s |
| `d1-migration-window-v69.mjs` | 9 s | 6 s |

Process starts are no longer the cost in any of them, so there is no second helper change to make. The one file whose time is mostly waiting is the import runner: the CPU profile shows 27 s of 31 s idle. `catalog-enrichment-producer.mjs` (15 s inside the persistent SQLite session, 1544 lines of distinct scenarios) is not touched: open pull requests #1643 and #1228 change Catalog Enrichment. The other files stay unchanged; no repeated setup was shown.

## The wait

Section 10 of `identity-evidence-family-b-import-runner.mjs` is 28 s of the 31 s. It runs a 120-row import against a fake endpoint that delays every request by 120 ms, about 130 requests in each of two runs (11.1 s with a 1000 ms lease, 15.6 s with a 60 s lease). The property under test is only this: a staged readback longer than the lease loses it before the first chunk commits (`lease_expired`, nothing imported), and with a roomy lease the same import completes. Requests before the claim (request 60) and after the readback do not need to be slow.

## Change

`world(file, {delayMs, delayAfterClaim, delayBudgetMs})` in the test: with `delayAfterClaim` the 120 ms delay starts at the run's claim (the `running` update) and stops once 3000 ms of delay were spent. That is 25 slow requests after the claim, three times the 1000 ms lease, so the tight case still outlasts the lease by 2 s; a slower runner only widens that margin. The lease check still runs on the database's own clock (triggers of migration 0044); no controlled clock is introduced, and the real 1100 ms wait for the short lease to expire before the takeover stays. The roomy case reads back the same 120 rows and completes.

## Before and after, direct file time

| File | Before | After |
| --- | --- | --- |
| `identity-evidence-family-b-import-runner.mjs` | 31 s | 11 s, 12 s, 11 s (three runs, exit 0) |

Section 10 alone was 28.1 s (11.1 s and 15.6 s); the remaining time of the file is its other sections. Nothing moved to nightly: the whole scenario still runs in core, only the artificial delay is bounded.

Not in this slice: `catalog-enrichment-producer.mjs` (open Catalog Enrichment pull requests), the remaining CI-3 files by ranking, the #1622 marker cleanup and the final CI-4 comparison.
