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
   - the EPG description and the TMDB overview each have at least 150 normalized characters and 25 words, and their word-bigram Dice similarity is at least 0.9. The EPG ingest keeps 700 characters of a description, so when a description reaches that cut, both sides (description and overview) are compared at the ingest cut;
   - no other film of the same title is known, whatever its year: in the catalog, among the scored search hits, and in one TMDB title search without a year, run only when everything else passes. TMDB shows a namesake when its title or original title equals the observed title. A search answer of more than one page proves nothing and the hold stays.
2. Every other gate rule runs before or beside it unchanged: identity collision, competing version, policy exclusions, the genre and TV-show holds, and the new-Film hold. The description never overrides a contradiction and never raises a score.
3. A verified decision made this way records `provenance.descriptionMatch` (the similarity).
4. A terminal hold (attempt cap reached) stored before this rule, with no policy reason, an accepted score, unchanged evidence, a year and a description of at least 150 characters, is looked at once more. A future `retryAt` still holds it. That look can only verify it: any other answer, a refused identity, or a TMDB answer of 400, 404, 410 or 422 keeps the hold as it was (status, attempts, reason) and stamps `gateRevision: 2`. Timeouts, 401, 403, 429, 5xx and storage errors leave it to be looked at again after the usual backoff. A hold that is not terminal is not touched by this step: it is read with the new rule at its ordinary next attempt.

The thresholds and the namesake condition are the implementer's conservative choice. A description shortened by the provider before the ingest cut, or rewritten, stays held.

## Alternatives considered

- Keep the hold and confirm by hand: the situation before this decision.
- Not documented otherwise.

## Consequences

- Fewer owner confirmations for short titles with a one-year drift.
- A provider that copies the TMDB overview onto the wrong broadcast of the same length could be believed. The title, year, runtime and single-title conditions bound this.
- A namesake that TMDB lists under this title only as a translation or alternative title is not seen.
- Affected set of the one-time look: current-window observations with a terminal hold of the shape in decision 4. The shape does not keep the hold reason, so it also includes holds for an incomplete or mismatched detail answer. The number of such records in production is not measured.
- Cost per affected observation, once: a fence write and a decision write in D1; up to two TMDB title searches when the catalog does not answer the title; one movie-detail request; one more title search when the description matches. A verified one also writes the Film and its slots, as any verification does. Chunk limits on TMDB calls and time apply. The selection adds no rows read: its condition uses the rows it already joins.
- A non-terminal hold pays the extra title search at its ordinary next attempt when the description matches. Revalidating a drifted duration of a Film verified this way pays it again.
- A wrapped selection page no longer returns the same observation twice in one chunk.

## Recovery and migration boundary

No migration, flag or manual run. Reverting the code restores the hold for new observations; Films already admitted stay until the owner removes them. This ADR authorizes no production operation.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2400#issuecomment-8104443937
- **Implementation:** the pull request that adds this record
- **Dated verification:** not recorded
- **Uncertainty:** how many held production records match is not measured (no production read)

## Follow-ups

None.
