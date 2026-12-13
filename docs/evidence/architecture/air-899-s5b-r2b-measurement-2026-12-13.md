# AIR-899 S5b-R R2 second attempt: paced load complete, STOP on harness owner-marker check

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Owner GO: [Trello comment](https://trello.com/c/dBmAI1Jw#comment-6b1ea35c3b9f88df2319a578).
- Envelope: [R2 GO envelope](air-899-s5b-r2-go-envelope-2026-12-12.md) plus [paced-load delta](air-899-s5b-r2-paced-load-proposal-2026-12-13.md). Prior attempt: [STOP at load](air-899-s5b-r2-measurement-2026-12-13.md).
- Date: 13 Dec 2026, 13:54:37–14:10:03 UTC.
- Outcome: **STOP, no parity result.**
  - The paced load completed with no provider refusal.
  - Post-load, the run stopped on the harness's own `owner_marker` assertion. It requires shadow `owner_review_authority.generation >= 2`, but the faithfully loaded production marker is `mode=d1, generation=1, writes=open`.
  - The assertion is a harness defect, not a data, load or provider failure.
  - Per the GO there was no retry. The shadow was dropped and confirmed gone. Title resolution and the eight traversal classes did not run.

## Pins verified before the run (`main` `189ed2d4`)

| Pin | Expected | Observed |
| --- | --- | --- |
| R2 envelope blob | `04091c13…` | `04091c13…` |
| paced-load delta blob | `d84dd952…` | `d84dd952…` |
| `scripts/film-search-r2-harness.mjs` blob | `0e0f718a…` | `0e0f718a…` |
| `tests/film-search-r2-harness.mjs` blob | `31c010c2…` | `31c010c2…` |
| `CLASSES_DIGEST` | `f1878a69…` | `f1878a69…` (recomputed) |
| `R2_LOAD_PACE` | `{minGapMs:300, windowMs:10000, maxProviderMsPerWindow:2500}` | same |

## Timeline (UTC)

| Step | Time | Result |
| --- | --- | --- |
| Preflight | 13:54:37 | production `iptv` / `3fba0e0a-…` identity verified; schema 73 (`rows_written=0`); shadow name free |
| Create | 13:54:37 | fresh shadow `7b71a2f7-a39e-4af6-a67b-958360fa427e`, one attempt |
| Schema 0001–0073 | 13:54:38–13:54:58 | 73 batches (identity fence before each), 1,239 statements, version 73 read back |
| `runShadowLifecycle` | 13:54:58–14:10:02 | fresh export complete; paced load complete; per-table loaded = exported; consistency checks passed; post-load catalog reads complete; STOP at `owner_marker` |
| Cleanup | 14:10:03 | guard passed, DELETE 200, describe 404, name free |

The per-table count and consistency checks run before the marker check and throw on any mismatch, so reaching the marker check means they passed. Their individual values were returned only on the success path and are not available.

## Export cardinality versus provider rows_read

| Measure | Value |
| --- | --- |
| Export reads (lifecycle) | 380 |
| Exported rows (rows returned) | **368,889** |
| Provider `rows_read` for those reads (`exportRowsRead`) | 369,219 |
| Export provider duration | 1,889 ms (cap 120,000) |

## Totals by adapter (counted separately)

| Adapter | Requests | Statements | rows_read | rows_written | provider duration | client elapsed | errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| production (readOnly; includes 1 preflight read) | 381 | 381 | 369,220 | **0** | 1,889 ms | 89.4 s | 0 |
| shadow schema | 74 | 1,240 | 241,532 | 3,602 | 703 ms | 7.3 s | 0 |
| shadow lifecycle (load + post-load reads) | 2,193 | 369,226 | 1,409,814 | 863,714 | 23,627 ms | 255.0 s | 0 |

`phaseLoad.requests` is not used. The lifecycle adapter row combines load batches and post-load reads, which were not split on this STOP path.

## Budget at STOP

| Field | Value | Cap |
| --- | --- | --- |
| loadStatements | 368,890 | — (≤200 per batch) |
| loadBytes | 67,086,803 | — (≤512 KiB per batch) |
| loadRowsWritten (incl. index writes) | 863,714 | 50,000,000 |
| rowsReadProvider | 1,779,033 | 50,000,000 |
| providerDuration | 25,516 ms | — |
| pagesTotal (traversal) | 0 | 50,000 |
| msWall (lifecycle, incl. pacing waits) | 903.8 s | 1,800 s |

No cap was reached and no provider request failed.

## Pacing

The load ran to completion under `R2_LOAD_PACE` with zero refusals. Export, paced load and post-load reads took 903.8 s together; export accounted for about 89 s of client time. That is in line with the 13–16 minute load estimate. The pacer's counters and the exact number of load batches were part of the success-path result and are not available on this STOP path. One run is not proof of a provider limit.

## Defect

`runShadowLifecycle` asserts `ownerAuth.mode === 'd1' && generation >= 2` after load. The marker is loaded with `load:'update'`, which copies the exported production row. The migration seed is `r2` / generation 0, and the shadow showed `d1` / 1 / `open`, so the load worked. The `>= 2` literal was an offline-fixture assumption (that fixture uses generation 7). The correct check compares the shadow marker with the exported row and requires `mode='d1'`. The fix is delivered separately (offline, with a regression test). Another actual run needs a separate owner GO.

## Not measured

Pre-class title resolution, per-class parity, reader work (plan/driver/probe/hydration/latency) and the index-image check were not reached.

## Safety

- Production: export reads only, every response `rows_written=0`; no production write, schema, flag, Task, Access, sync/model/TMDB/discovery or R1 replay; no previous capture reused.
- One shadow created, one dropped; the drop guard never targeted the production uuid.
- Raw provider responses, SQL and data stayed in a private local directory and are not published.
