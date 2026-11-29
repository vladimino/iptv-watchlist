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

## Addendum: live set across a generation-switch start (second offline slice)

\`node --expose-gc scripts/prediction-start-live-set.mjs\` (13,500 films, 6 showings, D1 aux, programme run replaced before \`batch/start\`) forces a GC at every D1 statement and R2 read of the start and lists the highest samples. After the catalog projection the **retained** set never exceeds about 37 MB (highest at the queue write of the \`persist\` stage; the queue chunk inserts stay at 33 MB). The 150 MB samples of the unforced run, taken at the catalog gate right after the rebuild, are uncollected garbage of the rebuild, not retention.

Consequence: the \`persist\` stage does not retain a large structure; the transient peak of a start is the rebuild itself (catalog parse plus the per-film queue computation, about 97-102 MB in the harness). Synchronous code between I/O points is not sampled, so this does not give the in-rebuild peak or a workerd bound. A real published generation with new catalog rows, S7, concurrency and interruption/replay remain open.
