# AIR-881: statement cost of the first Discovery chunk of a new generation

8 December 2026 (UTC). L0 only: Workers Logs read, one read-only D1 `SELECT`, offline tests. No chunk, sync, TMDB, retry, lease reset, rollover, flag, Task, migration or D1/R2 write.

## Observations (UTC, Worker `iptv`)

| Chunk | Time | Failure phase | Metered statements | Batches |
| --- | --- | --- | --- | --- |
| first, `chunk-9-1` | 16:20:16Z | `preflight`, cause class `limit_exceeded` | 552 | 11 |
| second, `chunk-19-1` | 16:21:50Z | `preflight`, cause class `limit_exceeded` | 1 149 (instance 1 278) | 23 |

`failedAt=preflight` is the last open phase, not proof that preflight spent the budget: the meter counts the whole step.

## Diagnostic (c): replay backlog of the published run (read-only D1, 22:46Z)

Published run `11bfd05f-…`: 582 Discovery slots assigned, 9 203 verified current observations, 17 990 verified slots (upper bound of what replay can assign). The new generation starts with almost nothing assigned, so the first chunks of a generation run the full replay (`sameRun=false`, no resting lap).

## Diagnostic (b): offline measurement (`tests/discovery-replay-statement-cost.mjs`)

One replay page (`REPLAY_PAGE`=96 observations) on a new-generation fixture costs **251 metered statements in 6 batches** (reads plus `SLOT_BATCH`=38 slot inserts per batch) and writes 224 slots; 1.12 statements per restored slot. Production chunk 1 (552 statements / 11 batches) is two pages plus the cheap pass; chunk 2 (1 149 / 23) is about four pages. Replay is limited by time (`PAGED_REPLAY_BUDGET_MS`=10 s), not by statements. Projected for the 17 990-slot backlog: about 20 000 statements, 40 chunks at a 512 cap or 21 at 1 000.

## Diagnostic (a): per-phase statements

`inPhase` records the metered statements spent in each named phase of a chunk and attaches the map to a failing error; the `discovery_workflow_step_failed` log line carries it as `phaseStatements` (fixed phase names, integers only). A later failure therefore shows which phase spent the budget.

## What is not established

Which limit fired is still unproven: 1 149 exceeds the 1 000 D1-queries-per-invocation limit, but 552 does not. The per-phase log is the diagnostic that closes this on the next failure. No fix is part of this change.
