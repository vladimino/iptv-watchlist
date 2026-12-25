# ADR 0304: Search TMDB past an incompatible catalogue year, and create a new Film only on a full match

**Status:** Accepted  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2309#issuecomment-8076051438  
**Related work:** https://github.com/vladimino/iptv-watchlist/pull/2309  
**Supersedes:** None  
**Superseded by:** None

## Context

The scored resolver searched TMDB only when the catalogue held no Film with the exact title. A same-title Film of another year therefore blocked the search: the score ended as `contradicted_year` without TMDB ever being asked, for example an EPG record of 1933 against a catalogue Film of 2010.

## Decision

The resolver searches TMDB unless a catalogue candidate with the exact title has a compatible year: the years differ by at most one, or either is unknown. Both chunk paths use the same rule. Scoring and the upstream request bounds are unchanged.

A machine creates a Film the catalogue does not hold only when the title is exact (no structural form), the EPG year is known and within one of the release year, and a broadcast duration is within `max(10 minutes, 12%)` of the TMDB runtime. No year means not eligible. Anything less is stored as `needs_verification` (`new_film_title_not_exact`, `new_film_year_unknown`, `new_film_runtime_mismatch`). Matching to a Film already in the catalogue keeps the previous detail gate. The only machine path that creates a Film from EPG matching is the resolver's `detail_verified` outcome; no AI matching path exists. Letterboxd imports match the owner's own list, have no broadcast runtime and are not covered.

## Alternatives considered

Retrying the search without the `year` parameter, and searching on a runtime contradiction: not done here; each widens upstream traffic and needs its own measurement.

## Consequences

An affected observation costs up to two search requests and, on an accepted hit, one detail read, within the existing per-chunk limits. It can add a Film to the catalogue that was not there.

Films that were admitted before on a wider match stay. Held observations wait for the owner, but the owner identity actions assign only Films the catalogue already knows, so a held new Film has no confirmation action yet. Undo of an automatic addition is not built.

Stored decisions are not rewritten. A decision still in backoff is scored with the new rule at its next retry. A terminal decision (`terminalReason`) is scored again only when the observation's evidence key (title, year, durations, airings) changes. No mass reconsider is part of this change.

## Recovery and migration boundary

No migration. Reverting the code restores the old search condition; Films and verified decisions already written stay and are corrected by the owner identity actions ([ADR 0080](0080-discovery-identity-correction.md)). The ADR authorizes no production operation.

## Evidence

- **Implementation:** the related PR and its tests
- **Uncertainty:** how many stored observations this resolves is not measured
