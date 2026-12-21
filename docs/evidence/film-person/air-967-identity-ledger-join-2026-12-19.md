# AIR-967 identity ledger snapshot join (offline, 2026-12-19)

Scope: bounded OPT-4 pass on `IDENTITY_SNAPSHOT_SQL` and its callers in `src/film-aggregate-resolver.js`. No production SQL, write, sync, model, TMDB, Discovery run, flag, Task, Access change, migration or cutover. Schema probes stay with AIR-968. CPU-only work stays with AIR-969. AIR-649 and AIR-651 stay suspended.

## Fingerprint and callers

Cloudflare D1 Insights for 18 Dec 2026 UTC, sampled Analytics, not Billing: the top query by `rows_read` is 2,142 characters and matches `IDENTITY_LEDGER_SNAPSHOT_SQL` byte for byte. That day it ran 4,332 times, read 109,070,118 rows, returned 4,332 rows, wrote 0 rows, and averaged 46.57 ms, about 25,178 rows per call. Default `IDENTITY_SNAPSHOT_SQL` is 1,378 characters and is a different statement.

Pair-veto callers that issue the ledger statement: `src/availability-binding.js` (`resolveAttachments`, 16 typed ids per call, inert unless `AVAILABILITY_SOURCE_REFS` is `on`), `src/discovery.js` (`nextHotRows`, only when `queue.computed`), `src/prediction-view-reader.js` (`resolveStorageKeys`; the prediction wiring stays on the dormant legacy seam), and `src/availability-reader.js` (not bundled). Default callers of `IDENTITY_SNAPSHOT_SQL` include film detail, search, ratings labels, Admin, prediction diagnostics, and the Film aggregate readers. The 4,332 ledger executions prove that some pair-veto path ran; per-caller attribution was not available from the Insights slice.

Repeated resolution inside one capture is the coherent-round and fence contract of ADR 0216. Lid and TMDB spellings of one Film share a snapshot. No identical-input waste was found that could be dropped without a cross-operation cache. The snapshot query itself stays necessary.

## Plan

On a synthetic SQLite database built from the real migration chain, with 4,000 unrelated `same_work` ledger rows and no `ANALYZE`:

| Statement | Ledger plan | VM steps | Ledger column |
| --- | --- | ---: | --- |
| previous `INNER JOIN` | `SCAN j`; `SEARCH e USING INDEX film_identity_evidence_object (object_kind=?)` | 64,361 | `[]` |
| delivered `CROSS JOIN` | `SCAN j`; `SEARCH e USING INDEX film_identity_evidence_object (object_kind=? AND object_value=?)` | 371 | `[]` |

The two statements returned the same ledger rows. VM steps are SQLite work, not D1 `rows_read`. After `ANALYZE`, the previous `INNER JOIN` already sought both object columns; the production 25k rows per call matches the no-`ANALYZE` walk of every `tmdb_movie` object, including empty ledger lists. This run did not read production `sqlite_stat`.

## Change

`IDENTITY_LEDGER_SNAPSHOT_SQL` keeps the same predicates and uses `CROSS JOIN` so the queried pair list stays on the left. Default `IDENTITY_SNAPSHOT_SQL`, parameters, digest, rounds, fences, redirects, conflicts, retirement and pair-veto reduction are unchanged. No cache, registry, queue or monitoring was added.

`tests/film-aggregate-resolver-pair-veto.mjs` asserts the delivered plan, bounded VM steps as unrelated ledger rows grow from 200 to 4,000, row parity with the previous `INNER JOIN`, and pair-veto verdicts for trusted, untrusted, conflicting, redirect, retirement, drift and held-marker refusal.

## Limits

Offline plan and VM steps only. No post-deploy production measurement. Insights remain sampled. Billing was not called.

Card: [AIR-967](https://trello.com/c/DUdsOOc9). Coordination: [AIR-946](https://trello.com/c/HMHo39uc).