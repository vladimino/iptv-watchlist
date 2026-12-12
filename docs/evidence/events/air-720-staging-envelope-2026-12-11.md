# AIR-720: admitted Events width envelope and offline staging metrics

11 December 2026 (UTC). Offline only: no provider measurement, no apply, no production operation, no new live read. Inputs are existing dated evidence plus a local run of the dormant harness. Provider numbers are separate and not claimed here.

## Producer-shaped envelope (why the wide path is bounded in practice, not by a cap)

An EPG `watchlist` Event carries the diff of the run's Watchlist against the previous one: `added` and `removed` films. Its width is therefore at most `|previous| + |current|` members, and rating fills touch only `removed` refs.

- Observed production Watchlist size: the EPG stage counts of 3 November 2026 report **790 members** per published run ([AIR-319 cutover evidence](../d1-migration/air-319-production-cutover-2026-11-03.md); the previous run was reported with the same member count in [AIR-348](../orchestration/epg-first-natural-run-air-348-2026-11-08.md)). Full replacement of one by a disjoint other is therefore about **1,580 refs**, and a baseline publication about 790.
- Observed historical Events: 53 EPG-run `watchlist` objects, at most 7 list entries each ([AIR-792](air-792-events-items-inventory-2026-12-05.md)). That is an observation of diffs, not a cap; ADR 0240 keeps the path uncapped.
- Consequence for the staged path: the exceptional path (above `INLINE_MAX_REFS` = 1,000) is reached only by a baseline or full replacement near the current Watchlist size. Reading such an Event for a mutation or settlement costs `snapshotCalls(child_count)` calls (`1 + ceil(refs / 2000)`): **2 calls for 1,600 refs, 12 for 21,000**. By arithmetic on the call counts, the default budget of 60 calls minus three preliminary calls and the 2-call final reserve fits about 100,000 references (51 snapshot calls), more than 60 times the current Watchlist; this is a statement about call counts only, not about response bytes, sources or provider limits, which are not measured. The snapshot read itself costs an exact, announced number of calls (`snapshotCalls`: pages plus the parent read). The TOTAL cost of an operation is larger and is NOT claimed exact here: `progress.required` names only the snapshot calls of one read and excludes work already consumed by the call and the 2-call final reserve, and the authority read is several requests behind one budgeted call. A grant smaller than the need ends in the typed, owed `event_stage_in_progress` and the next call restarts the read from zero (there is no resumable read state, by design: no new persistence).

**Allocation contract (dependency, not implemented here).** This primitive takes a finite caller grant (`stageBudget`). Choosing that grant for a real producer, including the authority reads, sources, response bytes and the final reserve, and exercising it through the actual composed `saveWith` / lease / rollback / lost-reply / archive-parity path on a shared exact revision, belongs to the integration PR (#1434): its caller currently uses the inline `planEventPublication`, which does not admit wide Events. That work is recorded there as a concrete dependency; nothing is duplicated here, and no cap is introduced.

The envelope is derived from member counts, not from a measured Event of that width: no wide Event has ever been published. A different Watchlist size, or ratings Events (`ratings` groups were not retained in the AIR-792 shapes), would change it and must be re-measured before the numbered apply.

## Offline metrics (accounting `offline-sqlite`; not provider rows)

Command, exactly: `node scripts/events-staging-measure.mjs --refs 1600,21000 --fills 1,300` (status `complete`, 22 s wall, every case complete). Counts are requests / statements / bound values / request bytes per case; "removed films rated" is one atomic revision.

| Case | Requests | Statements | Bound values | Request bytes |
| --- | ---: | ---: | ---: | ---: |
| 1,600 refs: interrupted, then resumed | 10 | 113 | 9,823 | 187,655 |
| 1,600 refs: resumed and finalized with witness | 12 | 151 | 12,646 | 244,486 |
| 1,600 refs: visible replay | 8 | 12 | 10 | 3,483 |
| 1,600 refs: reader, every page | 35 | 62 | 51 | 28,126 |
| 1,600 refs: 1 / 300 removed films rated | 10 / 10 | 20 / 52 | 31 / 1,574 | 7,505 / 38,863 |
| 21,000 refs: interrupted, then resumed | 10 | 113 | 9,823 | 188,362 |
| 21,000 refs: resumed and finalized with witness | 67 | 3,032 | 284,576 | 5,428,924 |
| 21,000 refs: visible replay | 8 | 12 | 10 | 3,489 |
| 21,000 refs: reader, every page | 420 | 761 | 676 | 340,211 |
| 21,000 refs: 1 / 300 removed films rated | 20 / 20 | 40 / 72 | 101 / 1,644 | 12,282 / 43,696 |
| reaper: abandoned open set | 11 | 13 | 17 | 3,318 |

Totals of the run: 836 requests, 11,273 statements, at most 98 bound values in one statement, at most 96,839 bytes in one request. The final batch of a wide mutation is distinct from the total of the operation: for 21,000 refs the mutation is 20 requests in total (measured; of these 12 are the snapshot calls, the rest the authority and schema reads, the head read, the final batch and its read-back) and its final batch is 72 statements for 300 fills.

## Limits of this evidence

- Offline SQLite accounting: no index writes, no provider limits, no provider latency. Whether a batch of this width, and statement bound-text size (grouping bounds parameters, not bytes; `FIELD_BYTES` is 80,000 per field and a fill carries one short rating tuple), are legal on D1 needs the separate, owner-gated provider run against an isolated scratch database.
- The checkpoint witness in the harness is checkpoint-shaped, not the real EPG outbox carrier; the real `saveWith` / lease / lost-reply composition and archive parity belong to the integration PR (#1434) and are not proven here.
- 0074 stays an unnumbered staged carrier until the shared oversized Prediction details representation is settled with #1434.
