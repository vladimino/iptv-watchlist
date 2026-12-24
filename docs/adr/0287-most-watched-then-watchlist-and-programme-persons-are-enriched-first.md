# ADR 0287: The most watched Persons, then Persons of Watchlist and programme Films, are enriched first

**Status:** Accepted  
**Original decision date:** 2026-12-23  
**Recorded at:** 2026-12-23  
**Approval source:** [PR 2064 decision comment](https://github.com/vladimino/iptv-watchlist/pull/2064#issuecomment-8008261537)  
**Amendment:** 2026-12-24, the first set is the 500 most watched Persons, not 100 (decision 1; see "Amendment 2026-12-24"). Status remains **Accepted**; the original approval above is unchanged.  
**Amendment approval source:** [PR 2107 decision comment](https://github.com/vladimino/iptv-watchlist/pull/2107#issuecomment-8028096601)  
**Related work:** [AIR-697](https://trello.com/c/hgcBWBXg)  
**Supersedes:** None. It amends section 5 (order of Person work) of [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md).  
**Superseded by:** None

## Context

About 194,000 historical Persons had due name and portrait work, and about 48,000 admission signals were pending (2026-12-23). A historical Person of a live Film was promoted only when it was among the first 25 due history rows, so the priority practically never applied. About 13,000 Persons are credited on Watchlist Films; about 3,600 Person units commit a day.

## Decision

1. First the 100 Persons with whom the owner watched the most Films (ties with the 100th included). Then the Persons credited on Watchlist and current-programme Films. Then the other most watched Persons (to rank 500). The rest of history stays background.
2. The priority selection starts from Film credits and watched facts, with bounded indexed reads, independent of backlog position. It is derived at pick time; only the walk position and the ranking (recomputed every 6 hours) are stored, in one existing `projection_run` row.
3. Inside the Watchlist and programme set: Films added in the last 72 hours, then the Persons among the 500 most watched, then director and top-10 billing. TMDB portrait and name precede Wikidata. The other most watched Persons run while that set has nothing runnable.
4. Class shares, Watchlist first-core deferral, budgets and provider limits are unchanged. No migration.

## Amendment 2026-12-24

The Product Owner decided on 2026-12-24 that the first set is the 500 most watched Persons (ties with the 500th included). Persons with 14 watched Films had no photo because the first 100 ended at 15 and they waited behind about 13,000 Watchlist and programme Persons.

It replaces decisions 1 and 3 where they differ:

- Order: the 500 most watched; then the Persons of Watchlist and current-programme Films (Films added in the last 72 hours first, then director and top-10 billing). The rest of history stays background.
- The separate sets "Watchlist/programme Persons among the 500 most watched" and "other most watched Persons to rank 500" are removed: every such Person is in the first set.
- The ranking is one read bounded to 1,000 rows, so a larger tie group than that would be cut.
- The stored ranking records its set size. A ranking stored for another size is recomputed on the next load, not after 6 hours.
- A cached ranking follows `person_redirect` on every load, so a merged ranked Person keeps its place.

Consequences: the 500 most watched are estimated to be covered within a few hours (not measured); the Watchlist and programme set starts later by the same amount. A load reads up to about 1,000 ranked ids by primary key instead of about 100. No migration; reverting the code restores the previous order.

## Alternatives considered

Storing a priority column or cohort on the state rows needs a migration and writers on every Watchlist and viewing change. Widening the 25-row window still depends on backlog position. Watchlist and programme first, then the most watched, was rejected by the owner: about 20 of the top 100 would have waited about two weeks.

## Consequences

The 100 most watched Persons are covered within hours of deployment (estimate, not measured). The Watchlist and programme set starts a few hours later than it otherwise would. The ranking costs about 230,000 rows read every 6 hours.

## Recovery and migration boundary

Code-only and reversible by revert; the stored cursor row is ignored by older code. This ADR authorizes no production operation.

## Evidence

- **Original decision:** [PR 2064 decision comment](https://github.com/vladimino/iptv-watchlist/pull/2064#issuecomment-8008261537)
- **Implementation:** branch `wip/person-priority`
- **Dated verification:** not recorded
- **Uncertainty:** the production rate after deployment is not measured.

## Follow-ups

A separate Person executor is a design question for a later decision.
