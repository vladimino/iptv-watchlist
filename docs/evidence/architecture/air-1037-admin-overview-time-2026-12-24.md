# AIR-1037: where the Admin overview time goes, and what was cut

24 December 2026 (UTC). Follow-up of [amendment 3 of ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-23-3-the-overview-time-at-the-second-switch). Card [AIR-1037](https://trello.com/c/StKeIkOV).

**Result: the target of 0.63 s is not reached on the harness that set it, and that harness mostly measures its own D1 proxy.** With the Worker running inside workerd the overview was within about 50 ms of the pre-switch baseline already, and after this change is faster than it once every D1 call costs 10 ms or more.

## What the time is

The AIR-1024 / AIR-1025 harness runs the bundle in node and reaches the local D1 through Miniflare's proxy, where each `prepare` and `bind` blocks the node thread. A CPU profile of the overview spent about 1.1 of 1.4 s in that reply wait, while D1 itself reported 74 ms of SQL. Its times therefore follow the number of statements: 31 before the first switch, 97 before this change.

## The change

- Both halves of the overview share one read of the run, its members (mapped to Films) and the owner reviews.
- The batches of 500 programme People, and the title batches of 200 Films, are read concurrently and merged in order. A queue page that resolves more than one title batch gains the same way.

No statement, rule, row shape or route changes.

## Measurements

One machine (slower than the one of the AIR-1025 run: its baseline here is 0.66-0.79 s), synthetic data of the AIR-1025 gate, local workerd D1. Baseline `d3416c6e`, `main` `9b95231a`.

| Overview | Before the first switch | `main` | This change |
| --- | --- | --- | --- |
| Statements / rows read | 31 / 162,766 | 97 / 79,346 | 87 / 76,748 |
| AIR-1025 harness (node, Miniflare proxy), 4 samples of a median of 3 | 655-787 ms | 1,207-1,340 ms | 1,122-1,247 ms |
| Inside workerd, no added delay | 320 ms | 371 ms | 344 ms |
| Inside workerd, 10 ms per D1 call | 647 ms | 778 ms | 607 ms |
| Inside workerd, 25 ms per D1 call | 1,123 ms | 1,454 ms | 1,027 ms |

`node build.mjs && INSIDE_WORKERD=1 D1_DELAY_MS=10 node scripts/air-1025-admin-live-person-workerd.mjs <name>=<bundle> ...` (inside workerd). The added delay is a model of a remote round trip, not a measurement of production.

## Production, read only

`SELECT` only, through the D1 REST API with a guard that refuses anything else; no write. The two bundles answered the overview identically (all counts and queue counts, `readAt` aside): `main` 94 statements and 80,722 rows, this change 83 statements and 77,061 rows.

Worker wall time of `GET /api/admin/overview` from Workers Observability (the owner's own requests, so few samples): median 1,282 ms (14 requests, 19 December to the S2 merge), 1,826 ms (7, between the S2 and S3 merges), 1,106 ms (2, after S3). It does not show that production is slower than before the rework; the sample is too small to show more.

## What would be needed for 0.63 s on the old harness

About half of the remaining statements would have to go. Most are the per-batch statements of the shared title and name readers; grouping them means changing those readers for every consumer, and each grouped statement still pays the proxy's `prepare` and `bind`.
