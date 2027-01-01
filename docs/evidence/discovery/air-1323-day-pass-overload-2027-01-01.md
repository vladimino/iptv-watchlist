# AIR-1323: D1 overload refusals at the start of a daytime Discovery series

Date: 1 January 2027 (UTC). Card: [AIR-1323](https://trello.com/c/pAxNldZx).

## Method and scope

Read-only Worker logs of the period 28 December 2026 to 1 January 2027, read by the task coordinator, and code reading on `main`. No production write. The log queries were not re-run by the author of the change.

## Observations

- 108 `discovery_workflow_step_failed` records with a D1 overload refusal, 69 of them in minutes 8 and 9 of the hour.
- The hourly tick starts about `hh:08:34`, creates the instance of a due-work series about `hh:08:37` and goes on reading D1 for about a minute (`hourly_tick_handoff` duration about 60 s). The first chunk of the new instance starts at once and is refused at `hh:08:41` to `hh:08:44` after 70 to 180 statements. The retry after the stall sleep succeeds.

## Verdict and limits

The first chunk competes with the tick's own reads. This rests on timing and read volume: Cloudflare does not publish the D1 overload threshold. About 40 refusals inside long chunks of series started by a new programme are a different mechanism and are not explained here. The effect of the fix in production (no such refusals for 24 hours) is not yet verified.
