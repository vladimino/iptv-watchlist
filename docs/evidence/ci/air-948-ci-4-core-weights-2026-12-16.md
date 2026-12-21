# AIR-948 CI-4, first step: `CORE_WEIGHTS` refit after the stand-in speed-up

16 Dec 2026. Read-only GitHub Actions API and job logs, the runner's `ok <file> (<s>s)` lines, a local `planTests` re-plan. No production access. Scheduling only: no test, assertion, classification, `TEST_JOBS`, per-file or job timeout, shard count, runner count or workflow wiring changed. Built on `ce304bb`. Method as in AIR-494 and AIR-764 ([core-shard-recalibration-2026-12-13.md](core-shard-recalibration-2026-12-13.md)): the mean seconds of each file over a fit set, entries of 2 s or more.

## Why now

The weights of 13 Dec predate the slices of AIR-948 and the stand-in speed-up of [#1625](https://github.com/vladimino/iptv-watchlist/pull/1625), which cut several of the heaviest files several times over. In run 49677878195 (first post-merge run on `30dc31a0`) the summed file time was 2380 s on shard 1, 1558 s on shard 2 and 1440 s on shard 3, with the `canonical-person-v1-*` family and `film-search-r2-harness.mjs` on shard 1.

## Data

11 successful `CI/CD` runs created after #1625 merged, 33 shard jobs. Fit set, the 8 newest: `49678870979`, `49678626508`, `49678556080`, `49678443764`, `49678062540`, `49677949390`, `49677878195`, `49677662166`. Hold-out, the 3 older: `49676780540`, `49676618533`, `49676528162`. Eight of the eleven are `pull_request` runs of other streams, so a few files differ between runs; each file's mean uses the runs in which it appeared.

The two serial-only files keep their weights (`local-dev-smoke.mjs` 32, `sqlite-session-semantics.mjs` 38): they run alone after the parallel phase and their solo time is stable (about 8 s and 6 to 11 s). `run-tests-runner.mjs` is not serial-only and moves from 32 to its mean of 20. All other constants (`FIRST_SHARD_OFFSET`, `HEAVY_MIN_WEIGHT`, `CORE_FIRST_SHARD_HEAVY_CREDIT`) are unchanged. The map goes from 488 to 572 entries: 91 files that were dealt as `DEFAULT_WEIGHT` now have one, 7 that no longer reach 2 s lose theirs.

Heaviest entries now: `canonical-person-v1-retention.mjs` 99, `canonical-person-v1-parity.mjs` 86, `d1-migration-window-v58.mjs` 82, `film-search-r2-harness.mjs` 77, `canonical-person-v1-proof.mjs` 60, `film-aggregate.mjs` 53, `canonical-person-v1-reconcile.mjs` 52.

## Modelled effect

Each run's measured file times, re-dealt by `planTests` with the old and the new map; summed file time per shard (not wall time).

| Set | Map | Shard 1 | Shard 2 | Shard 3 | Mean of each run's maximum | Worst run |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Fit | old | 1730 | 1529 | 1787 | 1981 | 2380 |
| Fit | new | 1646 | 1691 | 1708 | **1728** | 1980 |
| Hold-out | old | 1899 | 1839 | 1914 | 1962 | 2405 |
| Hold-out | new | 1851 | 1889 | 1913 | **1924** | 2326 |

The fit set improves by 13 % at the maximum, which is the expected direction because the map was fitted on it. The hold-out improves by 2 %, the three oldest runs of a short window; that is the honest estimate of the saving until more runs exist. The split is exact once: 945 core files, each in exactly one of the three shards.

## Limits of this step

- Summed file time is a model of the critical path, not a measurement: the wall time of a shard also depends on the runner, the six parallel processes and the first shard's build. No real shard wall time is claimed here.
- The 180 s `Run tests` target is not reached; the shards still sum to about 1700 s of file time. This is not a merge gate.
- A weight change moves files between shards only. Per-file results and the three required shards are unchanged.

## Next

Measure the actual wall of each shard on the first runs after this merge and compare with the baseline (577.6 to 621.6 s maximum `Run tests` on three runs of 15 Dec), then decide on the remaining CI-3 files and a second refit once the window is larger. Also open: the #1622 classification markers that should name real gated calls instead of `assert.ok(true)`.
