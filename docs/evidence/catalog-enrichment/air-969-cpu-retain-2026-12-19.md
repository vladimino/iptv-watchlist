# AIR-969 / OPT-6: Worker CPU attribution and retain (19 Dec 2026)

Cards: [AIR-969](https://trello.com/c/Iih7DxmD), coordination [AIR-946](https://trello.com/c/HMHo39uc). Checkout `origin/main` `7f4952d0d4ce3697cde73b91b7e20d1ad73c0fc2`. Read-only L0: Cloudflare GraphQL Analytics, retained Workers Logs, the Worker deployment list, and an offline caller map. No D1/R2 read, no SQL, no production write, no Billing retry, no artificial load, no new telemetry.

**Disposition: retain.** No independent CPU code change. Sampled Analytics is not Billing. D1 or wall latency is not CPU.

## Attribution depth

One bounded pass on 18 Dec 2026 UTC, then stop.

1. `workersInvocationsAdaptive` for script `iptv`, grouped by `eventType` and `scriptVersion`. Analytics has no Workflow-name dimension. Raw `rpc` does not identify a producer.
2. Workers Logs calculations on `$metadata.type=cf-worker-event` for the same day. Logs label those invocations `workflow` and name `$workers.entrypoint`.
3. Deployment list mapping the day's script versions to merge messages.
4. A few invocation samples and existing `discovery_catalog_read` lines.
5. Offline map of the named Workflows. No in-repo CPU profile covers the live Catalog Enrichment drain or Discovery chunk. The 9 Nov 2026 projector view profile is a retired path.

## 18 Dec 2026 UTC totals

GraphQL Analytics, `cpuTimeUs` converted to ms:

| eventType (Analytics) | requests | CPU ms | share |
|---|---:|---:|---:|
| rpc | 458 | 1,169,004 | 90.2% |
| fetch | 260 | 90,821 | 7.0% |
| cron | 867 | 36,009 | 2.8% |
| **total** | 1,585 | **1,295,834** | 100% |

This matches the AIR-946 baseline (1.296M ms, RPC 1.169M). RPC CPU quantile p50 is 1,652,875 µs (~1.65 s); p99 ~20.6 s.

Retained invocation logs, same day, `sampleInterval` 1 on the returned groups:

| logs eventType | invocations | CPU ms | p50 CPU ms |
|---|---:|---:|---:|
| workflow | 463 | 1,176,618 | 1,648 |
| fetch | 229 | 49,525 | 4 |
| scheduled | 865 | 35,325 | 28 |

Logs and Analytics agree that Workflow/RPC is about 90% of CPU. Fetch totals disagree (Analytics 90.8k vs logs 49.5k). Neither series is Billing. Cron and scheduled agree closely.

## Workflow producers (logs, 18 Dec UTC)

| entrypoint | invocations | CPU ms | share of workflow CPU | avg CPU ms | p50 CPU ms | wall ms |
|---|---:|---:|---:|---:|---:|---:|
| CatalogEnrichmentWorkflow | 424 | 728,599 | 61.9% | 1,718 | 1,619 | 83,874,167 |
| DiscoveryWorkflow | 31 | 415,307 | 35.3% | 13,397 | 12,633 | 23,951,261 |
| EpgWorkflow | 3 | 31,950 | 2.7% | 10,650 | 5,312 | 756,928 |
| LetterboxdWorkflow | 4 | 670 | 0.06% | 168 | 169 | 108,468 |
| ProducerWorkflow | 1 | 92 | ~0 | 92 | 92 | 6,209 |
| PredictionStartWorkflow | 0 | 0 | 0 | — | — | — |

Wall time is I/O wait. Catalog Enrichment samples: about 1.8–3.4 s CPU against about 560–630 s wall, `rpcCallCount` 10. Discovery samples: about 14–23 s CPU against about 800–1,076 s wall, `rpcCallCount` about 90–120.

## Versions on 18 Dec

Most of the day's RPC CPU ran on `0dc5989f-a996-45ea-84c9-3852160bab10` (deployed 16 Dec 2026 18:32 UTC, AIR-948 #1683): 355 RPC requests, 564,738 ms. Later 18 Dec deploys (`84f3c1f2`, `4c424267`, `59cb2412`, `6c757778`, `f6a01df1`, `8f160807`) split the rest. A version split does not name a Workflow.

## Inner CPU: unknown

Payload parse/serialize, repeated computation, and D1-result processing are not split by Analytics or by the retained run summaries used here. Catalog Enrichment drain totals live in D1 `projection_run`; this pass did not run production SQL. Console lines on that entrypoint were upstream traffic and orchestration warnings, not a CPU breakdown. Closing that gap would need a new telemetry subsystem or an artificial profile load. Both are out of scope. The card allows unknown when the available breakdown cannot identify the inner producer.

## Observations that are not OPT-6 work

- Fetch logs: `GET /api/enrichment/view` 7 invocations, 18,750 ms CPU, p50 3,305 ms. Real per-request CPU, small against Workflow. Changing that view is a product read path, not proven waste.
- `discovery_catalog_read`: 214 DiscoveryWorkflow lines, about 14,859 rows returned, about 2,062 ms **wall** average. The log field `ms` is application wait, not CPU. Redundant whole-catalog D1 reads belong to Discovery / [AIR-968](https://trello.com/c/yKAZjbPV) if they are avoidable.
- CPU that would fall because Person writes, receipts/CAS, search updates, identity snapshots, or schema probes become cheaper belongs to AIR-964 through AIR-968. This note does not count those savings.

## Why retain

No proven independent CPU waste. Reducing Catalog Enrichment or Discovery CPU by doing less useful work would change throughput or cadence. Cadence, concurrency, budget, throughput and product semantics were not changed. Shared modules were not edited.

## Limits

- Sampled GraphQL Analytics and Workers Logs, not the invoice. Account Billing was previously 403 and was not retried.
- Log coverage is not identical to Analytics, especially for fetch.
- One UTC day. Not a monthly forecast and not O5 acceptance.
- Inner CPU remains unknown.
- No before/after production comparison, because no code changed.
