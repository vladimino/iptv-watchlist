# AIR-630 queue rebuild: catalog projection, first offline measurement

Date: 29 Nov 2026 (UTC). Scope: offline only. The real Worker code over a sqlite D1 stand-in and an in-memory R2, with the D1 prediction and auxiliary authority (`aux: 'd1'`). No production read or write, Scheduled Task, flag or lease action.

## What this does and does not establish

- **Not an accepted RCA.** The production `exceededMemory` events of AIR-630 were not reproduced. A local heap number is not the workerd isolate limit, and the harness (sqlite JSON rows, in-memory R2) is part of every number below.
- **Observed (offline):** the catalog was read whole, unprojected, twice per start: by `buildPredictionQueue` (`loadCatalogForQueue`) and again by `predictionEventSnapshot` (the coverage read of the `persist` stage, which was found with a stack trace of the unprojected `discovery_catalog_read` line). Both only need identity, genres, showing starts, `epgLastAiring` and `discoveredAt`, plus the admission-policy verdict.
- **Change:** both reads use the existing `DiscoveryAuthority` `project` hook (AIR-519/AIR-586). The policy verdict is taken from the full record while the row is parsed and carried as `queuePolicyExcluded`; the film stays in the catalog, so coverage counts and queue membership are unchanged (`tests/prediction-queue-catalog-projection.mjs` compares the projected and the unprojected run).

## Reproduction

```
git worktree add /tmp/base <baseline ref>      # baseline: main 51152b7f
cp scripts/prediction-queue-benchmark.mjs /tmp/base/scripts/
node --expose-gc scripts/prediction-queue-benchmark.mjs --films 13500 --shows 6 --scenario current|generation
```

Fixture: 13,500 admitted films, 6 showings, 12 actors, 600-character overview and 3 genres each; `generation` replaces the published programme run before `batch/start` (`refreshRounds` 1, 3 preflights); `current` reads the queue just rebuilt. Sampling: `heapUsed + external` at every D1 statement and R2 read, after a forced GC before each step; `peakAbs` is the absolute peak. Baseline: `origin/main` 51152b7f; head: this branch. Node 22, one machine, 2-3 runs each.

| Step | baseline peak (abs) | head peak (abs) | catalog reads | R2 / D1 calls |
| --- | --- | --- | --- | --- |
| rebuild (`queue/reconcile`) | 125-126 MB | 97-102 MB | 1 whole -> 1 projected | unchanged |
| `batch/start`, `current` | 99 MB | 76 MB | 1 whole -> 1 projected | 36 / 88, unchanged |
| `batch/start`, `generation` | 146-154 MB | 129-152 MB (noisy) | 2 whole -> 2 projected | 51 / 135, unchanged |

Manifest (5 films, 13,329-13,330 bytes), preflights and `refreshRounds` are identical before and after. Process RSS stays about 1.0-1.1 GB in both (sqlite stand-in), so RSS is not informative here.

## Limitations and still open

- The `generation` start peak is dominated by stages after the rebuild (the `persist` stage and its queue write), and the difference there is inside the run-to-run noise; this change does not claim a bounded peak for a generation-switch start.
- The `generation` scenario switches the programme run label, not the Discovery catalog rows (they stay on the previous run); a real published-generation rebuild with new rows is not reproduced.
- S7, concurrent calls, the interruption/replay points and the unprojected id-keyed readers (`enrichment.js` fallbacks when the admission reader is not handled) remain open in AIR-630.
- Production confirmation needs the first natural start after the next EPG generation (no `exceededMemory`, manifest ready). No production action is taken here.

## Addendum: paired live-set probe of a generation-switch start (offline, second slice)

Invocation (fresh process per mode, base `main` 8aa067f7 plus this branch's script only, Node 22, one machine, one run each):

```
node --expose-gc scripts/prediction-start-live-set.mjs --mode natural
node --expose-gc scripts/prediction-start-live-set.mjs --mode forced
```

Fixture and start are those of `scripts/prediction-queue-benchmark.mjs` (13,500 films, 6 showings, D1 prediction and auxiliary authority, programme run replaced before the start, a labelled scheduled start with `taskId`). Sampling points are identical in both modes (every D1 statement and every R2 get/put, 287 points); `forced` runs `gc()` at each point, `natural` does not. The script asserts a 200 reconcile, a 200 start with five films, a run with a lease epoch, `refreshRounds` 1 and the stages `queue_refresh`, `persist` and `manifest_ready` in the telemetry. Units are MiB. Both runs: 5 films, `answerBytes` = `manifestBytes` 13,329, 3 preflights, 54 R2 / 153 D1 calls.

| | natural | forced GC |
| --- | --- | --- |
| baseline heap / external before the start | 17.1 / 5.0 | 17.1 / 3.6 |
| highest sample, heap + external | 182.6 | 35.7 |
| highest sample by stage (sampled points only) | `persist` 182.6, `preflight_lease` 120.0, `preflight_refreshed` 119.6, `queue_refresh` 102.4 | `preflight_refreshed` 35.7, `queue_refresh` 34.9, `persist` 32.3 |
| wall time of the start | 7.4 s | 9.1 s |

What is observed: with a GC forced at every sampling point, the highest sampled heap + external is about 36 MiB, so the memory still reachable at those points stays small. Without forcing, the sampled heap climbs to about 183 MiB, mostly at points the telemetry maps to `persist`.

What is NOT established:

- The stage tag is approximate: the stage telemetry classifies 194 calls, the probe saw 287 points, so points past the 194th are tagged with the last stage (`persist`). The natural-GC figure labelled `persist` therefore may include allocation of earlier stages that was not yet collected.
- Nothing here attributes the uncollected objects to the rebuild or to `persist`; both remain hypotheses. Forced GC changes collection behaviour, and code running between two sampling points (the rebuild's computation, the queue serialization) is never sampled, so neither mode gives a transient peak or a workerd bound. `persist` is not ruled out as an allocator.
- One run each; the earlier unforced benchmark (`prediction-queue-benchmark.mjs`, absolute peak 129-152 MB, decimal MB, no R2 put sampling) is a different instrument and is not comparable point by point.

Still open in AIR-630: allocation provenance (for example an allocation sampling profile), a real published generation with new catalog rows, S7, concurrency, interruption/replay and the natural production start.
