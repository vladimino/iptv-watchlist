# AIR-952: Discovery resource failure of 15 Dec 2026

Read-only (L0) evidence: Workers Logs of Worker `iptv` and the `iptv-discovery` Workflow instance list. No chunk, retry, reset, lease change or other production write was made. All times UTC.

## Observed

`discovery_workflow_step_failed` lines of 15 Dec 2026 (`causeClass` is `limit_exceeded` in every case; step meters are `statements` / `requests` / `d1Queries`):

| Time | Step | Failing phase | statements | requests | d1Queries |
| --- | --- | --- | --- | --- | --- |
| 16:33:55 | chunk | n/a | 2667 | 2022 | 2116 |
| 16:39:29 | chunk | preflight | 5255 | 3994 | 4198 |
| 17:38:43 | chunk | final_checkpoint | 2195 | 1670 | 1759 |
| 17:48:06 | chunk | candidate_decision | 528 | 406 | 427 |
| 17:49:31 | chunk | replay_assignment | 721 | 591 | 615 |
| 17:51:03 | chunk | n/a | 844 | 711 | 736 |

In each burst the `owner` or `stall` step failed within the same second with `instanceStatements` equal to the chunk total plus about two: a secondary failure, not a cause. Workflow instances 8 (17:34:47 to 17:47:03), 9 (17:47:02 to 17:51:15), 10 and 11 ended `complete`.

## Conclusions

- `limit_exceeded` is the generic fallback pattern `/too many|exceed|limit/`. None of the documented D1 wordings of AIR-881 (`api_request_limit`, `bind_limit`, `sql_size_limit`, `result_size_limit`) matched, so the text is not the documented `Too many API requests` message.
- The failures occurred at 427 and at 4198 D1 queries. No single statement, request or D1-query count explains them, so the 736 of the last line is not evidence of a 1000 limit. The exact limit (and whether it is per invocation, per instance or another platform limit) is **INCONCLUSIVE**; Discovery's own code throws no message that matches the pattern, so the wording comes from the platform.
- The raw message was never logged, which is the gap. AIR-952 adds `tokens` to the line (fixed vocabulary per error and cause, see [deployment runbook](../../runbooks/deployment.md)); the next occurrence names the limit without logging text, SQL or identifiers.

## Not established

The production Worker version at the incident, the AIR-946 overlap, and the safe replay of a foreign unfinished status (recovery concept, owner decision pending). A fix of the resource mechanism follows its identification.
