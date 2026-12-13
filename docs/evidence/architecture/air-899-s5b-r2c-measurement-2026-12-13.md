# AIR-899 S5b-R R2 third attempt: load and title resolution complete, STOP on a 120 s shadow request timeout at traversal start

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Owner GO: [Trello comment](https://trello.com/c/dBmAI1Jw#comment-6b1eb9d4c8921aa858999c05) (third attempt).
- Envelope: [R2 GO envelope](air-899-s5b-r2-go-envelope-2026-12-12.md) plus [paced-load delta](air-899-s5b-r2-paced-load-proposal-2026-12-13.md), with the #1497 fixes. Prior attempts: [first](air-899-s5b-r2-measurement-2026-12-13.md), [second](air-899-s5b-r2b-measurement-2026-12-13.md).
- Date: 13 Dec 2026, 15:31:18–15:58:07 UTC.
- Outcome: **STOP, no parity result. RCA inconclusive.**
  - Executed and passed: the export, the paced load, the count and consistency checks, the index-image check and per-class query derivation (`deriveClassQueries`), the owner-marker check, and the pre-class title resolution. Only aggregate counters of these steps were retained.
  - During traversal, before any traversal page completed, one shadow D1 request got no response within the 120 s W2 timeout. The adapter raised an in-transit failure, sticky STOP latched, and the reader surfaced it as `unavailable`.
  - Per the GO there was no retry. The shadow was dropped and confirmed gone.
  - The in-flight statement and its class/page were not recorded, so this run cannot tell a provider hang from a slow statement. `searchFilms` starts each search with the `schemaVerdict` `sqlite_master` query, but private adapter records were not retained (only aggregates), so which statement was in flight cannot be verified.

## Pins verified before the run (`main` `1f2d6d30`)

| Pin | Expected | Observed |
| --- | --- | --- |
| R2 envelope | `04091c13…` | `04091c13…` |
| paced-load delta | `d84dd952…` | `d84dd952…` |
| harness | `56e529ae…` | `56e529ae…` |
| harness tests | `f276cbeb…` | `f276cbeb…` |
| W2 adapter | `60686dbe…` | `60686dbe…` |
| reader `src/film-search-reader.js` | `963e8aa4…` | `963e8aa4…` |
| canonical read model | `8241fcd1…` | `8241fcd1…` |
| `CLASSES_DIGEST` | `f1878a69…` | `f1878a69…` (recomputed) |
| `R2_LOAD_PACE` | 300 / 10000 / 2500 | same |

## Timeline (UTC)

| Step | Time | Result |
| --- | --- | --- |
| Preflight | 15:31:18 | production `iptv` / `3fba0e0a-…` identity verified; schema 73 (`rows_written=0`); shadow name free |
| Create | 15:31:18 | fresh shadow `83f438f1-7ccc-4d67-82c9-da07eda93257`, one attempt |
| Schema 0001–0073 | 15:31:19–15:31:43 | 73 batches with an identity fence before each, 1,239 statements, version 73 |
| `runShadowLifecycle` | 15:31:43–15:58:06 | export → paced load → counts/consistency → owner marker → title resolution → STOP during traversal before any page completed |
| Cleanup | 15:58:07 | guard passed, DELETE 200, describe 404, name free |

## Phases

| Phase | Result |
| --- | --- |
| Export | 381 reads; **369,199 rows returned**; provider `rows_read` 369,530; provider duration 2,096 ms (cap 120,000) |
| Paced load | 1,854 insert batches; 369,200 load statements; 864,334 rows written (incl. index writes); **0 refusals** |
| Pacing | 1,851 gap waits, 0 window waits, 553.4 s waited; maximum provider duration in any 10 s window 1,044 ms (soft trigger 2,500 ms never reached) |
| Counts and consistency, owner marker | passed (these checks throw on mismatch and ran before title resolution) |
| Pre-class title resolution | 193 calls of ≤ 80 IDs covering all 15,403 Films; 127.7 s; 2,326 shadow requests; slowest call 1.0 s |
| Traversal | 0 pages completed; one shadow request ended at the 120 s timeout (adapter maximum elapsed 120,004 ms) |

## Totals by adapter (counted separately)

| Adapter | Requests | Statements | rows_read | rows_written | provider duration | client elapsed | errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| production (readOnly; includes 1 preflight read) | 382 | 382 | 369,531 | **0** | 2,096 ms | 93.2 s | 0 |
| shadow schema | 74 | 1,240 | 241,532 | 3,602 | 802 ms | 9.1 s | 0 |
| shadow lifecycle (load + post-load + titles + first traversal) | 4,523 | 371,863 | 1,862,939 | 864,334 | 26,221 ms | 533.6 s | 1 (timeout) |

`phaseLoad.requests` is not used.

## Budget at STOP

| Field | Value | Cap |
| --- | --- | --- |
| msWall (lifecycle, incl. pacing waits) | 1,583.4 s | 1,800 s |
| rowsReadProvider | 2,232,469 | 50,000,000 |
| loadRowsWritten | 864,334 | 50,000,000 |
| pagesTotal | 0 | 50,000 |
| stop | in-transit failure on one shadow request, not retried | — |

## Findings

1. **The pacing worked, and the fixed gap dominated the wall clock.** There were zero refusals over 1,854 batches. The duration trigger never engaged: the window peaked at 1,044 ms against the 2,500 ms trigger. The 300 ms gap alone accounted for about 553 s of the lifecycle.
2. **The wall budget was nearly spent before traversal.** By the time the first traversal request was sent, about 1,463 s of the 1,800 s were gone (1,583 s at STOP minus the 120 s timeout). Even without the timeout, eight classes would have had about 340 s left. Fitting traversal needs a decision on pacing or the wall cap, which only a new GO can make.
3. **The timeout cause is unknown.**
   - Observed: per-request provider durations elsewhere in the run were small, and the slowest title call took 1.0 s. This does not show whether the timed-out request was a hang or an expensive statement.
   - Not distinguishable from what was retained: a provider or transport hang versus one expensive traversal statement on the full catalog.
   - Missing observability: the operator kept only aggregate adapter counters. The reader's typed reason was also lost, because the operator's error sanitizer kept only code and message.

## Observability gap to close before any further run

Record on every STOP, in sanitized form:
- the in-flight request's kind;
- a statement-shape fingerprint (a hash of the SQL with literals removed; no values);
- the statement count and elapsed time;
- the current class id and page index;
- the reader's typed `reason`.

Also record per-class timing for the first page. This is a harness and operator change only, delivered separately. Another actual run needs a separate owner GO.

## Not measured

Not reached: per-class ordered parity, reader work (plan, driver, probe, hydration, latency) and per-class provider totals.

The index-image check and class derivation executed and passed. Only their pass/fail outcome was retained, not per-row detail.

## Safety

- Production: export reads only, every response `rows_written=0`; no production write, schema, flag, Task, Access, sync/model/TMDB/discovery or R1 replay; no earlier capture reused.
- One shadow created, one dropped; the drop guard never targeted the production uuid.
- Raw responses, SQL, titles and IDs stayed in a private local directory and are not published.
