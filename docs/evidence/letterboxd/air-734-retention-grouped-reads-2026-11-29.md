# AIR-734: retention grouped reads (offline benchmark)

**Date:** 2026-11-29 (UTC). **Source:** `node scripts/bench-watchlist-retention.mjs 400` on the sqlite D1 stand-in (`tests/d1-standin.mjs`), schema chain at current `main`, marker `open` generation 2. **No production read or write.** A round trip is one `first()` / `all()` / `run()` or one `batch()`, as in the [AIR-532 benchmark](../orchestration/air-532-retention-read-batching-before-after-2026-11-18.md). Stand-in wall time is process cost and is not D1 latency.

## What changed

`applyRatedAdmissionRetention` still walks every listed and departed Film in slices of `UNIT_CAP` (12). The watermark, the per-Film receipt, the revision fence and the stale/unchanged rules are the same. The slice no longer resolves and plans each Film with its own statements. One grouped read loads the typed claims of the slice; a second grouped read loads redirect, Film existence, the retention row and the revision. A Film whose stored boolean already matches (watermark present) is counted `noop` and is not applied: no per-Film plan and no write. Its request identity is still built and passed to inline reconcile, so a restarted slice (snapshot only, no carried intent) can settle a due receipt for that same event. A Film that is missing, redirected, contradictory, stale or without a retention row still goes through the existing per-Film plan and write.

Each finished, resumed or failed causal effect writes one `letterboxd_effect` line (`effect`, `version`, `ms`, `outcome`). Slots recorded before that line cannot be split into `scan_facts`, retention, `removal_enqueue`, membership and admission. Membership and admission are outside this effect drain and are not given a new timer here.

This is a refactor of the read path. It does not change the retention or watermark contract, `UNIT_CAP`, timeouts, Events, membership authority or the AIR-697 admission pipeline.

## Result (N=400)

Baseline is `main` `45e4a839` (the script as it was, three scenarios). After is this change, same stand-in, same fixture. `writeStatements` counts statements inside write batches. `wallMs` is the stand-in process, not D1 latency.

| Scenario | Round trips before / after | Write batches | Write statements | Stand-in wall ms before / after | After outcome |
|---|---|---|---|---|---|
| First observation (400) | 7 247 / 6 515 | 801 / 801 | 4 001 / 4 001 | 1 430 / 1 405 | applied 400 |
| Unchanged | 1 647 / **515** | 1 / 1 (watermark only) | 1 / 1 | 210 / 106 | noop 400 |
| +1 / −1 | 1 678 / 545 | 5 / 5 | 21 / 21 | 190 / 121 | applied 2, noop 399 |
| +2 / −0 | not in the baseline script / 545 | — / 5 | — / 21 | — / 107 | applied 2, noop 400 |

The +2/−0 row continues from the +1/−1 list and adds two Films that were already seeded, with no departure. It was not measured on `45e4a839`. Unchanged day: about **3.2× fewer** round trips than that baseline, and no Film write. Per unchanged slice of 12 on this HEAD: 20 round trips (N=12 run). The regression pins that slice at most 24, and a due receipt for a restarted no-op slice is abandoned `content_match_unproven` with no further Film write. A redirect in the grouped read is still `film_person_redirect`.

The before column is this script on `45e4a839`, not the 18 November extrapolation (that report's unchanged figure was 1 613).

## Not proven

- Production wall time of `effects`, and how much of it is retention rather than platform latency. The natural slots on the card give a total and a CPU time; they do not split the effect. The new `letterboxd_effect` line is the split for a later natural slot. This run does not set an SLA.
- A natural changed slot after deploy. That remains a read-only check, not a forced sync.
