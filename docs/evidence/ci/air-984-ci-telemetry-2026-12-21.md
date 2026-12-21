# AIR-984: CI timing and flake telemetry, baseline refresh

21 Dec 2026, 21:37 Madrid (20:37 UTC). Read-only evidence from `scripts/ci-telemetry.mjs` ([method](../../process/ci-telemetry.md)), produced by `node scripts/ci-telemetry.mjs --logs 20` against `ci.yml` on `vladimino/iptv-watchlist` (GitHub REST). No CI, hook, workflow, classification, weight, flag, Task or production change. The tool is informational; the triggers below are not gates.

## Result against the return criteria (AIR-669 baseline, section 6, [pull request 1844](https://github.com/vladimino/iptv-watchlist/pull/1844))

- **R1:** mean per-run max shard **441 s** over 20 core runs (threshold above 600 s; AIR-669 baseline 432 s); median pull request feedback **487 s (8m07s)** over 15 pull request runs (threshold above 12 minutes). Not triggered.
- **R2:** mean per-run sum of the three shards **1115 s** (median 1132, max 1299; threshold above 1600 s; AIR-669 baseline 1133 s). Not triggered.
- Latency target "no regression against 432 s / about 8 minutes": met in this sample (441 s, 8m07s).
- Cancels: 25 of 50 completed runs in the span were cancelled, 23 of them look superseded by a newer run (concurrency). No run in the span had a second attempt, so no rerun-pass flake was observed; absence in 20 runs is not a flake census.
- New against the AIR-669 baseline: the slowest files and families (below) come from runner logs. `canonical-person-v1-*` files and the `canonical-person` family lead; this is data for the shard evaluation and the Person V1 disposition, not a decision.

## Limits of this refresh

One sample taken at one moment; shared runners add variance. The window mixes main push and pull request runs by design. Failed and cancelled core runs are excluded from timing (5 failed runs are in the span). Families are a file-name heuristic. Time inside a file is not available.

## Tool output
Repository vladimino/iptv-watchlist; generated 2026-12-21T20:37:26.892Z; workflow ci.yml; window 20 of 20 core runs; sample span 2026-12-21T16:30:43Z to 2026-12-21T20:29:57Z (run creation, UTC).

### Return-to-TIA triggers (AIR-669 section 6; informational)

| Trigger | Value | Threshold | Status |
| --- | --- | --- | --- |
| R1 mean of per-run max shard (20 runs) | 441 s | > 600 s | not triggered |
| R1 median PR feedback (15 PR runs in window) | 487 s (8m07s) | > 720 s (12 min) | not triggered |
| R2 mean of per-run sum of three shards | 1115 s (median 1132, max 1299) | > 1600 s | not triggered |

R3 (T1, T2 and T3 delivered or closed, and R1 or R2 holds) and R4 (owner reports latency) are not computable from CI data.

### Window: `Run tests` step per shard (seconds)

| Run | Event | Attempt | Shard 1 | Shard 2 | Shard 3 | Max | Sum | PR/core feedback | Queue (max) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [50891531041](https://github.com/vladimino/iptv-watchlist/actions/runs/50891531041) | pull_request | 1 | 257 | 493 | 456 | 493 | 1206 | 9m00s | 35 s |
| [50890945026](https://github.com/vladimino/iptv-watchlist/actions/runs/50890945026) | pull_request | 1 | 365 | 341 | 376 | 376 | 1082 | 6m41s | 7 s |
| [50890554957](https://github.com/vladimino/iptv-watchlist/actions/runs/50890554957) | push | 1 | 437 | 291 | 396 | 437 | 1124 | 7m53s | 17 s |
| [50889255574](https://github.com/vladimino/iptv-watchlist/actions/runs/50889255574) | pull_request | 1 | 284 | 292 | 366 | 366 | 942 | 6m37s | 18 s |
| [50888821766](https://github.com/vladimino/iptv-watchlist/actions/runs/50888821766) | pull_request | 1 | 282 | 474 | 380 | 474 | 1136 | 8m26s | 7 s |
| [50876319711](https://github.com/vladimino/iptv-watchlist/actions/runs/50876319711) | push | 1 | 421 | 304 | 403 | 421 | 1128 | 7m42s | 7 s |
| [50873213757](https://github.com/vladimino/iptv-watchlist/actions/runs/50873213757) | pull_request | 1 | 355 | 290 | 457 | 457 | 1102 | 8m03s | 21 s |
| [50868235512](https://github.com/vladimino/iptv-watchlist/actions/runs/50868235512) | push | 1 | 435 | 298 | 463 | 463 | 1196 | 8m14s | 10 s |
| [50866134305](https://github.com/vladimino/iptv-watchlist/actions/runs/50866134305) | pull_request | 1 | 434 | 371 | 458 | 458 | 1263 | 8m07s | 7 s |
| [50865806964](https://github.com/vladimino/iptv-watchlist/actions/runs/50865806964) | pull_request | 1 | 327 | 481 | 394 | 481 | 1202 | 8m27s | 7 s |
| [50864525901](https://github.com/vladimino/iptv-watchlist/actions/runs/50864525901) | pull_request | 1 | 426 | 299 | 438 | 438 | 1163 | 8m04s | 32 s |
| [50864312137](https://github.com/vladimino/iptv-watchlist/actions/runs/50864312137) | pull_request | 1 | 259 | 288 | 461 | 461 | 1008 | 8m14s | 18 s |
| [50864254483](https://github.com/vladimino/iptv-watchlist/actions/runs/50864254483) | push | 1 | 304 | 288 | 285 | 304 | 877 | 5m54s | 36 s |
| [50863916571](https://github.com/vladimino/iptv-watchlist/actions/runs/50863916571) | pull_request | 1 | 254 | 481 | 380 | 481 | 1115 | 8m30s | 7 s |
| [50863509922](https://github.com/vladimino/iptv-watchlist/actions/runs/50863509922) | pull_request | 1 | 371 | 313 | 451 | 451 | 1135 | 8m01s | 8 s |
| [50862236149](https://github.com/vladimino/iptv-watchlist/actions/runs/50862236149) | pull_request | 1 | 259 | 425 | 413 | 425 | 1097 | 7m38s | 18 s |
| [50862140761](https://github.com/vladimino/iptv-watchlist/actions/runs/50862140761) | pull_request | 1 | 256 | 326 | 366 | 366 | 948 | 6m48s | 23 s |
| [50861542885](https://github.com/vladimino/iptv-watchlist/actions/runs/50861542885) | pull_request | 1 | 432 | 476 | 391 | 476 | 1299 | 8m25s | 8 s |
| [50848840461](https://github.com/vladimino/iptv-watchlist/actions/runs/50848840461) | push | 1 | 351 | 488 | 297 | 488 | 1136 | 8m36s | 7 s |
| [50846746793](https://github.com/vladimino/iptv-watchlist/actions/runs/50846746793) | pull_request | 1 | 378 | 497 | 271 | 497 | 1146 | 8m45s | 17 s |

Mean per-run max 441 s; mean per-run sum 1115 s; feedback (attempt start to last core job end) mean 474 s, median 486 s over all window runs; queue (job created to started, worst shard) mean 15.5 s, max 36 s.

### Setup and build steps (mean seconds over the window)

| Job | Step | Mean | Max |
| --- | --- | --- | --- |
| Test and build | Set up job | 1.0 | 2 |
| Test and build | Checkout | 6.3 | 7 |
| Test and build | Setup Node.js | 6.2 | 8 |
| Test and build | Install dependencies | 4.7 | 6 |
| Test and build | Setup Node.js 22 for Wrangler dry-run | 1.3 | 4 |
| Test and build | Validate Discovery Workflow bundle | 3.2 | 4 |
| Test and build | Upload verified build | 1.7 | 3 |
| Test shard 2 of 3 | Set up job | 1.1 | 2 |
| Test shard 2 of 3 | Checkout | 4.3 | 6 |
| Test shard 2 of 3 | Setup Node.js | 6.8 | 8 |
| Test shard 2 of 3 | Install dependencies | 4.6 | 6 |
| Test shard 3 of 3 | Checkout | 4.3 | 5 |
| Test shard 3 of 3 | Setup Node.js | 6.5 | 8 |
| Test shard 3 of 3 | Install dependencies | 4.7 | 6 |

Mean time before `Run tests` per shard job: 17.3 s.

### Runs, cancels, reruns (sample span of the window)

- Completed runs in span: 50; success 20, failure 5, cancelled 25 (of which 23 look superseded by a newer run of the same branch and event; heuristic), other 0.
- Runs with more than one attempt (rerun): 0.
- Rerun-pass flakes (a core job failed in an earlier attempt and passed in the final attempt of a successful run): 0.

### Stage and test-family breakdown

From runner logs of 20 window runs (mean summed file time per run 6515 s). Family = first two dash tokens of the file name, a heuristic and not the test classification.

| Top file | Mean s | Max s | n |
| --- | --- | --- | --- |
| canonical-person-v1-retention.mjs | 122.7 | 163.1 | 20 |
| canonical-person-v1-parity.mjs | 110.1 | 153.1 | 20 |
| canonical-person-v1-proof.mjs | 86.1 | 105.0 | 20 |
| canonical-person-v1-reconcile.mjs | 66.7 | 91.8 | 20 |
| historical-inferred-claim-scope.mjs | 61.9 | 80.3 | 20 |
| identity-work-archive-evidence.mjs | 60.0 | 75.1 | 20 |
| film-aggregate.mjs | 59.6 | 77.6 | 20 |
| film-aggregate-route-audit.mjs | 55.7 | 65.3 | 20 |
| personal-g1-window.mjs | 54.3 | 73.0 | 20 |
| catalog-enrichment-producer.mjs | 49.2 | 67.6 | 20 |

| Top family | Mean s per run | Max s | n |
| --- | --- | --- | --- |
| canonical-person | 560.5 | 689.1 | 20 |
| d1-migration | 560.4 | 721.3 | 20 |
| canonical-producer | 390.4 | 480.3 | 20 |
| catalog-enrichment | 268.2 | 326.5 | 20 |
| film-prediction | 175.4 | 215.1 | 20 |
| film-aggregate | 167.5 | 198.7 | 20 |
| film-search | 166.1 | 191.3 | 20 |
| identity-evidence | 122.1 | 138.8 | 20 |
| historical-inferred | 118.7 | 146.1 | 20 |
| letterboxd-sync | 89.9 | 108.1 | 20 |

### Not derivable

- Stage inside a test file, mutation or performance split within a core file, and per-test (case) time: the runner prints one time per file only.
- Why a rerun happened, and whether a rerun was a pure flake or an infrastructure retry: only the failed step is recorded.
- Cancelled runs are counted; supersession is a heuristic and manual cancels are not separated.
- Runs older than GitHub log retention have no per-file times; timings of failed or cancelled core runs are excluded from R1 and R2 (a failed shard stops early).
- Runner hardware variance (shared GitHub runners): one sample per run.
