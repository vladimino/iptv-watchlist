# ADR 0304: Search TMDB when no same-title catalogue Film has a compatible year

**Status:** Proposed  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** none yet; review of the related PR  
**Related work:** https://trello.com/b/HODRHtcO/iptv-watchlist-roadmap  
**Supersedes:** None  
**Superseded by:** None

## Context

The scored resolver searched TMDB only when the catalogue held no Film with the exact title. A same-title Film of another year therefore blocked the search: the score ended as `contradicted_year` without TMDB ever being asked, for example an EPG record of 1933 against a catalogue Film of 2010.

## Decision

The resolver searches TMDB unless a catalogue candidate with the exact title has a compatible year: the years differ by at most one, or either is unknown. Both chunk paths use the same rule. Scoring, the detail gate (title, year, runtime, competing version, admission policy) and the upstream request bounds are unchanged.

## Alternatives considered

Retrying the search without the `year` parameter, and searching on a runtime contradiction: not done here; each widens upstream traffic and needs its own measurement.

## Consequences

An affected observation costs up to two search requests and, on an accepted hit, one detail read, within the existing per-chunk limits. It can add a Film to the catalogue that was not there.

Stored decisions are not rewritten. A decision still in backoff is scored with the new rule at its next retry. A terminal decision (`terminalReason`) is scored again only when the observation's evidence key (title, year, durations, airings) changes. No mass reconsider is part of this change.

## Recovery and migration boundary

No migration. Reverting the code restores the old search condition; Films and verified decisions already written stay and are corrected by the owner identity actions ([ADR 0080](0080-discovery-identity-correction.md)). The ADR authorizes no production operation.

## Evidence

- **Implementation:** the related PR and its tests
- **Uncertainty:** how many stored observations this resolves is not measured
