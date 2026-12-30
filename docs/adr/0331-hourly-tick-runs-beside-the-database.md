# ADR 0331: The hourly tick runs beside the database

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** [PR 2606 comment](https://github.com/vladimino/iptv-watchlist/pull/2606#issuecomment-8230572537)  
**Related work:** [AIR-1305](https://trello.com/c/XniAXpTF)  
**Supersedes:** None  
**Superseded by:** None

## Context

Cloudflare starts a cron trigger in any data centre and does not apply Worker placement to a `scheduled` handler ([documentation](https://developers.cloudflare.com/workers/configuration/placement/#scheduled-handlers-cron-triggers)). The D1 primary is in Western Europe (a read-only query on 30 December 2026 was served by colo `MAD`). The hourly tick (`8 * * * *`) reads D1 in long serial sequences.

Measured on 30 December 2026 from the `footer_stages` lines of the hourly footer recount, the last heavy step of the tick (times UTC):

| Cron ran near | Whole recount | Personal-facts stage |
| --- | --- | --- |
| Madrid | 6-9 s | 0.3-0.4 s |
| Frankfurt | 12 s | 1.7 s |
| United States, Singapore, Korea | 29-45 s | 6-10 s |

The rows read do not depend on where the cron runs.

## Decision

1. The `8 * * * *` cron does no work itself. It calls this same Worker through a service binding to itself (`SELF`) with the cron expression and the scheduled time.
2. The Worker's placement is set to a region next to the D1 primary (`aws:eu-south-2`). The `fetch` handler that receives the call runs the tick there.
3. The call is recognised by a URL on a host the Worker is not routed on (`https://hourly-tick.internal/scheduled`), so only a service binding can carry it. It accepts only a `POST` naming the hourly cron.
4. The answer is sent only after all work of the tick has finished, because a `fetch` handler may run only 30 seconds past its answer.
5. A failed or refused handoff is logged (`hourly_tick_handoff`) and the tick is not repeated in the cron, because part of it may already have run. The next hourly firing and the existing recovery paths of the other crons take the work.
6. The other crons and the Workflows are unchanged.

Not decided: placement of the other crons; any change to what the tick reads.

## Alternatives considered

- **Fewer serial reads in the footer recount only:** no topology change, a smaller gain, and only for the footer.
- **Leave it:** hourly staleness is acceptable, but the recount keeps running for up to 45 s beside page requests.

## Consequences

- The hourly tick has the same duration wherever Cloudflare starts the cron.
- Placement applies to every `fetch` request of the Worker, so page and MCP requests also run next to the database. A request from far away gains one long round trip between the visitor and the Worker and saves it on every D1 call.
- One more request of the Worker per hour. The CPU limit of the Worker applies to the placed request as it did to the cron.
- Page requests, MCP requests and the tick now run in one location and may share an isolate and its 128 MB of memory. No memory failure of a request is expected from this; it is watched after the deploy.
- The region follows the D1 primary: if the database moves, the setting must move with it.
- A broken handoff stops the whole hourly tick. It shows as `hourly_tick_handoff` with outcome `failed` and as the Monitor's dead-man ping missing.

## Recovery and migration boundary

Reversible by reverting the code and configuration and deploying. No data, flag, schedule or authority changes. No separate production operation.

## Evidence

- **Original decision:** not documented
- **Implementation:** [AIR-1305](https://trello.com/c/XniAXpTF)
- **Dated verification:** not recorded
- **Uncertainty:** the gain is inferred from runs that happened to start near the database; the placed request has not been measured in production.

## Follow-ups

None.
