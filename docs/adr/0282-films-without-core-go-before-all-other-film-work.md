# ADR 0282: Films without core go before all other Film work

**Status:** Accepted
**Original decision date:** 2026-12-23
**Recorded at:** 2026-12-23
**Approval source:** [Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/1996#issuecomment-7993070538): all Films without core data go first, background ones included.
**Related work:** [AIR-816](https://trello.com/c/xuJ72JqK)
**Supersedes:** None. It amends points 2 and 3 of [ADR 0280](0280-films-without-core-are-served-first.md); its other rules stand.
**Superseded by:** None

## Context

ADR 0280 put Films without core first only within a live or background class, and the background class gets about one committed unit in eight. On 2026-12-23, 527 of 563 Films without core data were background, so they needed about 29 hours while the live Films' credits and translations took the rest.

## Decision

1. A Film that lacks core (the ADR 0280 definition), live or background, goes before any other Film work, and is served `core` only.
2. Among the Films that lack core, the live/background share applies as before. A class with none does not take the turn from the other.
3. While other Film work waits, it keeps about one committed unit or attempt in eight (ADR 0280 point 3); the live/background share applies among it.
4. The addressed obligations (including the yield of a Diary one to the share, [ADR 0281](0281-diary-films-without-core-are-addressed-like-watchlist.md)), the Person lane bounds, retries and blockers are unchanged. The order applies in universal mode only.

## Alternatives considered

Keeping the class order (about 29 hours for the background Films). Raising the background share would also move background credits and translations ahead.

## Consequences

The owner accepts that the credits and translations of their own Films wait until the core backlog drains, apart from the one-in-eight share. No new read, state or migration. A core window filled by live Films can postpone background Films that lack core until the older ones are served.

## Recovery and migration boundary

Code rollback restores the ADR 0280 order; no data is converted. This record authorizes no manual write or run.
