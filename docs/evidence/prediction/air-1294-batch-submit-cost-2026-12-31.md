# AIR-1294: where the time of a prediction batch submit goes

31 December 2026. Read-only: Worker logs (`prediction_step_timing`), D1 analytics (`d1AnalyticsAdaptiveGroups`, `d1QueriesAdaptiveGroups`), database and Worker settings. No production write. Times are UTC.

## Observed

- The submits are made by `iptv-prediction-executor` Workflow invocations. The executor submits a group of at most 3 Films (`CONCURRENCY` in `src/prediction-executor.js`, AIR-1246). The timing line carries no Film count, so the exact size of each logged submit is not known from it.
- The submit lines read (09:15-09:53, without the 129 s one) take about 18-31 s with 148-191 D1 calls and 275-376 statements; `wallMs` equals `d1.busyMs`, and most single calls of the 09:45-09:54 window take 110-135 ms.
- The database itself is not occupied for that time: from 09:47 to 09:54, a window with seven submits and one start, the summed query execution time of all queries was about 2.0 s. The median query batch time per minute is 0.15-0.3 ms. The D1 primary is in WEUR.
- The wall time of an ordinary submit is therefore round trips (calls times latency), not database execution.
- The 129 s submit (09:19:02, status 409) is three calls of about 34 s each (one batch, one `canonical_revision` read, one `person_record` read); the rest is at the usual latency. D1 was reported reset for exceeding its CPU time limit at 09:18:26 and 09:19:01.

## Conclusions and limits

- The logs do not support that a submit holds D1 for tens of seconds. The 129 s submit waited on a database that was stalled; what stalled it is **not** established. Query analytics of 09:15-09:21 show no statement of the submit among the expensive ones.
- The 503 responses are therefore **not** shown to be fixed by any change to the submit.
- The placement of the executor instance is not observable in the logs. That its missing `locationHint` explains the 115 ms round trip is an inference from [AIR-816](../../architecture/scheduling-and-orchestration.md), where the same kind of sequential work ran 2.5 to 6 times slower away from WEUR. It is to be checked after delivery from the `ms / n` of new `prediction_step_timing` lines.
- Local fixture, no credits, D1 calls before and after the concurrent reads: a 2-Film group 94 and 92, an 8-Film group 112 and 104, a 10-Film group 124 and 108 (410 and 401 statements). The 8- and 10-Film groups are **not** the executor's shape. For its groups of at most 3 the change saves only a few calls out of about 150-190, so **no large latency win is expected from it**. Production Films have credits; the saving there is not measured. The 2-to-8-Film growth is 18 calls before and 12 after (the two commit calls per Film).
- Any material latency gain would have to come from the placement hint, which is not yet verified.
- `batch_start` (216-235 calls, 1,180-1,357 statements, about 930,000 rows read) already reads concurrently; it is a different cost and is not changed.
