# Core shard timeouts on main and `CORE_WEIGHTS` recalibration (13 Dec 2026)

**Captured:** 2026-12-13 (UTC). **Card:** AIR-764 (assigned test-only CI repair; shared incident on [PR #1493](https://github.com/vladimino/iptv-watchlist/pull/1493#issuecomment-7674794605)). **Method:** read-only GitHub Actions API and job logs, the runner's `ok <file> (<s>s)` lines, local `planTests` re-plan, local single-file profiling. No production access. No test assertion, suite classification, `TEST_JOBS`, per-file timeout, job timeout or workflow wiring was changed.

## Incident

| Run | Commit | Shard 3 `Run tests` | Outcome |
| --- | --- | --- | --- |
| 49123876544 attempt 1 | `cd9b88f5` | 65 of 300 files in 9 min 10 s | cancelled at the 10-minute job timeout |
| 49125140160 attempt 1 | `1f2d6d30` | 299 of 300 files in 9 min 52 s | cancelled at the 10-minute job timeout |

No file failed in either log. `local-dev-smoke.mjs` was the only file without a completion line in the second run because it is the serial-only file, which runs after the parallel phase. It did not hang.

**The slowdown was uniform from the first file**, not caused by one file. Each file's time divided by its fit mean (below) was about 5 to 7 times for every file of the first run (for example `prediction-queue-budget.mjs` 105.3 s against 15 s, `canonical-producer-driver.mjs` 123.9 s against 22 s). In the second run it was 1.2 to 1.9 times for every file. This is a slow runner. No test leaked CPU.

## Headroom on healthy runners

24 successful `CI/CD` runs of 13 Dec 2026 (72 shard jobs). Shard 3 often carries the serial-only `local-dev-smoke.mjs`.

| Job | `Run tests` wall, mean | Max | Summed file time, mean |
| --- | ---: | ---: | ---: |
| Test and build | 340 s | 452 s | 1998 s |
| Test shard 2 of 3 | 349 s | 482 s | 1991 s |
| Test shard 3 of 3 | 379 s | 571 s | 2042 s |

The core suite has grown from about 70 s per shard on 15 Nov (AIR-494) to about 350 s. Throughput is still about 5.5 file-seconds per wall-second. Each job also spends about 20 to 40 s on setup. The 10-minute job timeout therefore leaves room for a runner about 1.5 times slower than average, and none for the 5 to 7 times seen in the first run.

## Distribution

`CORE_WEIGHTS` (AIR-494, 15 Nov) had no entry for most of today's heaviest files. For example, `film-prediction-selection.mjs` (189 s), `film-admission-unified.mjs` (167 s), `availability-source-refs.mjs` (140 s), `d1-migration-window-v58.mjs` (133 s), `film-history-work.mjs` (130 s), `historical-inferred-claim-runner-bounds.mjs` (128 s) and `canonical-person-v1-retention.mjs` (118 s) were each dealt as `DEFAULT_WEIGHT` 0.5. The top 30 files are 39 % of the summed time, and the rest is a long tail.

Refit by the AIR-494 method: the mean seconds of each file over a fit set, entries of 2 s or more, with the two serial-only files keeping their solo-time weights. The other constants are unchanged. The fit set is the 16 newest successful runs: `49124389628`, `49122358484`, `49122314815`, `49121894529`, `49121273806`, `49119845235`, `49119327242`, `49119004627`, `49118245104`, `49116630603`, `49113963445`, `49112936151`, `49110940996`, `49109421776`, `49108891154`, `49108809281`. The hold-out is the 8 earlier ones: `49108568113`, `49106923913`, `49106736009`, `49105490280`, `49104725486`, `49104056225`, `49103829740`, `49102046898`.

Modelled summed file time per shard (each run's measured file times, re-dealt by `planTests`):

| | Shard 1 | Shard 2 | Shard 3 | Max |
| --- | ---: | ---: | ---: | ---: |
| Fit, old map | 2027 s | 1966 s | 2202 s | 2202 s |
| Fit, new map | 2022 s | 2071 s | 2103 s | **2103 s** |
| Hold-out, old map | 1984 s | 1753 s | 2035 s | 2035 s |
| Hold-out, new map | 1926 s | 1906 s | 1939 s | **1939 s** |

The critical path drops by about 4.5 % (about 18 s of `Run tests` wall at 5.5 file-seconds per second). The shards become even, and a newly heavy file is no longer dealt as if it were free.

## Local profile (why there is no single fix)

On a 4-vCPU VM, run alone, the six heaviest files took 388 s together. `film-prediction-selection.mjs` took 108 s, of which 78 s was spent waiting on its SQLite session (`tests/sqlite-session.mjs`, already one persistent `sqlite3` per database since AIR-408). About 50 s of that is fixture seeding (`BEGIN; INSERT INTO film ...` scripts, about 3000 calls). `migrated()` costs 78 ms per database because the schema template is already cached, and a trivial session call costs 0.1 to 0.2 ms. The time is real per-file SQL work spread over many files. No shared harness defect accounts for a large share.

## Decision needed (not taken here)

Rebalancing cannot restore a large margin. Even a perfect three-way split of today's suite leaves about 365 s of `Run tests` per shard. Restoring margin needs one of the following, each changing CI wiring or the repository ruleset (required checks are exactly `Test and build`, `Test shard 2 of 3`, `Test shard 3 of 3`):

1. **A fourth core shard.** Modelled about 275 s per shard, which tolerates a runner about 2 times slower. This needs a workflow job, the deploy `needs`, a ruleset change to require the new check, and updates to AGENTS.md and `docs/process/agent-workflow.md`.
2. **A longer job timeout** for the three test jobs, for example 15 minutes. This tolerates about 2.3 times slower at today's size, but a slow runner then costs more wall time before it is noticed.
3. **Per-file fixture work** on the heaviest files (for example batching seed inserts). This preserves every assertion but gains only a few percent per file across a long tail.

These are owner and Controller choices. This change only replaces the stale weights.

Related: [AIR-494 recalibration](air-494-core-shard-recalibration-2026-11-15.md), [180 s quality threshold](core-shard-180s-quality-threshold-2026-11-15.md).
