# EPG seal_stage memory, first slice (AIR-917), 9 December 2026

Status: evidence for the B-only first slice of AIR-917 (independent of the interrupted-step accounting, which is delivered separately). Sanitized: no payloads, keys or tokens. The three read-only RCA handoffs are comments on the AIR-917 Trello card: [Handoff 1, L0 RCA](https://trello.com/c/qqnEgY8d#comment-6b198d555941a153c0dde9c2), [Handoff 2, diagnostics](https://trello.com/c/qqnEgY8d#comment-6b198f589204beeda6b044d4) and [Handoff 3, offline memory measurement](https://trello.com/c/qqnEgY8d#comment-6b19911e47ba2c1365a86efd). Serving evidence: Cloudflare Workers observability (read-only telemetry query, service `iptv`) of 9 December 2026 (counts only: `Worker exceeded memory limit.` 0 on 7 Dec, 4 on 8 Dec, 22+ on 9 Dec).

## Why

`seal_stage` of the 14k-item catalog is the memory-heaviest span of the EPG Workflow and sits close to the 128 MB isolate limit; the baseline shift between 7 and 8 December is INCONCLUSIVE (the seal code is identical, the input grew 1.7%). Catalog Enrichment was not shown to be involved and is not changed.

## Measurement

Offline harness: `scripts/epg-path-a-feasibility.mjs measure ... --repeat N` runs the real, unchanged `stageSealedGeneration` against a synthetic fixture of production proportions (14k active items, about 99 MB archive, 1973 departures, 200 returns) in a vm context with a 128 MB heap limit, sampling `process.memoryUsage()` every 10 ms and at each phase boundary. Node heap plus external is a proxy, not Cloudflare isolate accounting. The whole-stage "total" is the largest SIMULTANEOUS heap+external of one sample (`sumOfMaxima` and the sample count are printed separately).

Paired run on one stand (same fixture, 5 repeats each, `exact` 5/5, failed 0, OOM 0; before = `origin/main`, after = this branch):

| Peak MB (min/median/max) | Before | After |
| --- | --- | --- |
| Total, simultaneous heap+external | 143.0 / 146.6 / 152.1 | 120.4 / 123.4 / 125.8 |
| Heap | 89.1 / 89.4 / 90.8 | 83.4 / 83.9 / 84.3 |
| External | 53.6 / 57.5 / 61.3 | 39.4 / 40.8 / 41.6 |

Median total -15.8%. R2 puts (70), gets (81) and bytes read and written are identical; stage wall time 2606 -> 2679 ms median (+2.8%, within the run-to-run spread). Scope: the harness calls `stageSealedGeneration`, not `epgSync`, so it measures the single-encode change only.

## Changes

1. `writeLedgerSegment` serialises each archive segment once (it encoded it three times) and hashes the bytes (`bytesSha256`).
2. `epgSync` releases the mirrors, the scan result and the unused catalog before `seal_stage` (they were dead but held through the heaviest span), proven by a WeakRef and forced-GC test (`tests/epg-seal-retention.mjs`) that fails on the previous code. That test is retention evidence, not a memory measurement.

Measured and rejected: archive concurrency 1 instead of 2 gives +0.5% peak and +8% wall time.

## Limits

The remaining peak is dominated by the plan state; the 25-30% engineering target is not reached and this slice is not final headroom acceptance. A measured plan-retention reduction is a later slice of the same card. No production writer, flag, schedule, migration or manual run was used; this slice changes no authority, pointer or publication contract (R2 put/get counts and bytes are identical).
