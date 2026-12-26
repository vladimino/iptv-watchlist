# ADR 0316: A long EPG description that matches TMDB confirms a short-title, adjacent-year identity

**Status:** Accepted  
**Original decision date:** 2026-12-26  
**Recorded at:** 2026-12-26  
**Approval source:** [Controller record of the Product Owner decision of 2026-12-26](https://github.com/vladimino/iptv-watchlist/pull/2400#issuecomment-8104443937) (option «Да, добавить»; the numeric thresholds and the namesake condition are the implementer's conservative choice, not picked individually by the owner)  
**Related work:** [AIR-1206](https://trello.com/c/z5kuYQ1h)  
**Supersedes:** None. It qualifies the short-title hold of the movie-detail gate ([ADR 0010](0010-scored-detail-verification.md)).  
**Superseded by:** None

## Context

A title of one word, or of at most eight characters, whose TMDB release year is one away from the EPG year does not become `detail_verified` on title, year and runtime alone: the gate holds it as `short_title_adjacent_year` for the owner. The gate did not read the programme description. A film whose description in the programme is the TMDB overview word for word (example: «Zомбоящик», EPG 2017 / 59 min, TMDB 2018 / 62 min) waited for the owner although independent evidence was already stored.

## Decision

1. For this hold only, the machine may confirm the identity when all of the following are true:
   - the observed title equals a title of the TMDB card (no structural form), the EPG year is known and within one, and a broadcast duration is within max(10 minutes, 12%) of the TMDB runtime (the new-Film tolerance of [ADR 0304](0304-search-tmdb-when-no-catalogue-year-is-compatible.md));
   - the EPG description and the TMDB overview each have at least 150 normalized characters and 25 words, and their word-bigram Dice similarity is at least 0.9. When the stored overview reached its 2000-character cut, the description is cut to the same length;
   - no other film of the same title is known, in the catalog or among the scored search hits, whatever its year.
2. Every other gate rule runs before or beside it unchanged: identity collision, competing version, policy exclusions, the genre and TV-show holds, and the new-Film hold. The description never overrides a contradiction and never raises a score.
3. A verified decision made this way records `provenance.descriptionMatch` (the similarity).
4. A hold stored before this rule (no policy reason, accepted score) with a description of at least 150 characters and a year is selected once more despite its backoff or attempt cap. Held decisions carry `gateRevision: 2`, so this happens once.

The thresholds are conservative tuning values. A truncated or rewritten provider description stays held.

## Alternatives considered

- Keep the hold and confirm by hand: the situation before this decision.
- Not documented otherwise.

## Consequences

- Fewer owner confirmations for short titles with a one-year drift.
- A provider that copies the TMDB overview onto the wrong broadcast of the same length could be believed. The title, year, runtime and single-title conditions bound this.
- The rule compares only films known to the chunk. When the catalog already answers the title, TMDB is not searched for namesakes.
- The one-time re-check costs at most one movie-detail request per affected observation in the current window. The selection reads the rows it already joined.

## Recovery and migration boundary

No migration, flag or manual run. Reverting the code restores the hold for new observations; Films already admitted stay until the owner removes them. This ADR authorizes no production operation.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2400#issuecomment-8104443937
- **Implementation:** the pull request that adds this record
- **Dated verification:** not recorded
- **Uncertainty:** how many held production records match is not measured (no production read)

## Follow-ups

None.
