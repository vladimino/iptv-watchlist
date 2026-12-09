# EPG seal step interruption and run recreation (AIR-917), 9 December 2026

Status: evidence for the AIR-917 fix (parts A and B). Sanitized: no payloads, keys or tokens. The three read-only RCA handoffs are comments on the AIR-917 Trello card: [Handoff 1, L0 RCA](https://trello.com/c/qqnEgY8d#comment-6b198d555941a153c0dde9c2), [Handoff 2, diagnostics](https://trello.com/c/qqnEgY8d#comment-6b198f589204beeda6b044d4) and [Handoff 3, offline memory measurement](https://trello.com/c/qqnEgY8d#comment-6b19911e47ba2c1365a86efd). Serving evidence: Cloudflare Workers observability (read-only telemetry query, service `iptv`) and IPTV MCP L0 reads of 9 December 2026 (counts only: `Worker exceeded memory limit.` 0 on 7 Dec, 4 on 8 Dec, 22+ on 9 Dec).

## Proven mechanism

1. `seal_stage` of the 14k-item catalog is the memory-heaviest span of the EPG Workflow. When the shared isolate passes the 128 MB limit the isolate is killed ("Worker exceeded memory limit."); the step throws nothing it could classify.
2. The killed step never released its step lease and recorded nothing, so the executor's failure budget stayed at 0/0 (an interrupted step was not a failure) and the run's `updatedAt` did not move.
3. After 15 minutes without an update `drive` judged the `epg`-stage run stale and started a new sync run, so the loop repeated without bound while the Discovery priority pause stayed on.

The root cause of the baseline memory shift between 7 and 8 December remains INCONCLUSIVE (the seal code is identical, the input grew 1.7%). Catalog Enrichment was not shown to be involved and is not changed.

## Part B: peak memory of `seal_stage`

Offline harness: `scripts/epg-path-a-feasibility.mjs measure ... --repeat N` runs the real, unchanged `stageSealedGeneration` against a synthetic fixture of production proportions (14k active items, about 99 MB archive, 1973 departures, 200 returns) in a vm context with a 128 MB heap limit, sampling `process.memoryUsage()` at each phase boundary. Node heap plus external is a proxy, not Cloudflare's accounting.

| Peak heap+external, MB (min/median/max) | Before | After |
| --- | --- | --- |
| Whole stage, 1973 departures | 134.1 / 137.8 / 149.8 | 118.3 / 120.9 / 125.9 |
| Heap | 83.2 / 86.1 / 90.8 | 80.3 / 82.6 / 84.2 |
| External | 48.8 / 52.2 / 59 | 37.1 / 39 / 41.6 |

Median peak -12.3%, worst case -16%. R2 puts (70), gets (81) and bytes read and written are identical; stage wall time is not worse (2896 → 2751 ms median).

Changes: (1) `writeLedgerSegment` serialises each archive segment once (it encoded it three times) and hashes the bytes; (2) `epgSync` drops the mirrors, the scan result and the unused catalog before `seal_stage` (they were dead but held through the heaviest span), proven by a WeakRef and forced-GC test (`tests/epg-seal-retention.mjs`) that fails on the previous code.

Measured and rejected: archive concurrency 1 instead of 2 gives +0.5% peak and +8% wall time. The remaining peak is dominated by the plan state held at `stage_start` (about 84 MB heap); the 25-30% target is not reached by this change and needs a plan-state reduction (streaming the departure records), which is not done here.

## Part A: interrupted step accounting and run identity

- `act` reads the step lease before taking it. A lease that is expired, not released and of kind `executor` is a confirmed interrupted attempt. It is counted under the failure budget exactly once as `step_interrupted` (transient, cause unknown), keyed by the dead lease's holder id kept in `control.interrupted`; the dead lease stays until the count is committed, so a replay or a lost control write counts it once.
- The action sleeps for the cooldown instead of retrying in place; the fifth consecutive (or twelfth total) interruption quarantines the run as `budget_exhausted` and nothing further runs.
- While the last failure is `step_interrupted`, `drive` resumes the same run of the Madrid day whatever its `updatedAt` age. Day, run identity, checkpoint, receipt and ownership fences are unchanged; a busy answer, a live step and a normal continuation are not failures.
- Telemetry: the sanitized `epg_step_interrupted` event (ids, times, counts, last checkpoint phase, `cause: unknown`).
- Tests: `tests/epg-orchestration.mjs` block 8 (counted once, replay does not double count, resumed without `/api/sync/start`, healthy and live steps spend nothing, bounded exhaustion).

An in-flight Workflow instance is not resumed by a deploy; the new accounting applies from the first action of the deployed version.

## Not done / limits

No production writer, flag, schedule, migration or manual run was used. Production acceptance (a new natural EPG publication within 15 minutes of its due time, or an explicit owner disposition) is still required.
