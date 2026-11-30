# AIR-734: retention grouped reads (offline benchmark)

**Date:** 2026-11-29 (UTC). **Source:** `node scripts/bench-watchlist-retention.mjs 400` on the sqlite D1 stand-in (`tests/d1-standin.mjs`), schema chain at current `main`, marker `open` generation 2. **No production read or write.** A round trip is one `first()` / `all()` / `run()` or one `batch()`, as in the [AIR-532 benchmark](../orchestration/air-532-retention-read-batching-before-after-2026-11-18.md). Stand-in wall time is process cost and is not D1 latency.

## What changed

`applyRatedAdmissionRetention` still walks every listed and departed Film in slices of `UNIT_CAP` (12). The watermark, the per-Film receipt, the revision fence and the stale/unchanged rules are the same. The slice no longer resolves and plans each Film with its own statements. One grouped read loads the typed claims of the slice; a second grouped read loads redirect, Film existence, the retention row and the revision. A Film whose stored boolean already matches (watermark present) is counted `noop` and is not applied: no per-Film plan and no write. Its request identity is still built and passed to inline reconcile, so a restarted slice (snapshot only, no carried intent) can settle a due receipt for that same event. A Film that is missing, redirected, contradictory, stale or without a retention row still goes through the existing per-Film plan and write.

Each causal effect writes one `letterboxd_effect` line (`effect`, `version`, `ms`, `outcome`) after the durable write of that attempt. `done` means `completeEffect` stored the receipt. `resume` means the cursor was stored. `failed` means the writer threw or that write did not stick, including a receipt the writer returned when completion itself failed. The line includes `membership` when that effect is pending on the snapshot (ADR 0203). The separate admission step and the membership reconcile (not the effect) each write one `letterboxd_phase` line (`phase`, `ms`, `outcome`). Slots recorded before these lines cannot be split.

This is a refactor of the read path. It does not change the retention or watermark contract, `UNIT_CAP`, timeouts, Events, membership authority or the AIR-697 admission pipeline.

## Result (N=400)

Baseline is `main` `45e4a839` (the script as it was, three scenarios). After is this change, same stand-in, same fixture. `writeStatements` counts statements inside write batches. `wallMs` is the stand-in process, not D1 latency.

| Scenario | Round trips before / after | Write batches | Write statements | Stand-in wall ms before / after | After outcome |
|---|---|---|---|---|---|
| First observation (400) | 7 247 / 6 515 | 801 / 801 | 4 001 / 4 001 | 1 430 / 1 405 | applied 400 |
| Unchanged | 1 647 / **515** | 1 / 1 (watermark only) | 1 / 1 | 210 / 106 | noop 400 |
| +1 / −1 | 1 678 / 545 | 5 / 5 | 21 / 21 | 190 / 121 | applied 2, noop 399 |
| +2 / −0 | 1 681 / 545 | 5 / 5 | 21 / 21 | 193 / 107 | applied 2, noop 400 |

Both columns are `node scripts/bench-watchlist-retention.mjs 400` on this script. Before uses the producer from `45e4a839`; after uses this change. The +2/−0 row continues from the +1/−1 list and adds two Films that were already seeded, with no departure. Unchanged day: about **3.2× fewer** round trips than that baseline, and no Film write. Per unchanged slice of 12 on this HEAD: 20 round trips (N=12 run). The regression pins that slice at most 24, and a due receipt for a restarted no-op slice is abandoned `content_match_unproven` with no further Film write. A redirect in the grouped read is still `film_person_redirect`. An unreadable grouped read throws `film_person_unavailable` (the same read-failure code as before) and writes no Film row; the effect is not completed, and the same call after the read succeeds.

The before column is this script on `45e4a839`, not the 18 November extrapolation (that report's unchanged figure was 1 613).

## Production regression, 30 November 2026

The first natural changed slot after deploy (`0d187493`) failed retention in about 6 s. D1 rejected the grouped state read, `WITH ids(id) AS (SELECT ? UNION ALL SELECT ? …)` of 12 terms, with HTTP 400 code 7500 `too many terms in compound SELECT`. The same 12 ids as `VALUES (?)` were accepted (12 rows, 0 written). The sqlite stand-in does not enforce that limit, so the offline benchmark did not see it. The state read is now a `VALUES` list of at most 12 ids. A failure of that shape is logged as `errorClass: d1_compound_select` and not as the SQL. The pending effect is not completed and is retried by the next natural slot. No manual retry is part of this change.

## Not proven

- Production wall time of `effects`, and how much of it is retention rather than platform latency. The natural slots on the card give a total and a CPU time; they do not split the effect. The new `letterboxd_effect` line is the split for a later natural slot. This run does not set an SLA.
- A natural changed slot after deploy. That remains a read-only check, not a forced sync.
