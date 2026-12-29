# ADR 0320: Discovery identity is decided by evidence, not by title shape (draft)

**Status:** Proposed  
**Original decision date:** unknown (not decided)  
**Recorded at:** 2026-12-30  
**Approval source:** not documented  
**Related work:** [AIR-1277](https://trello.com/c/hBqaQglu)  
**Supersedes:** None. If accepted it amends the short-title hold of [ADR 0010](0010-scored-detail-verification.md), extends [ADR 0316](0316-long-epg-description-confirms-a-short-title-adjacent-year-identity.md) and, for the fourth rule, the rival check of the same gate. [ADR 0036](0036-scored-resolution-only.md), [ADR 0142](0142-epg-owned-generation-addressed-discovery-slots.md), [ADR 0151](0151-epg-known-film-title-collision.md) and [ADR 0304](0304-search-tmdb-when-no-catalogue-year-is-compatible.md) stay.  
**Superseded by:** None

The number is provisional. This draft is not mergeable until the owner decides.

## Context

The scored gate holds observations by the shape of the evidence: a short title without a year is `ambiguous` before any detail read, and any other catalogue film of the same title is a competitor whatever its runtime. Short titles that name one film therefore wait for the owner. A local catalogue hit is not proof of uniqueness, one observation can mix broadcasts of different films (its key is title and year), and attaching a showing is a separate decision from identifying a film.

## Decision (proposed)

One resolver, one gate, no model, no new queue. Each rule only turns a hold into a verification of a Film the catalogue already holds, never creates a Film without a year, never overrides a contradiction, and attaches only broadcasts that pass the per-slot rule.

1. **Short title without a year.** Title length is not ambiguity. The identity is verified when the title is exact, a broadcast duration is within the yearless detail tolerance, and a complete namesake set proves no other film of that title can fit. An incomplete set (more than one search page, a failed search) is a hold.
2. **Description without a year.** The description proof of ADR 0316 also applies when the programme has no year, with the same exact title, runtime, text length, similarity and namesake conditions.
3. **Earlier confirmed observations.** A verified identity of another observation of the same Film may support this one only when its source is independent of this rule (owner, or a verification that had a year) and nothing rejected or revoked it. It never verifies by title or alias alone, and its own provenance is recorded so that it cannot support a third decision.
4. **Competing versions.** A rival is excluded only by a known runtime that no broadcast duration can fit. An unknown rival runtime excludes nothing. A duration that fits both a rival and the chosen Film anchors nothing.
5. **Held rows** are reached by the ordinary retry and give-up re-check. No reset, no mass reconsider.
6. **Activation.** Each rule is its own change, delivered only after its offline replay, independent review and the owner's consent for that rule. No permanent flags.

## Choices the owner must make

1. **Rule 1, uniqueness.** (a) Catalogue plus a TMDB namesake search without a year, any namesake holds (recommended: the ADR 0316 condition, one or two more TMDB requests per candidate). (b) The same, but a namesake is excluded by its runtime (one detail read per namesake; this is rule 4 applied early). (c) Catalogue only (no extra requests; a film the catalogue lacks is silently mistaken).
2. **Rule 2, what the description may replace.** (a) Only the missing year, the namesake condition stays (recommended). (b) Also choose between known namesakes by the best matching overview.
3. **Rule 3, source of prior confirmation.** (a) Owner decisions only. (b) Owner decisions and machine verifications that had a year (recommended after measurement). (c) Defer: it needs a new indexed read of decisions by TMDB id (an index, so a migration), while rules 1, 2 and 4 need none.
4. **Rule 4, mixed observations.** (a) Verify the Film, attach only broadcasts that fit it and no rival; the rest stay unassigned under the same decision (recommended: no contract change). (b) Split an observation by duration into separate identities, which changes the observation key contract of ADR 0007 and ADR 0142.
5. **Rows already given up.** (a) Let the 30-day re-check reach them (recommended). (b) One bounded immediate look, as ADR 0316 did.

## Alternatives considered

Lowering the thresholds or removing the year requirement: rejected, the score of a short title without a year and a near runtime is already above the acceptance threshold, so this accepts any local hit. A model or channel statistics: out of scope of AIR-1277.

## Consequences

Fewer owner confirmations; more TMDB requests per held observation; a wrong attachment is not undone by a code revert and is corrected with the existing owner identity actions.

## Recovery and migration boundary

No migration, except under choice 3(b) if an index is needed. This draft authorizes nothing.

## Evidence

- Offline replay contract: `docs/reference/domain/discovery-resolver-replay.md`
- Impact per rule: not measured

## Follow-ups

None.
