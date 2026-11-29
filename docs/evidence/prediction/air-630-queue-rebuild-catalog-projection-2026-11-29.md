# AIR-630 queue rebuild: catalog projection, first offline measurement

Date: 29 Nov 2026 (UTC). Scope: offline only. The real Worker code over a sqlite D1 stand-in and an in-memory R2. No production read or write, Scheduled Task, flag or lease action.

## What this does and does not establish

- **Not an accepted RCA.** The production `exceededMemory` events of AIR-630 (25 Nov, 28 Nov 20:36Z and 23:48Z, 29 Nov 01:37Z) were not reproduced. A local heap number is not the Worker isolate limit.
- **Observed (offline):** `buildPredictionQueue` read the whole Discovery catalog unprojected (`loadCatalogForQueue`), holding every film payload (people, synopsis, posters, every showing field) while it needed identity, genres, showing starts, `epgLastAiring` and `discoveredAt`. The same parsed catalog is kept in `capture` for the event snapshot of the same request.
- **Change:** the rebuild now reads the catalog through the existing `DiscoveryAuthority` `project` hook (the mechanism of AIR-519/AIR-586 used by the footer). The admission-policy verdict is taken while each row is parsed and carried as `queuePolicyExcluded`; the film stays in the catalog, so coverage counts and queue membership are unchanged.

## Measurement (local, Node heap + external over the stand-in, 13,500 films, 6 showings and 12 actors each, programme generation switch)

| Step | Peak above baseline before | after |
| --- | --- | --- |
| `queue/reconcile` | 123 MB | 96 MB |
| `batch/start` with a true generation switch (refreshRounds 1) | 145 MB | 119 MB |

Stage counts (R2 and D1 calls) are identical before and after; the manifest is unchanged. The stand-in itself materializes the rows, so the absolute numbers are an upper bound of the harness, not of workerd. The reduction scales with the descriptive payload per film; with 40 showings per film the reconcile peak fell from 249 MB to 133 MB.

## Still open

- Other whole-catalog readers in `batch_start` (for example the unprojected reads at `enrichment.js` 1999/2007) and concurrent isolate pressure are not excluded.
- Production confirmation needs the first natural start after the next EPG generation (no `exceededMemory`, manifest ready). No production action is taken here.
