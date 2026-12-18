# AIR-952: Discovery resource failure of 15 Dec 2026

Read-only (L0) evidence: Workers Logs of Worker `iptv` (line `discovery_workflow_step_failed`) and the `iptv-discovery` Workflow instance list. No chunk, retry, reset, lease change or other production write was made. All times UTC. Version pins and request ids are **not** recorded here (see Gaps).

## Observed

Each burst is the lines of one Workflow step attempt, oldest first. `class` / `causeClass` are the diagnostic classes of the thrown error and of its cause (`limit_exceeded` is the generic fallback `/too many|exceed|limit/`; `unclassified` means text that matched nothing). The counters are the cumulative meter of the invocation up to that line (see Counter scope).

| Time | Step | Failing phase | code / class | causeClass | statements | requests | d1Queries |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 16:33:55 | chunk | not logged | code | limit_exceeded | 2664 | 2019 | 2113 |
| 16:33:55 | chunk | not logged | code | limit_exceeded | 2667 | 2022 | 2116 |
| 16:33:56 | owner | n/a | code | limit_exceeded | 2669 | 2024 | 2118 |
| 16:39:29 | chunk | not logged | code | limit_exceeded | 5257 | 3996 | 4200 |
| 16:39:29 | chunk | preflight | limit_exceeded | limit_exceeded | 5255 | 3994 | 4198 |
| 17:38:43 | chunk | final_checkpoint | code | limit_exceeded | 2195 | 1670 | 1759 |
| 17:38:43 | chunk | not logged | code | limit_exceeded | 2198 | 1673 | 1762 |
| 17:38:44 | owner | n/a | code | limit_exceeded | 2200 | 1675 | 1764 |
| 17:48:06 | chunk | candidate_decision | code (`discovery_unavailable`) | **unclassified** | 528 | 406 | 427 |
| 17:48:06 | chunk | not logged | code (`discovery_unavailable`) | limit_exceeded | 531 | 409 | 430 |
| 17:48:07 | owner | n/a | code | limit_exceeded | 533 | 411 | 432 |
| 17:49:31 | chunk | replay_assignment | limit_exceeded | limit_exceeded | 721 | 591 | 615 |
| 17:49:31 | chunk | not logged | code (`discovery_unavailable`) | limit_exceeded | 723 | 593 | 617 |
| 17:49:32 | owner | n/a | code | limit_exceeded | 725 | 595 | 619 |
| 17:51:03 | chunk | not logged | other / unclassified | limit_exceeded | 844 | 711 | 736 |
| 17:51:03 | stall | n/a | code | limit_exceeded | 846 | 713 | 738 |

Reading the lines:

- The first line of the 17:48:06 burst, the one with the failing phase `candidate_decision`, has an **unclassified** cause; `limit_exceeded` appears only on the later outer line of the same burst, at +3 statements. The two lines are different exceptions. Which of them is the provider's primary failure is not established; a temporal association is not a cause.
- At 17:49:31 the phase usage at the failure (`replay_assignment`) was 5 prepares and 5 requests, in an invocation that had counted 591 requests before it.
- `owner` / `stall` lines follow within a second of the `chunk` line with `instanceStatements` about equal to the chunk's total plus two. They are secondary to the chunk line.
- Workflow instances 8 (17:34:47 to 17:47:03), 9 (17:47:02 to 17:51:15), 10 and 11 ended `complete` (Workflow API, status only).

## What this does and does not establish

- `limit_exceeded` is a fallback class on wording that matched `/too many|exceed|limit/` and none of the documented D1 wordings of AIR-881 (`api_request_limit`, `bind_limit`, `sql_size_limit`, `result_size_limit`). The primary exception of the 17:48:06 burst matched no class at all.
- **No threshold is established by these counters.** The lines carry cumulative values at different points of different invocations, so their different totals neither exclude an invocation-level limit nor show another limit. The meter is created before the accounted step callback, logs its cumulative value on failure, while a successful step reports a delta. The data that would compare invocations (per-invocation or per-step start and end meter, step attempt and instance ids) is not in these lines.
- The exact provider limit, and which exception is primary in each burst, are **INCONCLUSIVE**. Discovery's own code throws no message that matches the fallback pattern, so the wording of at least the outer lines comes from the platform or from a wrapped read.

## Gap closed by this change (hints only)

- The raw wording was never logged. The failure line now carries `tokens`: fixed-vocabulary hints of the error and its causes (first 200 characters, quoted parts removed), see the [deployment runbook](../../runbooks/deployment.md). They are hints, not a classification: ambiguous wording (`D1_ERROR: resource limit`) gives `database` and `resource`, unknown wording gives an empty list.
- `writeDecisionDelta` could replace the exception of a rejected decision commit with the exception of its own settlement read (the next read after a resource failure). `keepFirstFailure` now keeps the first exception in memory, and the log line carries its fingerprint as `first`, apart from the secondary. Settlement, fence, retry and recovery are unchanged (offline test `tests/discovery-first-failure-fingerprint.mjs`: real writer, injected commit and read failures).
- The original chunk failure is now logged once where `advanceDiscovery` catches it (frozen meter, before assessment, checkpoint and release), also when the checkpoint then succeeds and the failure is returned as a typed result. Before, it was logged only if the checkpoint threw, so a recovered failure left no line. A failing checkpoint adds a separate secondary line and does not repeat the original (offline test `tests/discovery-chunk-failure-log.mjs`, real Workflow loop and chunk; it fails on the previous code with an empty log).
- `first` is always present in the line, `null` when no first exception was kept. Not covered: a first exception that no code path keeps (a platform termination, or a settlement path other than `writeDecisionDelta`).

## Gaps

- The production Worker version (and Workflow version) of each burst, and the platform request ids, were not read in this session.
- AIR-946 reconciliation: see the 17 Dec section below. No causal link to any change is claimed.
- The recovery contract (a foreign unfinished status) is a separate Concept Brief on the card; nothing here changes it.

## 17 Dec 2026: the first failures with the new fingerprint (read-only, L0)

Source: Workers Logs of Worker `iptv`, line `discovery_workflow_step_failed`, 17 Dec 2026 00:00-24:00 UTC, read once through the Workers Observability query API (events, no filter beyond service and event name). No Discovery, EPG, TMDB or prediction run, retry, reset, flag, migration or Task was made. This is the first day with the `tokens` fingerprint of PR #1635 in production. Counters are cumulative values of the invocation up to the line; ids are not recorded.

| Time (UTC) | Step | Phase | statements | batches | requests | d1Queries | tokens (error / cause) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 18:08:15 | chunk (cause line) | availability_binding | 1062 | 24 | 338 | 362 | database, overloaded, resource, too_many / same |
| 18:08:15 | chunk (outer, `discovery_unavailable`) | not logged | 1064 | 24 | 340 | 364 | same |
| 18:09:45 | chunk (cause line) | replay_assignment | 2137 | 46 | 717 | 763 | same |
| 18:09:45 | chunk (outer) | not logged | 2139 | 46 | 719 | 765 | same |
| 19:20:53 | chunk (cause line) | candidate_decision | 6194 | 222 | 3841 | 4063 | same |
| 19:20:53 | chunk (outer) | not logged | 6197 | 222 | 3844 | 4066 | same |
| 19:20:55 | owner | n/a | 6199 | 222 | 3846 | 4068 | same |

Seven lines, three bursts; every line carries the same fingerprint, `database`, `overloaded`, `resource`, `too_many`, on the error and on the cause. The recorded `causeClass` and `class` are `limit_exceeded` on all of them.

### Reading

- **Provider overload, not a fixed per-invocation budget (for these three bursts).** The wording is the platform's own overload message (`overloaded` with `too many`) three times, at 338, 717 and 3841 requests and 1062, 2137 and 6194 statements. A per-invocation budget would fail at one value; these differ by a factor of about 6 to 11 while the wording is identical. The lowest request count (338) is far below any limit the code or the earlier 15 Dec lines suggest. This does not exclude a per-invocation limit as the cause of the 15 Dec failures: those lines had no fingerprint, and their wording is still unknown.
- **The `limit_exceeded` class was a labelling artefact.** The recovery classes test `/too many|exceed|limit/` before `/overload/`, so the overload wording was labelled with the generic fallback. Both classes are transient, so recovery eligibility was never affected (see the parity test). The diagnostic class now checks `provider_overloaded` first (this change); the recovery class is untouched.
- **Natural recovery worked through it.** The Controller recorded on the card that the same programme continued after these failures (recovery ticks `started`, both generations drained, no live lease, remaining 0). That is the durable useful progress of ADR 0261's acceptance. The `same_generation_unfinished` branch itself is not identified in the logs and is not claimed.
- **Phase usage hints at where the load sits, not why.** Where `phaseUsage` is present, `replay_assignment` is the large phase (889 prepares, 201 requests, 19 batches at 18:09:45; 923 prepares, 207 requests at 18:08:15). A failing phase with one prepare (`availability_binding`) fails under the same wording. So the failure follows the database state at that moment, not the size of the failing phase.

### Reconciliation with AIR-946 and open work (main `3169585`)

- AIR-946 O4a [#1688](https://github.com/vladimino/iptv-watchlist/pull/1688) (open) removes the archive COUNT statements from the two live-ledger reads of interrupted recovery. It reduces D1 statements per recovery read and does not change eligibility; it is the existing candidate for lower D1 pressure and is **not duplicated here**. Whether the reads it removes were part of the load at 18:08-19:20 is not established.
- AIR-946 O5 (`docs/evidence/catalog-enrichment/air-946-o5-cpu-top-sql-2026-12-16.md`) is the D1 top-SQL attribution; this file adds no SQL attribution.
- AIR-720 [#1686](https://github.com/vladimino/iptv-watchlist/pull/1686) (open) is a deadline for the events-history import command, not for the Discovery Workflow. Unrelated.
- No cap, delay or backoff change is made or proposed here: the Workflow loop already recovers from this class, and nothing in the data shows the retry cadence causing the overload.

### Still open (INCONCLUSIVE)

- The cause of the provider overload itself (what else was loading the D1 database at 18:08, 18:09 and 19:20 UTC) and the UI causality of 15 Dec. D1 analytics for those minutes (rows read/written, query duration) would be the next read-only evidence; it has not been taken.
- The wording of the 15 Dec failures. Whether a per-invocation limit contributed then cannot be decided from the retained lines.
