# ADR 0280: Films without core are served before other Films' credits and translations

**Status:** Accepted
**Original decision date:** 2026-12-23
**Recorded at:** 2026-12-23
**Approval source:** [Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/1978#issuecomment-7988614012): core data and posters (about 620 Films) are filled first; actors and translations for the rest later.
**Related work:** [AIR-816](https://trello.com/c/xuJ72JqK)
**Supersedes:** None. It amends the service order of [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) decision 5; its other rules stand.
**Superseded by:** None

## Context

Films are picked oldest `due_since` first whatever part is due, so an old credits and localization backlog stands before Films that have no core data or poster at all.

## Decision

1. "Lacks core" is derived: a due core row or pending anchor check and no terminal core row of any source. No stored priority, no migration.
2. Within a live or background class such Films go first, oldest first, and are served `core` only.
3. While other Films wait in the same window, the other work keeps about one committed unit or attempt in eight, measured over the recent ticks.
4. The addressed obligation, the live/background share, the Person lane, retries and blockers are unchanged. The order applies in universal mode only.

## Alternatives considered

A new index or a stored priority column needs a migration and a second fact to maintain; rejected for a finite backlog. Strict core-first without a share would stop all other work while core work keeps arriving.

## Consequences

Four more page reads per pick (10 to 14). The core stream filters the runnable index, so its rows read can reach the whole due range of a cohort (a few thousand rows today). Credits and translations of most Films are delayed until the core backlog drains. A Film's other parts are picked in a later step.

## Recovery and migration boundary

Code rollback restores the single order; extra tick counters are ignored by older code. This record authorizes no manual write or run.
