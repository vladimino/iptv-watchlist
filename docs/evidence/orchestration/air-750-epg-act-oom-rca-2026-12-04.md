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

## Next step (needs no production run)

A bounded offline reproduction of `epg_input_scan` at the production footprint (catalog cache document size, watchlist size and XMLTV body size still to be read from existing telemetry or evidence) under local workerd, measuring the live set before and after the cache parse, to confirm or reject finding 4. A fix, if the mechanism is confirmed, stays within the card (stream or drop the whole-document cache parse); a material architectural change goes to the owner first.

Documentation impact: this evidence record and the [evidence index](../README.md); no runtime, API, storage, scheduler or architecture change.
