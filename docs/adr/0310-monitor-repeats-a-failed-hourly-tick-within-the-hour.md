# ADR 0310: A Monitor tick that did not complete is repeated within the same hour

**Status:** Accepted  
**Original decision date:** 2026-12-26  
**Recorded at:** 2026-12-26  
**Approval source:** [Product Owner decision of 2026-12-26, recorded on the pull request](https://github.com/vladimino/iptv-watchlist/pull/2362#issuecomment-8098597288); [retry minutes moved with the hourly tick, 2026-12-26](https://github.com/vladimino/iptv-watchlist/pull/2362#issuecomment-8098892884)  
**Related work:** AIR-1193; [PR #2362](https://github.com/vladimino/iptv-watchlist/pull/2362)  
**Supersedes:** None (amends [ADR 0272](0272-monitor-control-state-in-d1-and-silence-when-d1-is-unavailable.md) decisions 3 and 4, and [ADR 0174](0174-discovery-only-fast-recovery-cron.md) decisions 1 and 2)  
**Superseded by:** None

## Context

On 26 December 2026 the hourly tick failed with `monitor_state_unavailable` while D1 was overloaded. Nothing retried until the next hour, so the dead-man check (period 1 hour, grace 30 minutes) reported DOWN although automation was running. The owner's rule is that the Monitor alerts only when an automatic process has actually stopped.

## Decision

The existing `1-59/2` cron repeats a tick that did not complete, at minutes 11, 23 and 35 of the same hour, more than the 10-minute lease apart. No schedule, flag, store or migration is added.

- The hourly tick runs at minute 8 (it ran at minute 0 when this was first accepted); the hour is counted from it.
- Completed means a commit of that hour is stored (`heartbeat_at`) and the lease is released. A tick that fails after attempting its commit keeps its lease until it expires.
- Without a commit in the hour the whole tick is repeated: nothing of that hour was sent.
- With a commit but no completion nothing is evaluated or sent: the repeat takes the lease, writes `heartbeat_at`, releases it and pings.
- The ping still requires every state read and write of the pinging invocation to succeed.
- Outside the three minutes nothing is read; at each of them one control row is read by primary key.

This amends ADR 0272 decision 3 (the ping may come from a repeat, including after a failed settlement whose messages go out on the next hourly tick) and decision 4 (one failed tick no longer raises DOWN; the tick and its repeats must all fail).

It also amends ADR 0174 decisions 1 and 2: the two-minute firing now runs Monitor code and may ping the dead-man URL at the three minutes above. The Discovery rules of that record are unchanged.

## Alternatives considered

- A longer dead-man grace (accepted as possible in ADR 0272 decision 4): no code, but a stopped Monitor is reported about an hour later.
- A retry marker outside D1: a second state store, excluded by ADR 0272.

## Consequences

- A D1 failure that ends before a later repeat no longer raises DOWN. A healthy hour costs three one-row reads.
- A repeat is lost while an earlier lease still runs: after an hourly tick that kept its lease, minute 11 answers `lease_held`, leaving minutes 23 and 35.
- Two cases look completed without a ping and are not repeated: the lease release is applied but its answer is lost, and the dead-man request itself fails. Either can still raise DOWN while the Monitor runs.
- A settlement that fails every hour shows as repeated messages, not as DOWN.
- If the hourly cron itself does not run, the repeat runs the Monitor from the 2-minute cron and the check stays up; stalled streams still raise their own alerts.

- If a run dies after its commit (time or CPU limit, a throw during delivery), the repeat confirms and pings without sending; if that happened every hour, messages would never go out and the check would stay up.

## Recovery and migration boundary

Code only; reverting it restores ADR 0272 behaviour. No production operation is authorized.

## Evidence

- **Original decision:** [Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2362#issuecomment-8098597288)
- **Implementation:** [PR #2362](https://github.com/vladimino/iptv-watchlist/pull/2362)
- **Dated verification:** offline tests only
- **Uncertainty:** how long a D1 overload lasts; the last repeat is 27 minutes after the hourly tick, 3 minutes before the grace ends.

## Follow-ups

None.
