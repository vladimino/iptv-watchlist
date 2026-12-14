# AIR-899 S5b-R R2 fourth attempt: load and titles complete, STOP on the index-image check before traversal

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Owner GO: [Trello comment](https://trello.com/c/dBmAI1Jw#comment-6b1ef8b355691c1e1c4d43c1) (one fourth attempt).
- Envelope: [fourth-attempt envelope](air-899-s5b-r2-envelope4-proposal-2026-12-13.md) (Option B, `msWallTotal` 5,400,000 ms), on top of the [R2 GO envelope](air-899-s5b-r2-go-envelope-2026-12-12.md) and the [paced-load delta](air-899-s5b-r2-paced-load-proposal-2026-12-13.md). Earlier attempts: [first](air-899-s5b-r2-measurement-2026-12-13.md), [second](air-899-s5b-r2b-measurement-2026-12-13.md), [third](air-899-s5b-r2c-measurement-2026-12-13.md).
- Date: 13 Dec 2026, 20:01:26–20:18:52 UTC.
- Outcome: **STOP before traversal, no parity result.**
  - Executed and passed:
    - the fresh 15-table export;
    - the paced load (zero refusals);
    - the count and consistency checks;
    - pre-class title resolution for all 15,435 Films.
  - The index-image check then failed. The loaded `film_search_term` set had **258,228** rows; the image rebuilt from the exported catalog facts had **258,215**. That is a difference of 13, and the sort image was not reached.
  - Per the GO there was no retry. The shadow was dropped and confirmed gone.
  - The cause of the 13-row difference is not established (see Findings).

## Pins verified before the run (`main` `1e4d695c`)

All 9 blob pins and both digests matched the envelope:

| Pin | Value |
| --- | --- |
| fourth-attempt envelope | `82c1ec5551e82bbb53ba377be55b9ea6e9c86bce` |
| R2 GO envelope | `04091c138a595063b45cacb37578563645a97830` |
| paced-load delta | `d84dd952c6a58951290d8a608f8d971108d586ca` |
| harness | `4fd5ca0c06f65596bb539b3a6a04162c670a4192` |
| harness tests | `3e98e03d1e5f3aa8d3f1829df9bce9a3891b5393` |
| W2 adapter | `60686dbed6b7af643d965197c7fb82cc195ba675` |
| reader | `963e8aa440c602305bd2cd23fc349cffa39d25f1` |
| canonical read model | `8241fcd11ab1ebbba4a2f24abaf854d9bfc37033` |
| migration 0074 | `5741aa2f5546959bebc7e10904e394879cc111a4` |
| migration chain 0001–0074 | `5cc8c87e…22abf40` (recomputed) |
| `CLASSES_DIGEST` | `f1878a69…87b8589b` (recomputed) |

Effective caps were logged and asserted before the first lifecycle request:
- `msWallTotal` 5,400,000; the default `R2_CAPS.msWallTotal` stayed 1,800,000.
- Pace 300 / 10,000 / 2,500 ms; request timeout 120,000 ms.
- `workBound` 200, `setMax` 500.
- Every other cap at the `R2_CAPS` default.

## Timeline (UTC)

| Step | Time | Result |
| --- | --- | --- |
| Preflight | 20:01:26 | production `iptv` / `3fba0e0a-…` identity verified; schema 74 (`rows_written=0`); shadow name free; no competing operator |
| Create | 20:01:27 | fresh shadow `e48fb411-cf94-4fe4-802c-f67834126600`, one attempt |
| Schema 0001–0074 | 20:01:27–20:01:49 | 75 requests, 1,262 statements, version 74 |
| `runShadowLifecycle` | 20:01:49–20:18:51 | export → paced load → counts/consistency → title resolution → STOP at the index-image check |
| Cleanup | 20:18:52 | guard passed, DELETE 200, describe 404, name free |

## Phases

| Phase | Result |
| --- | --- |
| Export | 385 reads; **373,235 rows**; provider `rows_read` 373,570; provider duration 2,409 ms (cap 120,000) |
| Paced load | 1,874 batches; 373,236 statements; 873,014 rows written (including index writes); **0 refusals** |
| Pacing | 1,871 gap waits, 0 window waits, 559.4 s waited; window peak 1,685 ms (trigger 2,500 ms) |
| Counts and consistency | passed |
| Pre-class title resolution | 193 calls of ≤ 80 IDs, 15,435 Films; 124.8 s; 2,326 requests; slowest call 0.93 s |
| Index image | **STOP** `index_image_terms`: expected 258,215, actual 258,228 |
| Traversal | not started |

## Totals by adapter

| Adapter | Requests | Statements | rows_read | rows_written | provider duration | client elapsed | errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| production (readOnly; includes 1 preflight read) | 386 | 386 | 373,571 | **0** | 2,410 ms | 90.8 s | 0 |
| shadow schema | 75 | 1,262 | 250,401 | 3,618 | 1,733 ms | 8.1 s | 0 |
| shadow lifecycle | 4,545 | 375,902 | 1,882,522 | 873,014 | 45,762 ms | 363.6 s | 0 |

Lifecycle `msWall` at STOP was 1,021.3 s of 5,400 s. Before the index-image check, the pre-traversal work therefore took about 1,021 s, against about 1,463 s in the third attempt.

## Findings

1. **The load path is stable.** For the second attempt in a row, the paced load completed with zero refusals. Title resolution took a similar time to the third attempt.
2. **The STOP is a data-consistency check, not a provider failure.** The harness compares the loaded production `film_search_term` rows with the image it rebuilds from the exported catalog facts. In this export, the production index held 13 more term rows than the catalog facts imply. The same check passed in the third attempt (15,403 Films at that time; 15,435 now).
3. **The cause is not established.** The retained evidence fits at least two explanations, and the run cannot tell them apart:
   - **Export not consistent across tables.** The export reads 15 tables in sequence over about 91 s and is not a single snapshot, so a production write landing between the catalog tables and `film_search_term` would produce exactly this kind of mismatch.
   - **Production index drift.** Search-index rows may be out of date relative to the current catalog facts in production. That would be a real index-maintenance finding.
   - Telling these apart needs a read-only comparison of the term-set difference by kind, with no IDs or text published. That is not part of this GO.
4. **Observability gap in the operator.** The private operator called `extractStopEvidence(budget)` only when `budget.stop` was set. The index-image check throws without latching `budget.stop`, so the structured hand-off came out empty. The phase is still unambiguous from the error code and the log order: after title resolution, before traversal. The error's own sanitized details (the two counts) were retained. The fix is in the operator: always record `extractStopEvidence(budget)` on any error. The harness's phase-failure capture already exists.

## Not measured

Not reached: the sort-image check, per-class ordered parity, reader work and per-class provider totals.

## Safety

- Production: export reads only, and every response had `rows_written=0`.
- No production write, migration, flag, Task, Access change, sync/model/TMDB/discovery operation or R1 replay.
- Shadow writes stayed behind identity guards. Cleanup touched only the created and verified UUID.
- Raw responses, SQL, titles and IDs stayed in a private local directory and are not published.
