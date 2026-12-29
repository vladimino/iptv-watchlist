# ADR 0321: Collections are D1 provenance and exclusions; composition, progress and release state are derived

**Status:** Proposed  
**Original decision date:** 2026-12-29 (product contract); architecture disposition pending  
**Recorded at:** 2026-12-29  
**Approval source:** not documented  
**Related work:** [AIR-1257](https://trello.com/c/BxeNfmpc)  
**Supersedes:** None  
**Superseded by:** None

## Context

The owner approved a new domain: curated thematic film collections («Списки» in the interface) used to choose what to watch. A collection is not the Watchlist. Its composition unites recommendations of external sources with the owner's own additions, has no ranks, and is edited by the owner. Sources are collected by the owner's assistant and imported in bulk; films the catalogue does not hold are admitted. Progress, achievements and filters rely on facts other domains already own.

Baseline read on `origin/main` `8189b4a9` (code read, not run):

- Film identity is `film.id`; admission has one owner ([ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md), [ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md)). No store holds unresolved items of an arbitrary import.
- `mergeFilms` moves each domain's rows by explicit statements; there is no generic hook.
- Personal owns watched and rating facts and several writers change them, including removals by the archive import. No single point runs after a fact changes.
- Film metadata keeps a release year only. TMDB documents the catalogue already reads carry a release date and a status.
- A removed Film is hidden through `film_removed` ([ADR 0311](0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)).

## Decision

### 1. Ownership

Collections is its own D1 domain ([ADR 0237](0237-d1-native-target-architecture.md)). It owns the collections, the logical sources, the provenance of additions, the exclusions, the import results and a small milestone state per collection. It owns no Film, metadata, watched, availability, Watchlist or prediction data and copies none. There is no separate «List» entity. The `film_tmdb_collection` table (a TMDB franchise) is unrelated.

### 2. Composition is derived, not stored

- A **source** is one logical publication with a stable key, independent of its editions.
- A **recommendation** records that a source put a Film into a collection. It is unique per collection, source and `film.id`, append-only for imports, and carries no rank. A later edition adds recommendations and retracts none.
- A **manual addition** records that the owner added a Film. It is not a source and does not count towards the number of independent sources.
- A **local exclusion** hides a Film in one collection. A **global exclusion** hides it in every collection, present and future. It affects Collections only.

The active members of a collection are the Films with a recommendation or manual addition there, minus local exclusions, minus global exclusions, minus removed Films (owner, 2026-12-29: removing a Film from the catalogue stays allowed, the Film is hidden in collections and returns on restore). Removal by the owner is an exclusion; provenance is kept. Lifting a global exclusion therefore restores every earlier membership except where a local exclusion exists. Only an explicit owner action lifts an exclusion; an import never does, but it still records the recommendation.

Deleting a collection deletes its provenance, local exclusions, import results and milestone state. It touches no Film, Personal fact, Watchlist, source, global exclusion or other collection.

### 3. Film merges

`mergeFilms` moves recommendations, manual additions, exclusions and import references to the survivor in its batch. Duplicates unite; an exclusion on either side applies to the survivor. Collections rows reference `film` without cascade, so a merge path that forgets them fails instead of losing them.

### 4. Progress and filters are read-time computations

- Progress is watched active members over all active members, unreleased ones included. An empty collection is 0% and not complete.
- «Watched» is the existing consumed rule: a watched fact or a rating. If the Personal facts cannot be read, progress is unavailable, not zero.
- Availability, Watchlist, ratings, predictions and release state are read from their owners by `film.id` with bounded set reads. A condition such as «in the archive» or «upcoming release» is about one unwatched Film, so combined conditions must hold for the same Film. Filters and sorting apply before paging. Filters never change progress.
- No counter or flag copy of these facts is persisted. A projection may be added later only with measured evidence that indexed computation is insufficient.

### 5. Release facts belong to Film metadata

Film metadata additionally holds the TMDB release date and release status with provenance, written only by Catalog Enrichment ([ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), [ADR 0214](0214-film-metadata-per-field-provenance.md)). A TV-backed Film uses its first air date and series status. Missing values stay missing; no date is built from the year, and the year stays independent. The state is computed at read time:

- a date decides when present: today or earlier (Europe/Madrid) is released, later is unreleased;
- without a date, a released status is released, a pre-release status is unreleased, anything else is unknown.

Unknown is neither released nor unreleased. Existing Films are filled by the existing enrichment lifecycle; no queue, schedule or separate authority is added. The physical form is chosen at schema delivery.

### 6. Import and admission

- An import is owner-authorized, idempotent by its key and tied to one collection and one source. The server parses no web page.
- An item resolves by `film.id` or a trusted external identity the catalogue already holds. Otherwise a TMDB movie id supplied by the client may admit a new Film: the server verifies the movie document and the existing eligibility refusals, and the single admission coordinator commits, with Collections as a new source reference. A title and year are never identity. A supplied year that differs from the resolved Film's year by more than one leaves the item unresolved.
- Each item ends in exactly one outcome: added, already a member (saying whether the source is new), excluded locally, excluded globally, unresolved or refused with a reason, or not yet processed. Unresolved and unprocessed items are durable. A large import runs in bounded steps of repeated owner calls; there is no queue or scheduler. Retrying never admits a second Film or repeats a recommendation.
- Admitted Films follow the ordinary enrichment and prediction lifecycles.

### 7. Access and writes

The browser API and MCP share one domain writer. Reads are read tools on `/mcp/site`; writes are `admin_preview` and `admin_execute` actions there ([ADR 0293](0293-three-mcp-publications-and-target-tool-contract.md)). GET, HEAD and read tools write nothing ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).

### 8. Events and milestones

Events owns the history. Collections stores per collection only what a once-only or every-time rule needs: whether 50% and 75% were ever reached, whether the collection is complete, and a digest of the composition last evaluated. The completion date is read from Events and shown only while complete.

One idempotent evaluator compares the computed state with the stored state and commits the state change together with its Event, or neither.

- It runs after each Collections write, before and after a composition change, and best-effort after writes of Personal facts and Film removal or restore. The existing hourly Worker tick runs it for all collections, so a missed call is repaired. No new cron or queue, and never from a read.
- The cause is composition when the digest changed, otherwise viewing.
- 50% and 75% produce an Event once per collection and only for viewing; reaching them by a composition change marks them silently.
- Completion and reopening produce an Event on every transition, naming the cause.
- The initial fill of an empty collection is silent and only sets the state. A collection with an unfinished import is not evaluated until the import is closed by completion, by the owner or by age.
- A change that reverts before it is evaluated produces no Event.

Owner actions on a collection produce their own Events through their writer: creation, change and deletion, manual addition, exclusion and restore, and one Event per import.

### Phases

1. **Schema:** Collections objects and release fields, inert. Exit: each production apply separately approved and accepted.
2. **Facts and domain:** release facts written by enrichment; domain writer, reads, merge handling, API and MCP. Exit: identity, exclusion, merge, retry and unknown-value cases proven on the real schema; release coverage measured.
3. **Consumers and Events:** interface and milestone evaluation. Exit: owner acceptance.
4. **Real content:** the first bulk import, after Events are in place and with separate owner approval. Exit: import report and the owner's scenario verified.

Not decided here: presentation, automatic collection or refresh of sources, ranks, and any production operation.

## Alternatives considered

- **A stored membership row with exclusion flags.** It duplicates what provenance and exclusions already state and makes global restore a rewrite of earlier memberships.
- **Stored progress counters.** Every writer of watched facts, availability and release data would have to maintain them.
- **Milestone detection inside every writer's batch.** Several large fenced batches would gain Collections logic and each new writer could forget it. The evaluator gives the same result with a delay of at most one hourly tick.
- **Admission by title and year.** Rejected: not identity.
- **Blocking Film removal while a Film is in a collection.** Rejected by the owner.

## Consequences

- Reading a collection costs set reads over its members across several domains; production D1 cost is not measured.
- An Event for viewing can appear up to an hour after the fact if the best-effort call does not run.
- A wrong TMDB id with a matching year can admit and add the wrong Film. The owner removes it by exclusion, and Film removal stays available.
- Hiding or restoring a removed Film changes percentages and can complete or reopen a collection, with the composition cause.
- `mergeFilms` and every new reader of collection members must cover removed and excluded Films, proven by tests.

## Recovery and migration boundary

This record applies and implements nothing. Migration numbers are owner-assigned and each production apply, bulk import or forced enrichment run needs its own owner approval. A code revert leaves schema, admitted Films, stored facts and Events in place; removing objects is a forward migration.

## Evidence

- **Original decision:** owner-approved product contract of 2026-12-29, recorded on [AIR-1257](https://trello.com/c/BxeNfmpc); removed-Film behaviour answered by the owner in the coordinating session the same day.
- **Implementation:** not in the pull request that adds this record.
- **Dated verification:** not recorded.
- **Uncertainty:** production cost of the reads and of the hourly evaluation; TMDB coverage of release dates and status.

## Follow-ups

Schema, domain, consumer and Events deliveries; reference and architecture documentation with each.
