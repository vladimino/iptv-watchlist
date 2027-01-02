# AIR-1323: D1 overload refusals at the start of a daytime Discovery series

Date: 1 January 2027 (UTC). Card: [AIR-1323](https://trello.com/c/pAxNldZx).

## Method and scope

Read-only Worker logs of the period 28 December 2026 to 1 January 2027, read by the task coordinator, and code reading on `main`. No production write. The log queries were not re-run by the author of the change.

## Observations

- 108 `discovery_workflow_step_failed` records with a D1 overload refusal, 69 of them in minutes 8 and 9 of the hour.
- The hourly tick starts about `hh:08:34`, creates the instance of a due-work series about `hh:08:37` and goes on reading D1 for about a minute (`hourly_tick_handoff` duration about 60 s). The first chunk of the new instance starts at once and is refused at `hh:08:41` to `hh:08:44` after 70 to 180 statements. The retry after the stall sleep succeeds.

## Verdict and limits

The first chunk competes with the tick's own reads. This rests on timing and read volume: Cloudflare does not publish the D1 overload threshold. About 40 refusals inside long chunks of series started by a new programme are a different mechanism and are not explained here. The effect of the fix in production (no such refusals for 24 hours) is not yet verified.

## 24-hour production check of the 90 s pause (2 January 2027)

Read-only production readings by the task coordinator after [PR #2682](https://github.com/vladimino/iptv-watchlist/pull/2682) (90 s pause). The author of this section had no production access and did not re-run them. All times UTC.

- Five day passes opened by the hourly tick: the ticks of 2027-01-01T18:08Z and 2027-01-02T05:08Z, 06:08Z, 08:08Z and 09:08Z.
- Four had no refusal on the first chunk. In one, the first chunk was refused at 2027-01-01T18:10:15Z: that tick lasted 99.7 s and the chunk started 2 s after it ended.
- Duration of 64 hourly ticks: p50 63 s, p90 92 s, max 105 s.

The acceptance criterion (no such refusals for 24 hours) was not met: the 90 s pause can end while a long tick has only just finished or is still running. The pause is raised to 180 s. This rests on the tick durations above, which are a sample and not a bound. The effect of 180 s in production is not yet verified.
