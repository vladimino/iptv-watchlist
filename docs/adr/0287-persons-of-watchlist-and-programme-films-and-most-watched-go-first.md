# ADR 0287: Persons of Watchlist and programme Films, then the most watched, are enriched first

**Status:** Accepted  
**Original decision date:** 2026-12-23  
**Recorded at:** 2026-12-23  
**Approval source:** PENDING  
**Related work:** [AIR-697](https://trello.com/c/hgcBWBXg)  
**Supersedes:** None. It amends section 5 (order of Person work) of [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md).  
**Superseded by:** None

## Context

About 194,000 historical Persons had due name and portrait work, and about 48,000 admission signals were pending (2026-12-23). A historical Person of a live Film was promoted only when it was among the first 25 due history rows, so the priority practically never applied. About 13,000 Persons are credited on Watchlist Films; about 3,600 Person units commit a day.

## Decision

1. Tier 1: Persons credited on Watchlist and current-programme Films. Tier 2: Persons with whom the owner watched the most Films. The rest of history stays background.
2. The priority selection starts from Film credits and watched facts, with bounded indexed reads, independent of backlog position. It is derived at pick time; only the walk position and the ranking (recomputed every 6 hours) are stored, in one existing `projection_run` row.
3. Within tier 1, the most watched Persons go first, then director and top-10 billing. TMDB portrait and name precede Wikidata. Tier 2 runs while tier 1 has nothing runnable.
4. Class shares, Watchlist first-core deferral, budgets and provider limits are unchanged. No migration.

## Alternatives considered

Storing a priority column or cohort on the state rows needs a migration and writers on every Watchlist and viewing change. Widening the 25-row window still depends on backlog position. Putting the 100 most watched ahead of tier 1 would cover them within hours; the recorded order keeps tier 1 first.

## Consequences

Most watched Persons who are also credited on Watchlist or programme Films are covered first. Most watched Persons outside them wait until tier 1 has nothing runnable, which at the current rate is about two weeks. The ranking costs about 230,000 rows read every 6 hours.

## Recovery and migration boundary

Code-only and reversible by revert; the stored cursor row is ignored by older code. This ADR authorizes no production operation.

## Evidence

- **Original decision:** PENDING
- **Implementation:** branch `wip/person-priority`
- **Dated verification:** not recorded
- **Uncertainty:** the production rate after deployment is not measured.

## Follow-ups

A separate Person executor is a design question for a later decision.
