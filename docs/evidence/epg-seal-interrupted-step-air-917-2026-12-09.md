# EPG seal step interruption and run recreation (AIR-917), 9 December 2026

Status: evidence for the AIR-917 fix (parts A and B). Sanitized: no payloads, keys or tokens. The three read-only RCA handoffs are comments on the AIR-917 Trello card: [Handoff 1, L0 RCA](https://trello.com/c/qqnEgY8d#comment-6b198d555941a153c0dde9c2), [Handoff 2, diagnostics](https://trello.com/c/qqnEgY8d#comment-6b198f589204beeda6b044d4) and [Handoff 3, offline memory measurement](https://trello.com/c/qqnEgY8d#comment-6b19911e47ba2c1365a86efd). Serving evidence: Cloudflare Workers observability (read-only telemetry query, service `iptv`) and IPTV MCP L0 reads of 9 December 2026 (counts only: `Worker exceeded memory limit.` 0 on 7 Dec, 4 on 8 Dec, 22+ on 9 Dec).

## Proven mechanism

1. `seal_stage` of the 14k-item catalog is the memory-heaviest span of the EPG Workflow. When the shared isolate passes the 128 MB limit the isolate is killed ("Worker exceeded memory limit."); the step throws nothing it could classify.
2. The killed step never released its step lease and recorded nothing, so the executor's failure budget stayed at 0/0 (an interrupted step was not a failure) and the run's `updatedAt` did not move.
3. After 15 minutes without an update `drive` judged the `epg`-stage run stale and started a new sync run, so the loop repeated without bound while the Discovery priority pause stayed on.

The root cause of the baseline memory shift between 7 and 8 December remains INCONCLUSIVE (the seal code is identical, the input grew 1.7%). Catalog Enrichment was not shown to be involved and is not changed.

## Part B: peak memory of `seal_stage`

Delivered separately (first slice only, merged in #1426): see [EPG seal_stage memory, first slice](epg-seal-memory-first-slice-air-917-2026-12-09.md). The remaining plan-retention optimisation is a later PR on the same card; part B is not complete.

## Part A: interrupted step accounting and run identity

- The executor step lease records the run key and series it was taken for. `act` reads the lease (unreadable: fail closed, nothing runs) before taking it. A lease that is expired, not released, of kind `executor` and bound to THIS control (same mode revision, Madrid day and series) is a confirmed interrupted attempt. A lease of another day, another series, an older mode, or a legacy lease with no binding is never charged here; a step whose control commit names its holder (`lastStep.holder`) only failed to release and is not charged; the instance of a terminal series is charged by `ensure`, which skips a second charge when that series' interruption was already counted.
- Before charging, the durable outcome is reconciled: an unreadable run keeps the evidence unconsumed; a `complete` run, an observed forward checkpoint or an unclaimed seal transition is left to `drive` (no charge, no quarantine at the cap boundary; the observed run identity is pinned and persisted); a claimed seal or a later seal phase with an unchanged checkpoint is not progress and spends the bounded budget. `ensure` never deduplicates an unsafe outcome and deduplicates a terminal instance only while no step has committed since the count; a terminal-first recovery pins the run for resume and is deferred while the run identity cannot be read.
- The count is `step_interrupted` (transient, cause unknown), keyed by the dead holder id in `control.interrupted` (carried through a same-day successor), and written by one compare-and-set that also requires the lease row to still be at the observed revision, so a release, a replacement or a replay is never charged twice or after the evidence moved; the dead lease stays in place until the count commits.
- The action sleeps for the cooldown; the fifth consecutive (or twelfth total) interruption quarantines the run as `budget_exhausted` and nothing further runs.
- `control.resume` records the run of the Madrid day (read from `sync.json` when the interruption is counted). `drive` resumes that run whatever its `updatedAt` age and whatever failure label a later step left, until a new run is started or the run completes. Day, run identity, checkpoint, receipt and ownership fences are unchanged; a busy answer, a live step and a normal continuation are not failures.
- Telemetry: the sanitized `epg_step_interrupted` event (ids, times, counts, last checkpoint phase, `cause: unknown`).
- Tests: `tests/epg-orchestration.mjs` block 8 (counted once, replay, previous day / other series / stale mode / legacy lease not charged, committed step with a lost release, unreadable lease then one count, lease replaced before the write, resume across a changed label, terminal instance not double charged, bounded exhaustion).

An in-flight Workflow instance is not resumed by a deploy; the new accounting applies from the first action of the deployed version.

## Not done / limits

No production writer, flag, schedule, migration or manual run was used. Production acceptance (a new natural EPG publication within 15 minutes of its due time, or an explicit owner disposition) is still required.
