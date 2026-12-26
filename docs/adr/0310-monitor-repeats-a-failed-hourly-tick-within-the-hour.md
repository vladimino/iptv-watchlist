# ADR 0310: A Monitor tick that did not complete is repeated within the same hour

**Status:** Proposed  
**Original decision date:** `unknown (not decided)`  
**Recorded at:** 2026-12-26  
**Approval source:** `not documented`  
**Related work:** AIR-1193; [PR #2362](https://github.com/vladimino/iptv-watchlist/pull/2362)  
**Supersedes:** None (amends [ADR 0272](0272-monitor-control-state-in-d1-and-silence-when-d1-is-unavailable.md) decisions 3 and 4)  
**Superseded by:** None

## Context

On 26 December 2026 the hourly tick failed with `monitor_state_unavailable` while D1 was overloaded. Nothing retried until the next hour, so the dead-man check (period 1 hour, grace 30 minutes) reported DOWN although automation was running. The owner's rule is that the Monitor alerts only when an automatic process has actually stopped.

## Decision

The existing `1-59/2` cron repeats a tick that did not complete, at minutes 5, 13 and 21 of the same hour. No schedule, flag, store or migration is added.

- Completed means a commit of that hour is stored (`heartbeat_at`) and the lease is released. A tick that fails after attempting its commit keeps its lease until it expires.
- Without a commit in the hour the whole tick is repeated: nothing of that hour was sent.
- With a commit but no completion nothing is evaluated or sent: the repeat takes the lease, writes `heartbeat_at`, releases it and pings.
- The ping still requires every state read and write of the pinging invocation to succeed.
- Outside the three minutes nothing is read; at each of them one control row is read by primary key.

This amends ADR 0272 decision 3 (the ping may come from a repeat, including after a failed settlement whose messages go out on the next hourly tick) and decision 4 (one failed tick no longer raises DOWN; the tick and its repeats must all fail).

## Alternatives considered

- A longer dead-man grace (accepted as possible in ADR 0272 decision 4): no code, but a stopped Monitor is reported about an hour later.
- A retry marker outside D1: a second state store, excluded by ADR 0272.

## Consequences

- A transient D1 failure no longer raises DOWN. A healthy hour costs three one-row reads.
- A settlement that fails every hour shows as repeated messages, not as DOWN.
- If the hourly cron itself does not run, the repeat runs the Monitor from the 2-minute cron and the check stays up; stalled streams still raise their own alerts.

## Recovery and migration boundary

Code only; reverting it restores ADR 0272 behaviour. No production operation is authorized.

## Evidence

- **Original decision:** none yet
- **Implementation:** [PR #2362](https://github.com/vladimino/iptv-watchlist/pull/2362)
- **Dated verification:** offline tests only
- **Uncertainty:** how long a D1 overload lasts; three repeats cover about 20 minutes.

## Follow-ups

None.
