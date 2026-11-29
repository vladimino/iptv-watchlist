# AIR-734: retention grouped reads (offline benchmark)

**Date:** 2026-11-29 (UTC). **Source:** `node scripts/bench-watchlist-retention.mjs 400` on the sqlite D1 stand-in (`tests/d1-standin.mjs`), schema chain at current `main`, marker `open` generation 2. **No production read or write.** A round trip is one `first()` / `all()` / `run()` or one `batch()`, as in the [AIR-532 benchmark](../orchestration/air-532-retention-read-batching-before-after-2026-11-18.md). Stand-in wall time is process cost and is not D1 latency.

## What changed

`applyRatedAdmissionRetention` still walks every listed and departed Film in slices of `UNIT_CAP` (12). The watermark, the per-Film receipt, the revision fence and the stale/unchanged rules are the same. The slice no longer resolves and plans each Film with its own statements. One grouped read loads the typed claims of the slice; a second grouped read loads redirect, Film existence, the retention row and the revision. A Film whose stored boolean already matches (watermark present) is counted `noop` and is not given a request or a write. A Film that is missing, redirected, contradictory, stale or without a retention row still goes through the existing per-Film plan and write.

This is a refactor of the read path. It does not change the retention or watermark contract, `UNIT_CAP`, timeouts, Events, membership authority or the AIR-697 admission pipeline.

## Result (N=400, same fixture, current `main` versus this change)

| Scenario | Before (round trips) | After | Write batches before / after | Slices | After outcome |
|---|---|---|---|---|---|
| First observation (400 changes) | 7 247 | 6 515 | 801 / 801 | 34 | applied 400 |
| Unchanged watchlist | 1 647 | **515** | 1 / 1 (the watermark only) | 34 | noop 400 |
| +1 / −1 | 1 678 | 545 | 5 / 5 | 34 | applied 2, noop 399 |

Unchanged day: about **3.2× fewer** round trips than the AIR-532 code on this schema (1 647), and no Film write. Per unchanged slice of 12: 48 before, **20 after** (the N=12 run of the same script). The 12-Film regression in `tests/canonical-rated-admission-producer.mjs` pins that slice at most 24 round trips, 12 no-ops, and one departure in the same slice still applied.

The before column is this script on `main` before the patch, not the 18 November extrapolation (that report's unchanged figure was 1 613). The extra trips since then are later reads on the same per-Film plan, not a second benchmark method.

## Not proven

- Production wall time of `effects`. The natural slots on the card (about 78 s to 369 s of effects) are I/O bound at about 2 s of CPU. Fewer sequential round trips should shorten that only if those trips were the retention plan. This run does not separate scan_facts, removal enqueue or platform latency, and it does not set an SLA.
- A natural changed slot after deploy. That remains a read-only check, not a forced sync.
