# ADR 0323: TMDB credits of a Film follow a fresh, complete TMDB answer

**Status:** Proposed
**Original decision date:** 2026-12-30
**Recorded at:** 2026-12-30
**Approval source:** not documented (the owner chose option "A. Follow TMDB" on 2026-12-30 (Europe/Madrid) in a picker; acceptance of this record is not given)
**Related work:** [AIR-1287](https://trello.com/c/1o9XbMFN)
**Supersedes:** In part, the add-only credit rule of [ADR 0128](0128-epg-canonical-producer-durable-execution.md), [ADR 0211](0211-catalog-enrichment-producer.md), [ADR 0214](0214-film-metadata-per-field-provenance.md), [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) and [ADR 0269](0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md), for TMDB credits written by Catalog Enrichment only
**Superseded by:** None

## Context

Catalog Enrichment, the only automatic writer of `film_person_credit` (ADR 0269), only adds rows. A person TMDB stops listing for a Film (a corrected cast, a removed director, a replaced TMDB id) stays in that Film's cast for good.

## Decision

On a fresh, complete and readable TMDB credits answer of the current step, Catalog Enrichment removes from the Film's credits the TMDB people (`person:tmdb_actor/*`, `person:tmdb_director/*`) that the answer no longer lists.

- **Whole set.** A stored pair is stale only against the whole expected set, never against one chunk. Removal runs after every expected pair is stored.
- **Fresh only.** A step that completes a published plan from D1 removes nothing. A plan that may remove something is marked, so a step cut short asks TMDB again instead of resuming.
- **Silence removes nothing.** A failed or unreadable answer removes nothing. An empty answer removes nothing. A role the answer names nobody of (no cast, no recognised director) keeps its stored credits of that role.
- **Same human stays.** A stored pair is kept when its Person holder (membership, then redirect) is the holder of a listed record in the same role, or claims a listed TMDB key.
- **Letterboxd credits are never removed**, and a Film whose chosen credit source is Letterboxd loses nothing.
- **Writer.** The removal is one fenced `mutateFilm` batch under the Film revision, anchor set, plan and row epoch, lease and control guards. It deletes the legacy credit rows and their legacy-origin mirrored record credits. Person rows, their names and evidence stay. No table, queue, flag or migration.

The answer of the Film's current trusted TMDB movie id is the source, so credits written under a replaced id or adopted by a Film merge are removed when that id does not list them. TMDB credits still need no Letterboxd agreement (ADR 0269 amendment); a detected disagreement stops the step before any write.

Not decided: a cleanup of rows already accumulated in production. No bulk run, re-arm or backfill is part of this decision; it needs a separate owner permission.

## Alternatives considered

- Keep add-only (the status quo): stale people stay in the cast. Not chosen by the owner.
- Other picker options are not documented here.

## Consequences

- A Film loses accumulated stale TMDB rows the next time its TMDB credits are read for an ordinary reason; Films that are not read again keep them.
- A wrong TMDB edit or an incomplete upstream list that still parses as complete removes credits. A later correct answer adds them back, at the end of the display order.
- Ordinals may have gaps.
- A removal changes the Film's credits signature, so the prediction basis compares as changed and the existing refresh rules apply to that Film. Person filmography and cast pages stop listing the removed credit. A Person may be left without any credit.
- A record credit from a source other than `legacy` is not removed. No current runtime writer creates one.
- The differential exception `credits_not_pruned_by_the_planner` concerns the canonical producer planner, which is unchanged.

## Recovery and migration boundary

Reverting the code stops further removals; removed rows return only when a later TMDB answer lists the people again. No migration, flag or data operation. This record authorizes no production operation.

## Evidence

- **Original decision:** [AIR-1287](https://trello.com/c/1o9XbMFN)
- **Implementation:** `src/catalog-enrichment-credit-removal.js`, `tests/catalog-enrichment-credits-follow-source.mjs`
- **Dated verification:** not recorded
- **Uncertainty:** how many stored rows are stale in production was not measured

## Follow-ups

A cleanup of accumulated rows, if the owner asks for one.
