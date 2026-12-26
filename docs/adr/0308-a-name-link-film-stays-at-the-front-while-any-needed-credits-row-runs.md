# ADR 0308: A name-link Film stays at the front while any credits row the link needs is runnable

**Status:** Accepted
**Original decision date:** 2026-12-26 (Europe/Madrid). Selected option: **A, accept and merge** (a marked Film stays at the front while its `letterboxd` rows, or the `tmdb` rows needed for linking, are runnable)
**Recorded at:** 2026-12-26
**Approval source:** [Product Owner decision, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2337#issuecomment-8088680452)
**Related work:** [AIR-1013](https://trello.com/c/v0KwICCg)
**Supersedes:** None. It amends point 1 of [ADR 0291](0291-name-link-films-go-to-the-front-of-the-film-queue.md), which otherwise stands.
**Superseded by:** None

## Context

ADR 0291 defines a front Film by its `letterboxd` credits rows. Under TMDB credits ([ADR 0269](0269-finish-c1-universal-enrichment-and-converge-worker-fallback-writers.md)) those rows settle, for example as `not_applicable`/`other_credit_source`, while the link still waits on the `tmdb` rows: further slots of a long cast, `name_link_pending`, or slot 0 not yet fetched. A read-only production check, reported with this work, found 28 marked Films in that state that the ordinary queue was not reaching.

## Decision

Point 1 reads: a front Film is one whose `source_changed`/`letterboxd`/`credits` signal carries `cause_ref=air_1013_name_link` and that has **at least one runnable credits row the name link needs**. Runnable is unchanged (`due` or `deferred_repair`, not held, not backed off, not `owner_blocked`, no identity disagreement, not redirected). Needed rows are:

- every `letterboxd` credits row;
- a `tmdb` credits row, when the Film stores a Letterboxd credit or its link is pending (`nameLink` of the Film row). This is the producer's own condition for linking on a TMDB pass.

The list stays derived at run time: signal rows by key, state and credits by primary key, no migration or stored state. Points 2 to 5 are unchanged.

## Alternatives considered

- **Any `tmdb` credits row.** Rejected: a Film with no Letterboxd credit and no pending link has nothing to link, so it would take priority for no effect.
- **Mark or re-arm the Films again.** Rejected: the marker is already there; only the derivation ignored the rows.

## Consequences

The affected Films go ahead of other non-core work until their `tmdb` rows settle. A Film gets one step per run, and a Letterboxd transport outcome still ends the priority for the run. A row that the producer keeps `due` without a backoff (a Person or credit unit that is refused on every attempt) keeps its Film at the front, at one step per run, as a `letterboxd` row already does under ADR 0291; `--withdraw` lifts it. The operator's `outstandingBefore` now counts due credits rows of both sources.

## Recovery and migration boundary

Reverting the code restores the ADR 0291 list; no data is converted. This record authorizes no production operation.

## Evidence

- **Implementation:** [`src/catalog-enrichment-drain.js`](../../src/catalog-enrichment-drain.js) (`frontFilms`), [`tests/canonical-person-name-link-rearm.mjs`](../../tests/canonical-person-name-link-rearm.mjs).
- **Uncertainty:** how many of the 28 Films store a Letterboxd credit or have a pending link was not checked; the others have nothing to link and get no priority.
