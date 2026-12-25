# ADR 0301: Series and show titles are not films at the film-search stage, and the owner can restore one

**Status:** Accepted  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2267#issuecomment-8064411810  
**Related work:** https://github.com/vladimino/iptv-watchlist/pull/2267  
**Supersedes:** None (narrows, for the film-search stage only, the "not screened" list of [the screening contract](../reference/domain/nonfilm-screening.md))  
**Superseded by:** None

## Context

Many EPG observations without a Film are series episodes and TV shows. They spend TMDB lookups and fill the unresolved list. The scan and discovery title rules are deliberately narrow ([ADR 0150](0150-documentary-and-concert-film-exclusion.md) and the screening contract), so `N-я серия`, `N сезон`, `N с.` and `#N` titles stay candidates. Discovery slot ownership ([ADR 0142](0142-epg-owned-generation-addressed-discovery-slots.md)) is unchanged: an excluded observation gets no Film and so no slot.

## Decision

1. At the film-search stage (never in `scanEPG`) a title with a part number (`N-я серия`, `N-я - M-я серии`, `N с.`, `#N`) or a season (`N сезон`), or a show on a short maintained list, is stored as `excluded_nonfilm` with its own reason. The observation is kept.
2. Exception: a part number of at most 2 together with a year is a film aired in parts.
3. The owner's «Это фильм» (`ownerIsFilm` on the decision) beats every discovery-stage non-film rule and survives later transitions.
4. The rule applies to already stuck observations through a bounded keyset page in the paged chunk.
5. Rules for sport, «выпуск» and trailing numbers were rejected as harmful.

## Alternatives considered

Dropping at scan time: rejected, the observation could not be restored. Sport, «выпуск» and trailing-number rules: rejected by the owner.

## Consequences

Some multi-part television films (more than two parts, or without a year) are excluded; the owner restores the ones wanted. The show list is edited in code. The paged chunk reads one more bounded page. The write UI arrives with the Limb redesign.

## Recovery and migration boundary

No migration. Removing the rule does not rewrite stored decisions; restore them with «Это фильм». The ADR authorizes no production operation.

## Evidence

- **Original decision:** the approval source above
- **Implementation:** the related PR
- **Dated verification:** read-only D1 count of 2026-12-25 in the PR; no post-deploy verification yet
- **Uncertainty:** the scan's ordinal screen (7 and above, unknown stem) still drops such observations at scan; «Это фильм» cannot keep those in the ledger past the next scan

## Follow-ups

The «Это фильм» button in the Limb redesign.
