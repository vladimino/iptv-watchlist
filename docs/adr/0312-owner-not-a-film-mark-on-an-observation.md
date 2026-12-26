# ADR 0312: The owner can mark an unresolved observation «Не фильм», and take it back

**Status:** Accepted  
**Original decision date:** 2026-12-26  
**Recorded at:** 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2383#issuecomment-8101586577  
**Related work:** https://trello.com/c/Joe4q8Ty  
**Supersedes:** None  
**Superseded by:** None

## Context

The Limb «Застряло» list (ADR 0306) holds observations that are not films and that no title rule screens. [ADR 0301](0301-series-and-show-titles-are-not-films.md) lets the owner say «Это фильм» against a rule; there is no opposite statement, so such a row can only be postponed.

## Decision

1. The owner can mark one unresolved observation «Не фильм». The stored decision becomes `excluded_nonfilm` with reason `owner_not_film` and the mark `ownerNotFilm`.
2. The mark outranks a programme's confirmed TMDB identity and survives later decision transitions. A verified decision is never marked.
3. The mark keeps the decision it replaced. Taking it back restores that decision, keeping owner marks made since; if the programme's evidence has moved on, without its evidence key and retry holds.
4. The marked observations are listed, each with a way back. «Это фильм» and an owner assign of a film lift the mark.
5. One owner-only write under the Discovery lease with compare-and-swap and a history row. No TMDB request, no migration.

## Alternatives considered

A list of non-film titles in code: every mark would need a release. A new table: the decision already carries owner marks. Restoring to a fresh decision instead of the replaced one: the undo would silently start a new search.

## Consequences

The mark covers every showing under the observation key (title and year, or the title alone without a year) until it is taken back. Where different programmes share a key without a year, all of them are marked. The observation stays in the ledger; the mark stops search and readers treat it as having no Film.

## Recovery and migration boundary

No migration. Reverting the code leaves stored `excluded_nonfilm` decisions, which the previous code treats as a re-checkable exclusion. The ADR authorizes no production operation.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2383#issuecomment-8101586577
- **Implementation:** the related pull request
- **Dated verification:** local tests only
- **Uncertainty:** not measured in production how often a marked key later carries a real film

## Follow-ups

A hint on cards that look like shows.
