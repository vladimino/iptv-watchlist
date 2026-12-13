# AIR-899 S5b-R R2: shadow traversal run — STOP at load (provider 429)

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Owner GO: [Trello comment](https://trello.com/c/dBmAI1Jw#comment-6b1e5d11e559f5fca51598ff).
- Envelope: [R2 GO envelope](air-899-s5b-r2-go-envelope-2026-12-12.md). Date: 13 Dec 2026, 09:35:58–09:38:00 UTC.
- Outcome: **STOP, no parity result.** The single authorized run stopped during the shadow load phase on a provider refusal (HTTP 429, `D1 DB is overloaded. Too many resources consumed within a 10 second window.`). Per the GO there was no retry. The shadow was dropped and confirmed gone. No traversal class ran.

## Pins verified before the run

| Pin | Expected | Observed on `origin/main` `5163d395` |
| --- | --- | --- |
| `scripts/film-search-r2-harness.mjs` blob | `694a2861…` | `694a2861…` |
| `tests/film-search-r2-harness.mjs` blob | `c15035a1…` | `c15035a1…` |
| R2 envelope blob | `04091c13…` | `04091c13…` |
| `CLASSES_DIGEST` | `f1878a69…` | `f1878a69…` (recomputed) |

## Run timeline (UTC)

| Step | Time | Result |
| --- | --- | --- |
| Preflight | 09:35:58 | production `iptv` / `3fba0e0a-…` identity verified; `schema_contract.version=73` (`rows_written=0`); name `iptv-s5b-r2-shadow` free |
| Create | 09:35:59 | fresh shadow `baeb8bb0-dd27-46ee-a275-25142a2873e8`, one attempt |
| Schema 0001–0073 | 09:35:59–09:36:17 | 73 batches (one per file, identity fence before each), 1,239 statements, version 73 read back |
| `runShadowLifecycle` | 09:36:17–09:37:59 | export complete; load stopped on HTTP 429 |
| Cleanup | 09:38:00 | guard passed, DELETE 200, describe 404, name free |

## Totals by adapter (counted separately)

| Adapter | Requests | Statements | rows_read | rows_written | provider duration | client elapsed | errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| production export (readOnly) | 378 | 378 | 366,464 | **0** | 1,642 ms | 87.6 s | 0 |
| shadow schema | 74 | 1,240 | 241,532 | 3,602 | 1,142 ms | 4.9 s | 0 |
| shadow lifecycle (load) | 102 | 18,411 | 30,823 | 83,020 | 5,195 ms | 12.5 s | 1 (429) |

The production adapter row includes the operator's one preflight `schema_contract` read (1 row), which is why it exceeds the budget's `exportRowsRead` by one. `phaseLoad.requests` is not used because it mixes adapters.

## Budget at STOP (shared R2 budget)

| Field | Value | Cap |
| --- | --- | --- |
| exportRowsRead | 366,463 | 2,000,000 |
| exportMs (provider) | 1,641 ms | 120,000 ms |
| loadStatements | 18,408 | — (≤200 per batch) |
| loadBytes | 3,297,544 | — (≤512 KiB per batch) |
| loadRowsWritten | 83,020 | 50,000,000 |
| rowsReadProvider | 397,286 | 50,000,000 |
| pagesTotal (traversal) | 0 | 50,000 |
| msWall (lifecycle) | 102 s | 1,800 s |

No cap was reached. The stop came from the provider, not from a harness guard.

## Not measured

Per-class parity, reader work (plan/driver/probe/hydration/latency), consistency counts, index-image check and pre-class title resolution were all **not reached**. The run made no claim about them.

## Finding

The load phase sends its batches back to back. The throwaway D1 refused one batch at about 100 batches / 18.4k statements in about 12.5 s of client time with a per-database 10-second resource-window limit. That is a provider rate limit, not a data or schema mismatch. A repeat run would need pacing between load batches (or another load shape). That is a change to the accepted envelope and harness, so it needs a new owner decision. This document does not propose or authorize one.

The operator log did not record which table was loading at the refusal. Recording the table id with a load error is a small observability fix for any future run.

## Safety

- Production: export reads only, every response `rows_written=0`; no production write, schema, flag, Task, Access, sync/model/TMDB/discovery or R1 replay.
- One shadow created, one dropped; production uuid never targeted by the drop guard.
- Raw provider responses, SQL and data stayed in a private local directory and are not published.
