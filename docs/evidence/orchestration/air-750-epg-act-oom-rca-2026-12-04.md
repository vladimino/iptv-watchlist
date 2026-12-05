# AIR-750: EPG Workflow `act` step memory kills, interim RCA (4 December 2026)

[AIR-750](https://trello.com/c/5o30hUs1). Read-only L0 only: Workers Observability telemetry queries (`view=events`, `dry=true`, service `iptv`, retention window 27 Nov to 4 Dec 2026) and source reading at `origin/main` `84f8b6d`. No Workflow invocation, retry, replay, data write, flag, Task or schedule change. **Operational authority: none.** This record is interim: it localizes the kills, it does not establish the allocation site.

Times are UTC (Madrid = UTC + 1 h). Version ids below are Worker script version prefixes from telemetry, not Git SHAs and not Workflow versions.

## Observed

Platform `Worker exceeded memory limit.` events whose trigger is an `epg_*` Workflow instance, queried for the 15:55-16:40 UTC window of each day (the daily EPG run starts about 16:00 UTC):

| Day | Instance | Version | Kill (UTC) | Step and place of the last marker |
| --- | --- | --- | --- | --- |
| 27-29 Nov | none | | | no EPG kill in the window |
| 30 Nov | `epg_20261130_0` | `409cafdd` | 16:01:22.9 | `act-1` attempt 1: `epg_input_scan` entered at 16:01:21.3, killed 1.6 s later |
| 1 Dec | `epg_20261201_1` | `b0889b2c` | 16:09:37.8 | `act-7` attempt 1: `seal_queue` and `seal_certify` had exited (16:09:35.4), outer `seal_queue` exit at 16:09:37.35, killed 0.4 s later |
| 2 Dec | `epg_20261202_0` | `49397d10` | 16:01:20.6 | `act-1` attempt 1: only `epg_continuation entered` (16:00:58.4); no `epg_phase` line at all, so the kill came before or at the very start of `epg_input_scan` |
| 3 Dec | none | `bc8628af` | | no EPG kill (the 13 kills of that window belong to Discovery, AIR-746) |

Every killed `act` was retried by the platform and the retry finished within about a second (2 Dec: 16:01:30.6-16:01:31.3; 30 Nov: 16:01:33.1-16:01:33.9; 1 Dec: 16:09:47.9-16:09:48.9). A second `epg_continuation` line for 1 Dec was later closed as `interrupted` with `cause: unknown` by the next day's run (`closedAt` 2 Dec 16:00:58.4), which is the stale `entered` record of the killed attempt, not a second failure.

## Findings

1. **The kill does not happen on every daily run.** Three of the days queried (30 Nov, 1 Dec, 2 Dec) show an EPG kill; 27-29 Nov and 3 Dec show none.
2. **Two different places.** 30 Nov and 2 Dec died in the `epg` stage `act-1`, at or just before the start of the XMLTV scan (`epg_input_scan`). 1 Dec died at the tail of the `seal_queue` phase. They are not shown to share one cause; AIR-460 and AIR-462 evidence (the `seal_ledger` and `seal_publish_copy` kills of 13-14 Nov) is a third and fourth place on earlier versions.
3. In the 30 Nov and 2 Dec runs the first 20 s of `act-1` (from entry at about 16:00:57-16:00:59 to 16:01:20-16:01:21) pass between `epg_continuation entered` and `epg_input_scan`. Code on that path (`epgSync`, `src/worker.js`): `epgWindowPrecheck`, the frozen-mirror check, title and people localization against the shared upstream coordinator, `loadEpgChannelPolicy`. When `frozenCanonicalMirrorsLocked` is true the `titles.json` and `people.json` mirrors are read as `{}`; whether it is true in production on these runs was **not read**. The 20 s may be waiting on upstream localization rather than heap growth. This is **not measured**.
4. Inside `epg_input_scan` the callback reads `epg/discovered-films.json` as one parsed document (the catalog-only cache) and then streams the XMLTV body through `scanEPG` with the watchlist and that cache as the film index. Parsed cache, watchlist and the scan state coexist in one isolate. This is the first candidate for the 30 Nov and 2 Dec kills and is a **hypothesis**.

## Not proven

- Peak memory, allocation site and which object set was live when the isolate was killed. The existing `epg_memory_boundary` markers are size proxies and cover the seal phases only; `epg_input_scan` has no byte or heap marker inside it.
- The cause of the 1 Dec `seal_queue` kill. The last markers show `seal_queue` finishing, so the work after it (for example the step result or a concurrent Discovery projection read in the same isolate: a `discovery_catalog_read` line appears at 16:09:05); the code was not traced further is the unmeasured gap.
- Whether the clean 3 Dec run reflects a change or only variance. The 4 Dec window returned no kill, but it was not confirmed that the run had already happened when queried.

## Update: offline profile and a shared-isolate lead

**Production `epg_input_scan` summary lines** (same telemetry): the scan itself completes at the same catalog size on other days, so the catalog size alone does not kill it.

| Day | Step | Scan wall time | films / discovery / catalog | Outcome |
| --- | --- | --- | --- | --- |
| 29 Nov | `act-1` | 4.3 s | 305 / 13,714 / 13,092 | completed |
| 2 Dec | `act-3` (retry path after the `act-1` kill) | 11.6 s | 308 / 13,917 / 13,467 | completed |
| 3 Dec | `act-1` | 20.3 s | 305 / 13,835 / 13,583 | completed |

**Offline profile** (`scripts/epg-input-scan-profile.mjs`, Node, built bundle, synthetic 13,500-film catalog document of 8.1 MB, 396 watchlist films, chunked XMLTV stream, production feed size not measured): parsing the catalog document adds about 21 MB of heap, the catalog-only list copy about -6 MB net (the parsed object is dropped), `scanEPG` retains about 39 MB at 150,000 programmes and 62 MB at 400,000 programmes after GC (peak heap plus external 214 MB and 342 MB, a Node figure that includes the built bundle and is **not** the workerd limit). Retained memory grows with the number of programmes. This ranks stages; it does not reproduce a kill, and it does not say the scan is what was killed.

**The kills coincide with the hourly cron invocation in the same isolate.** Workers Observability reports one invocation per trigger with its outcome:

| Day (UTC) | `0 * * * *` cron invocation | `epg_*` Workflow invocation |
| --- | --- | --- |
| 29 Nov | 16:00:50, 7.9 s CPU, `ok` | 16:02:32, `ok` |
| 30 Nov | 16:01:22.215, 2.3 s CPU, `exceededMemory` | 16:01:22.913, `exceededMemory` |
| 2 Dec | 16:01:20.516, 1.8 s CPU, `exceededMemory` | 16:01:20.563, `exceededMemory` |
| 3 Dec | 16:00:31, 0.4 s CPU, `ok` | 16:02:16, `ok` |
| 1 Dec | none in 16:08-16:11 (the `1-59/2` fast cron at 16:09:31 was `ok`, 11 ms) | 16:09:37.8, `exceededMemory` |

Per `scheduled()` in `src/worker.js`, the hourly cron runs `reconcileDiscoveryWorkflow`, `EpgOrchestration.ensure` (which creates the daily EPG Workflow), `Monitor.run` and `reconcilePredictionOrdering` in parallel under `waitUntil`, in the same isolate as the Workflow's first `act` steps. The platform limit is per isolate, so a kill takes the cron invocation and the Workflow callback together. On 30 Nov and 2 Dec both died within 50-700 ms of each other; on the days both finished they were `ok`. 1 Dec has no cron overlap in the window (a `discovery_catalog_read` line appears at 16:09:05, so a Discovery step may have been a co-tenant; not traced).

This is a **correlation**: the telemetry does not say which of the co-resident tasks (the XMLTV scan, or the cron's Discovery reconcile, Monitor or prediction-ordering work) allocated the memory that crossed the limit. The cron-side hypothesis is at least as likely as the EPG-side one.

## Update: which cron task was running

Lines of the `0 * * * *` invocation (UTC, same telemetry), in order, for the four days with a cron record in the window:

| Day | Order of the cron lines | Ordering reconcile | Cron end | Workflow `act-1` start |
| --- | --- | --- | --- | --- |
| 29 Nov | Discovery reconcile 16:00:24, hour close refused (`epg_priority`) 16:00:26, Monitor 16:00:28, `discovery_catalog_read` 2.4 s 16:00:33 | `rebuilt`, 24.4 s, logged 16:00:50 | 16:00:50, `ok` | after 16:01:29 (scan entered 16:01:29.6) |
| 30 Nov | same order, `discovery_catalog_read` 3.5 s at 16:00:48 | no line: still running | killed 16:01:22.2 | about 16:00:59 |
| 2 Dec | same order, `discovery_catalog_read` 4.0 s at 16:00:46 | no line: still running | killed 16:01:20.5 | 16:00:56.8 |
| 3 Dec | same order | `skipped` (`not_same_generation`), 1.5 s | 16:00:31.7, `ok` | 16:00:57 |

`reconcilePredictionOrdering` logs its line only when it ends. On the two kill days it had not ended, so a queue rebuild (`buildPredictionQueue`) was still running when the Workflow's `act-1` started; on 29 Nov the same rebuild took 24.4 s and ended before `act-1`; on 3 Dec there was no rebuild. The `discovery_catalog_read` line is the rebuild's catalog read (AIR-630). This is an inference from log order, not a stack trace: the rebuild's lines are absent, not observed.

**Offline measurement of that task** (`node --expose-gc scripts/prediction-queue-benchmark.mjs --films 13500 --shows 6 --scenario generation` at this checkout, Node, sqlite D1 stand-in, in-memory R2): the rebuild alone peaks at 97 MiB absolute (82 MiB above a 15 MiB baseline), 4.8 s. The AIR-630 record gives 97-102 MiB for the same step at head. Production wall time of the rebuild was 24.4 s on 29 Nov, so production I/O keeps it live about five times longer than offline.

**What this supports and does not support.** The rebuild by itself is already about 97 MiB offline and the EPG scan adds about 21 MiB for the catalog parse and about 39 MiB retained by the scan on top of the shared bundle; together they exceed 128 MiB by any reading of these Node numbers, and the kills occur on the days they overlap. The sum is **not measured in one process**: Node heap plus external is a proxy, the harness (sqlite, in-memory R2) differs from workerd, and an overlap run in Node would not reproduce production's I/O timing. This is a strong correlation with a plausible mechanism, not a reproduced kill.

## Not covered by this finding

- 1 Dec (`seal_queue` tail, no hourly cron, 16:09): a different co-tenant or a single-task cause; not traced.
- Whether other cron tasks (Monitor, Discovery reconcile) contribute: they logged and ended before the kill window on all days.

## Options (material scheduling choice, owner decision before implementation)

- **A. Serialize inside the cron:** run `EpgOrchestration.ensure` (which creates the daily Workflow) only after `reconcilePredictionOrdering` has ended. Small change; delays the EPG start by the rebuild time (about 25-35 s on rebuild days).
- **B. Reuse the existing executor step lease:** the Workflow `act` already sleeps with `step_lease_held` when another holder has the step lease. Take that lease for the duration of the ordering rebuild, so `act-1` waits instead of overlapping. Reuses an existing mechanism and also protects later steps; the rebuild must tolerate a held lease (skip or wait) and the lease TTL has to cover its 25-35 s.
- **C. Reduce the footprint further:** shrink the rebuild or the scan live set. Larger work, no safety bound against another co-tenant.

Recommendation: B. One mechanism for one responsibility (never two EPG-relevant memory-heavy tasks in the isolate), no new scheduler or cap, no delay of EPG on days without a rebuild.

Documentation impact: this evidence record and the [evidence index](../README.md); no runtime, API, storage, scheduler or architecture change.
