# ADR 0283: A Film admitted as TMDB TV links its Letterboxd and TMDB Persons by the same rule

**Status:** Accepted  
**Original decision date:** 2026-12-23 (Europe/Madrid). Selected option: **link only, with the season-0 limit** as recorded below  
**Recorded at:** 2026-12-23  
**Approval source:** [Product Owner decision recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2009#issuecomment-7995740758)  
**Related work:** [AIR-1013](https://trello.com/c/v0KwICCg)  
**Supersedes:** None. Amends [ADR 0276](0276-same-film-original-name-links-letterboxd-and-tmdb-person.md) (which Films the link covers)  
**Superseded by:** None  
**Amended by ADR 0327:** [ADR 0327](0327-catalog-enrichment-enriches-an-admitted-tmdb-tv-film.md) (Accepted 2026-12-30): a TMDB TV id of this anchor rule is an enrichment anchor, so "TMDB TV is not an enrichment source" no longer holds; the link rule and the Letterboxd credit source are unchanged.

## Context

A Film admitted from a Letterboxd page that points to a TMDB TV entry ([ADR 0262](0262-letterboxd-first-admission-from-one-tmdb-tv-proof.md)) holds a trusted `tmdb_tv` id and no trusted movie id. ADR 0276 requires a movie id, so such a Film (a miniseries, for example) keeps its duplicate Persons.

## Decision

**Rule.** The one of ADR 0276, unchanged: same role, Letterboxd name equals TMDB `original_name`, one candidate on each side, one slug to one id, and the same refusals.

**Anchor.** The Film's only trusted TMDB row, of either kind, is one `tmdb_tv` id that is not conflicting and not held by another Film. An untrusted movie id does not count. Every writing batch asserts this again, so a changed id writes nothing and the next run reads the anchor anew.

**Evidence.** `tv/<id>?append_to_response=aggregate_credits`: the whole cast, and as directors everyone with the job `Director` in **any** episode. Both are counted for the one-candidate rule, so a namesake who appears in a single episode keeps the pair unlinked. The claim's provenance records `tmdbTv`.

**Link only.** TMDB TV is not an enrichment source. It gives no field, title, credit or state row. A TMDB TV answer that cannot be read, a 404 or a challenge backs the link off as in ADR 0276; the Letterboxd credits are written in every case.

## Alternatives considered

- **The movie-shaped `tv/<id>/credits`.** Rejected: it lists only the series' main cast (8 of 34 people for tv 8042), so a namesake among the others would be missed.
- **Make TMDB TV an enrichment source.** Out of scope: a much larger change of authority and of stored data.

## Consequences

- **Limit: specials.** `aggregate_credits` holds every guest of the regular seasons in the series checked, but not all people of season 0 (specials). A namesake who appears only in a special is not counted.
- **Limit: granularity.** The Letterboxd page of a series and the TMDB series answer may cover different episodes. A name absent from one side is simply not linked.
- A wrong join is corrected as in ADR 0276.
- The external backfill operator of ADR 0276 stays movie-only. Already enriched TV Films are reached by the re-arm operator, which needs its own owner GO.

## Recovery and migration boundary

No migration, flag, queue or Task. Reverting the code stops new links; existing links stay and are corrected by the owner's Person commands. This record authorizes no production run.

## Evidence

- **Recorded public responses (2026-12-23):** tv 8042 and 64099, trimmed, in [`tests/fixtures/tmdb-recorded/`](../../tests/fixtures/tmdb-recorded/). All cast entries carry `original_name`.
- **Completeness check (2026-12-23):** every episode guest of season 1 of tv 64099, 8042, 456 and 1399 (and season 20 of 456) is in `aggregate_credits`; of season 0, 8 of 20 guests of tv 456 and 47 of 131 of tv 1399 are not.
- **Implementation:** [`src/canonical-person-name-link.js`](../../src/canonical-person-name-link.js), [`src/catalog-enrichment-sources.js`](../../src/catalog-enrichment-sources.js), [`src/catalog-enrichment-producer.js`](../../src/catalog-enrichment-producer.js), [`tests/canonical-person-name-link-tv.mjs`](../../tests/canonical-person-name-link-tv.mjs).
- **Uncertainty:** how many duplicates this covers is not measured.

## Follow-ups

AIR-1013: the owner-approved re-arm of already enriched TV Films.
