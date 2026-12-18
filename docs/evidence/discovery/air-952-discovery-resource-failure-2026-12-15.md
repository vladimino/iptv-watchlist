# AIR-952: Discovery resource failure of 15 Dec 2026

Read-only (L0) evidence: Workers Logs of Worker `iptv` (line `discovery_workflow_step_failed`) and the `iptv-discovery` Workflow instance list. No chunk, retry, reset, lease change or other production write was made. All times UTC. For the 15 Dec bursts, version pins and request ids are **not** recorded (see Gaps); the 17 Dec addendum below records the series, programme and Worker version pins it could read.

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

- For the 15 Dec bursts, the production Worker version (and Workflow version) and the platform request ids were not read in this session. The 17 Dec addendum records the series, programme and Worker version it could read.
- AIR-946 reconciliation: see the 17 Dec section below. No causal link to any change is claimed.
- The recovery contract (a foreign unfinished status) is a separate Concept Brief on the card; nothing here changes it.

## 17 Dec 2026: an observed fingerprinted sample (read-only, L0)

Source: Workers Logs of Worker `iptv`, line `discovery_workflow_step_failed`, 17 Dec 2026 00:00-24:00 UTC, read through the Workers Observability query API (events, filtered by service and event name only). No Discovery, EPG, TMDB or prediction run, retry, reset, flag, migration or Task was made. This is the observed fingerprinted sample of the `tokens` instrumentation of PR #1635, not a claim that 17 Dec is the first day it existed. Counters are the cumulative meter of the invocation up to the line (see Counter scope above); it spans attempts and steps and is not an authoritative platform budget counter.

Provenance of the retained lines: the first two bursts are Workflow series 11, the last is series 22, all of programme `252e4a3f-9efe-436c-81af-6c0e62cdb98d` on Worker version `0dc5989f-a996-45ea-84c9-3852160bab10`. Seven lines are three failures (one step attempt each), not seven.

| Time (UTC) | Burst | Step | Failing phase | `class` | `causeClass` | statements | requests | d1Queries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 18:08:15 | 1 (series 11) | chunk, cause line | availability_binding | limit_exceeded | limit_exceeded | 1062 | 338 | 362 |
| 18:08:15 | 1 | chunk, outer (`discovery_unavailable`) | not logged | code | limit_exceeded | 1064 | 340 | 364 |
| 18:09:45 | 2 (series 11) | chunk, cause line | replay_assignment | limit_exceeded | limit_exceeded | 2137 | 717 | 763 |
| 18:09:45 | 2 | chunk, outer | not logged | code | limit_exceeded | 2139 | 719 | 765 |
| 19:20:53 | 3 (series 22) | chunk, earliest observed line | candidate_decision | code | limit_exceeded | 6194 | 3841 | 4063 |
| 19:20:53 | 3 | chunk, outer | not logged | code | limit_exceeded | 6197 | 3844 | 4066 |
| 19:20:55 | 3 | owner | n/a | code | limit_exceeded | 6199 | 3846 | 4068 |

`class` was `code` on five lines (the typed `discovery_unavailable` wrapper) and `limit_exceeded` on two; `causeClass` was `limit_exceeded` on all seven. Every line carries the same fingerprint `tokens`, `database`, `overloaded`, `resource`, `too_many`, on the error and on the cause. The tokens are fixed-vocabulary hints, not the verbatim message; the exact provider wording is not retained. The `candidate_decision` line of burst 3 is itself the typed wrapper, so it is the earliest observed failure of that burst, not a proven raw primary cause.

### Reading

- **Supported diagnostic interpretation: provider-reported overload.** The earliest lines of the bursts carry the overload fingerprint. That is positive evidence that the platform reported overload; it does not say what loaded the database.
- **A fixed per-invocation budget is not established, and not excluded.** The cumulative meter (338, 717 and 3841 requests) differs between bursts, but it spans attempts and steps and is not the platform's own budget counter, so the differing values neither rule a budget in nor out (the Counter scope section above and the deployment runbook say the same). No threshold is derived from them.
- **Load attribution is unknown.** What else was loading the D1 database at these times is not established, and nothing here says whether the failure follows database state, phase size or anything else. `phaseUsage`, where present (`replay_assignment` 889 prepares / 201 requests / 19 batches at 18:09:45), is recorded as a fact, not as an explanation.
- **The `limit_exceeded` label is a classification-order artefact.** The recovery classes test `/too many|exceed|limit/` before `/overload/`, so overload wording was labelled with the generic fallback. Both classes are transient, so recovery eligibility was never affected (parity test). The diagnostic class now checks `provider_overloaded` first (this change); the recovery class is untouched.
- **Natural recovery.** The Controller recorded on the card that the same programme continued after these failures and both generations drained with no live lease. The natural comparable-interruption acceptance stands; direct observation of the exact `same_generation_unfinished` branch is not claimed.

### Reconciliation with AIR-946 and open work (main `3169585`)

- AIR-946 O4a [#1688](https://github.com/vladimino/iptv-watchlist/pull/1688) (open) removes the archive COUNT statements from the two live-ledger reads of interrupted recovery. It is separate; this change does not depend on it and does not duplicate it. Whether those reads were part of the load at these times is not established.
- AIR-946 O5 (`docs/evidence/catalog-enrichment/air-946-o5-cpu-top-sql-2026-12-16.md`) is the D1 top-SQL attribution; this file adds no SQL attribution.
- AIR-720 [#1686](https://github.com/vladimino/iptv-watchlist/pull/1686) (open) is a deadline for the events-history import command, not for the Discovery Workflow. Unrelated.
- No cap, delay or backoff change is made or proposed here.

### D1 analytics slice for the 17 Dec bursts (one bounded read-only query)

Source: Cloudflare GraphQL analytics `d1AnalyticsAdaptiveGroups` for the production database `iptv`, one query, 17 Dec 2026 18:00-18:15 UTC and 19:15-19:26 UTC, per minute. No D1 SQL was run and nothing was written. The figures cover the whole database, all callers together (the Workflow, crons, Producers, UI and others); the analytics carry no caller or statement split, and adaptive groups may be sampled. They show database-wide load, not Discovery's share of it.

Columns: `events` is the group `count`; `read q` and `write q` are the sums of the per-event read-query and write-query fields; `rows read` and `rows written` are sums. `read q` plus `write q` is **not** a partition of `events` (for example 923 + 578 > 957 at 18:03, and 2636 read q > 2616 events at 19:21): an event can carry several queries and can count as both read and write. How the provider defines the fields was not established here, so compare each column with itself across minutes, not with another column.

| Minute (UTC) | events | read q | write q | rows read | rows written | note |
| --- | --- | --- | --- | --- | --- | --- |
| 18:00-18:02 | 474-969 | 442-938 | 256-392 | 0.07-0.31M | 0.5-1.0k | |
| 18:03 | 957 | 923 | 578 | 1.61M | 2.1k | |
| 18:04 | 1483 | 1402 | 902 | 2.37M | 3.2k | |
| 18:05 | 1336 | 1272 | 1238 | 4.09M | 4.8k | highest rows read and written of the minutes shown |
| 18:06 | 1524 | 1442 | 850 | 2.24M | 3.0k | |
| 18:07 | 1476 | 1403 | 937 | 2.39M | 2.8k | |
| 18:08 | 920 | 875 | 997 | 2.92M | 3.9k | burst 1 at 18:08:15 |
| 18:09 | 839 | 792 | 871 | 2.85M | 3.6k | burst 2 at 18:09:45 |
| 18:10 | 511 | 485 | 242 | 0.07M | 0.9k | |
| 18:11-18:14 | 451-1085 | 430-1029 | 169-746 | 0.06-2.42M | 0.6-2.2k | |
| 19:15-19:19 | 1126-1314 | 1059-1266 | 431-727 | 1.2-2.8M | 1.1-2.6k | five minutes without a failure line |
| 19:20 | 3371 | 3354 | 438 | 2.43M | 1.4k | burst 3 at 19:20:53 |
| 19:21 | 2616 | 2636 | 3 | 0.91M | 0 | no failure line after 19:20:55 |
| 19:22-19:25 | 655-763 | 616-724 | 132-330 | 1.7-3.3M | 0.2-1.1k | |

Reading, within what these aggregates can carry:

- **Rows read and written do not single out bursts 1 and 2.** In the minutes 18:08 and 18:09 the database read 2.9M and 2.8M rows and wrote 3.9k and 3.6k. The 13 minutes of 18:00-18:14 without a failure line read between 0.06M and 4.09M rows and wrote between 0.5k and 4.8k, so the burst minutes sit inside that band. One minute (18:05) is higher than both on reads and writes; 18:04, 18:06 and 18:07 are lower on both; 18:03 is lower. A volume of rows alone does not explain these two bursts.
- **Burst 3 coincides with a jump in events and read queries.** At 19:20 the database logged 3371 events (3354 read queries, 438 write queries), against 1126-1314 events in each of the five minutes before, and 2616 events in 19:21. This is a temporal association, not a cause: the analytics do not say whether the jump was Discovery's own retries, a reader or another caller. The failure line at 19:20:53 carries a cumulative meter of 3841 requests for one invocation across its attempts and steps; that is a different unit from the database's events per minute, so no ratio between them is drawn. The 3 write queries with 0 rows written at 19:21 are not explained (a write that changed no row would fit, but that is not established).
- **Attribution is not available from these sources.** Neither Workers Logs nor D1 analytics splits the load by caller or statement. The per-statement attribution is the AIR-946 O5 top-SQL evidence, which was taken on other days. Re-attributing 17 Dec retrospectively would need statement-level telemetry that was not retained, so the attribution is recorded as a **telemetry gap** and no wider sweep is made.

### Still open

- Attribution of the load behind the overload, and the UI causality of 15 Dec, stay INCONCLUSIVE. The bounded D1 analytics slice above was taken; it shows database-wide load only, and the caller or statement attribution for 17 Dec is a recorded telemetry gap. No repeated wide sweep. A future natural failure is attributable only if statement-level telemetry (the AIR-946 O5 top-SQL read) is taken while it is still retained.
- The wording of the 15 Dec failures is not retained, so whether a per-invocation limit contributed then cannot be decided.
