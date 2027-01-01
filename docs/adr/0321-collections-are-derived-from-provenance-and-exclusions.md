# ADR 0321: Collections are D1 provenance and exclusions; composition, progress and release state are derived

**Status:** Accepted  
**Original decision date:** 2026-12-30 (Europe/Madrid; accepted as proposed)  
**Recorded at:** 2026-12-29  
**Approval source:** [owner decision recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2516#issuecomment-8203476980)  
**Related work:** [AIR-1257](https://trello.com/c/BxeNfmpc)  
**Supersedes:** None. Amends in part ADR 0214, 0219, 0241, 0244 and 0256, as listed in [Amendments](#amendments-to-earlier-records)  
**Superseded by:** None

## Context

The owner approved a new domain: curated thematic film collections used to choose what to watch. A collection is not the Watchlist. Its composition unites recommendations of external sources with the owner's own additions, has no ranks, and is edited by the owner. Sources are collected by the owner's assistant and imported in bulk; films the catalogue does not hold are admitted. Progress, achievements and filters rely on facts other domains already own.

Baseline read on `origin/main` `8189b4ac` (code read, not run):

- Film identity is `film.id`; admission has one owner ([ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md), [ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md)). No store holds unresolved items of an arbitrary import.
- `mergeFilms` moves each domain's rows by explicit statements; there is no generic hook.
- Personal owns watched and rating facts and several writers change them, including removals by the archive import. No single point runs after a fact changes.
- Film metadata keeps a release year only. TMDB documents the catalogue already reads carry a release date and a status.
- A removed Film is hidden through `film_removed` ([ADR 0311](0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)).

## Decision

### 1. Ownership

Collections is its own D1 domain ([ADR 0237](0237-d1-native-target-architecture.md)). It owns the collections, the logical sources, the provenance of additions, the exclusions, the import results and a milestone baseline per collection. It owns no Film, metadata, watched, availability, Watchlist or prediction data and copies none. There is no separate «List» entity. The `film_tmdb_collection` table (a TMDB franchise) is unrelated.

### 2. Composition is derived, not stored

- A **source** is one logical publication with a stable key, independent of its editions.
- A **recommendation** records that a source put a Film into a collection. It is unique per collection, source and `film.id`, append-only for imports, and carries no rank. A later edition adds recommendations and retracts none.
- A **manual addition** records that the owner added a Film. It is not a source and does not count towards the number of independent sources.
- A **local exclusion** hides a Film in one collection. A **global exclusion** hides it in every collection, present and future. It affects Collections only.

The active members of a collection are the Films with a recommendation or manual addition there, minus local exclusions, minus global exclusions, minus removed Films (owner, 2026-12-29: removing a Film from the catalogue stays allowed, the Film is hidden in collections and returns on restore). Removal by the owner is an exclusion; provenance is kept. Lifting a global exclusion therefore restores every earlier membership except where a local exclusion exists. Only an explicit owner action lifts an exclusion; an import never does, but it still records the recommendation.

Deleting a collection deletes its provenance, local exclusions, import results and milestone baseline. It touches no Film, Personal fact, Watchlist, source, global exclusion or other collection.

### 3. Film merges

`mergeFilms` moves recommendations, manual additions, exclusions, import and baseline references to the survivor in its batch. Duplicates unite; an exclusion on either side applies to the survivor. Collections rows reference `film` without cascade, so a merge path that forgets them fails instead of losing them.

### 4. Progress and filters are read-time computations

- Progress is watched active members over all active members, unreleased ones included. An empty collection is 0% and not complete.
- «Watched» is the existing consumed rule: a watched fact or a rating. If the Personal facts cannot be read, progress is unavailable, not zero.
- Availability, Watchlist, ratings, predictions and release state are read from their owners by `film.id` with bounded set reads. A condition such as «in the archive» or «upcoming release» is about one unwatched Film, so combined conditions must hold for the same Film. Filters and sorting apply before paging. Filters never change progress.
- No counter or flag copy of these facts is persisted. A projection may be added later only with measured evidence that indexed computation is insufficient.

### 5. Release facts belong to Film metadata

The Film metadata domain additionally holds the TMDB release date and release status with their source and observation time, written only by Catalog Enrichment ([ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md)). They live in their own table keyed by `film.id`; the closed per-field provenance list of [ADR 0214](0214-film-metadata-per-field-provenance.md) does not change. A TV-backed Film uses its first air date and series status. Missing values stay missing; no date is built from the year, and the year stays independent. The state is computed at read time:

- a date decides when present: today or earlier (Europe/Madrid) is released, later is unreleased;
- without a date, a released status is released, a pre-release status is unreleased, anything else is unknown.

Unknown is neither released nor unreleased.

These facts can change, so they are a Catalog Enrichment part with its own due time, not a value filled once:

- every existing and new Film with a TMDB identity gets the part, through the existing keyset catch-up and Film-insert signal;
- the part is due again until TMDB reports the work released with a date that has passed, so premieres and postponements are picked up; absence of a date is rechecked too;
- a work that stays unreleased or unknown long after its date or year is rechecked rarely, so stale provider records do not cost a call forever.

Intervals are engineering settings. This uses the existing enrichment state, run lease, pause and worker; it adds no queue, schedule or second authority. Between rechecks a stored date may be out of date.

### 6. Import and admission

- An import is owner-authorized, idempotent by its key and tied to one collection and one source. The server parses no web page.
- An item resolves by `film.id` or a trusted external identity the catalogue already holds. Otherwise a TMDB movie id supplied by the client may admit a new Film through the single admission coordinator, with a new proof kind for Collections imports. The import item (import key, item key, TMDB id) is committed first; the server then verifies the movie document and applies the refusals of [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (movie only, policy exclusion, retired id, identity collision). The proof digest binds the source, the TMDB id, the import and the item key. No Discovery admission row is created. A title and year are never identity. A supplied year that differs from the resolved Film's year by more than one leaves the item unresolved.
- Each item ends in exactly one outcome: added, already a member (saying whether the source is new), excluded locally, excluded globally, hidden because the Film is removed, unresolved or refused with a reason, or not yet processed. Excluded and removed Films still record the recommendation.
- Reusing an idempotency key with a different content is refused. An import closed before completion is not resumed; importing the same content again is safe. Unresolved and unprocessed items are durable. A large import runs in bounded steps of repeated owner calls; there is no queue or scheduler. Retrying never admits a second Film or repeats a recommendation.
- Admitted Films follow the ordinary enrichment and prediction lifecycles.

### 7. Access and writes

The browser API and MCP share one domain writer. Reads are read tools on `/mcp/site`; writes are `admin_preview` and `admin_execute` actions there ([ADR 0293](0293-three-mcp-publications-and-target-tool-contract.md)). GET, HEAD and read tools write nothing ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).

### 8. Events and milestones

Events owns the history. For once-only and every-transition rules Collections keeps a **baseline** per collection: the members of the last successful evaluation with their watched marks, a revision, whether the 50% and 75% Events were ever emitted, whether a completion Event is outstanding (emitted and not yet followed by a reopening), and whether any import was ever fully processed. It serves only transition detection; progress shown to anyone is always computed live. The completion date is read from Events and shown only while complete.

One idempotent evaluator splits the change since the baseline into two ordered steps, so the cause does not depend on when or by whom it was called:

1. **viewing:** the baseline members with the current watched marks;
2. **composition:** from there to the current members.

- 50% and 75% produce an Event when the viewing step takes progress from below the mark to it or above, once per collection ever. The composition step produces none and does not use up the one Event.
- Every transition into complete produces a completion Event naming the step as the cause, except a silent fill. A composition step is a **silent fill** when the baseline has no members, or when it contains imported additions and no import of the collection was ever fully processed before it. Viewing steps are never silent.
- Every transition out of complete produces a reopening Event when a completion Event is outstanding. A collection that became complete silently has no completion date and nothing to reopen.
- While an import of the collection is open, only the viewing step runs; the composition step follows when the import is processed or closed, so one import is one composition change. An import left unfinished is closed by the owner or by age.
- The evaluator commits the new baseline and its Events together by compare-and-swap on the revision; Event identity derives from the collection, revision and transition, so concurrent callers cannot emit twice.
- If the facts cannot be read, or a Letterboxd archive import job is `running` and not stale under its own staleness rule, it changes nothing; a paused, stale or finished job does not hold it. For baseline members the causes stay separable until the next evaluation.
- It is called best-effort after Collections writes, import steps, writes of Personal facts, Film removal or restore and Film merges. The existing hourly Worker tick runs it over all collections in bounded pages with a cursor, so a missed call is repaired; the owner's «stop all» of [ADR 0303](0303-owner-pause-of-background-work.md) holds it. No new cron or queue, and never from a read.
- Several changes between two evaluations are seen as their net result; one that reverts in between produces no Event.

Owner actions on a collection produce their own Events through their writer: creation, change and deletion, manual addition, exclusion and restore, and one Event per import that changed something ([ADR 0297](0297-an-event-is-news.md)).

### Amendments to earlier records

On acceptance, and in effect only with the delivery that implements each:

| Record | Amendment |
| --- | --- |
| [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) | A Collections import item with a verified, eligible TMDB movie is an admission source |
| [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) | A release-facts part that is rechecked until the work is confirmed released |
| [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) | Its rule of no time-based upstream refresh does not apply to release facts |
| [ADR 0214](0214-film-metadata-per-field-provenance.md) | Its no-refresh behaviour does not apply to release facts, which are stored outside its field list |

### Phases

1. **Schema:** Collections objects and release fields, inert. Exit: each production apply separately approved and accepted.
2. **Facts and domain:** release facts written by enrichment; domain writer, reads, merge handling, API and MCP. Exit: identity, exclusion, merge, retry and unknown-value cases proven on the real schema; release coverage measured.
3. **Consumers and Events:** interface and milestone evaluation. Exit: owner acceptance.
4. **Real content:** the first bulk import, after Events are in place and with separate owner approval. Exit: import report and the owner's scenario verified.

Not decided here: presentation, automatic collection or refresh of sources, ranks, and any production operation.

## Alternatives considered

- **A stored membership row with exclusion flags.** It duplicates what provenance and exclusions already state and makes global restore a rewrite of earlier memberships.
- **Stored progress counters.** Every writer of watched facts, availability and release data would have to maintain them.
- **Milestone detection inside every writer's batch.** Several large fenced batches would gain Collections logic and each new writer could forget it. One evaluator keeps the rules in one place; its Events can be delayed, normally by no more than one hourly tick.
- **Attributing the cause from a composition digest.** A skipped evaluation would merge a viewing and a composition change and lose the viewing milestone.
- **Admission by title and year.** Rejected: not identity.
- **Blocking Film removal while a Film is in a collection.** Rejected by the owner.

## Consequences

- Reading a collection costs set reads over its members across several domains; production D1 cost is not measured.
- A Film added and watched between two evaluations counts as composition, so a 50% or 75% mark crossed that way emits nothing.
- The baseline grows with membership and is rewritten when a collection changes.
- The release part widens the closed part list of the enrichment state, so schema delivery rebuilds that table.
- Unreleased and unknown Films cost recurring TMDB reads; the volume is not measured.
- An Event for viewing can appear about an hour or more after the fact if the best-effort call does not run.
- A wrong TMDB id with a matching or missing year can admit and add the wrong Film. The owner removes it by exclusion, and Film removal stays available.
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

## Amendment 1 (2027-01-01): the owner's exclusion applies to an import

**Status:** Accepted (owner), 2027-01-01. **Approval source:** [owner decision record](https://github.com/vladimino/iptv-watchlist/pull/2700#issuecomment-8290400560). Selected: «Отклонять» — the film is not created and not added to the list; it is visible as refused in the import event; the owner's exclusion applies everywhere.

Section 6 refuses a movie that the owner has excluded from the catalogue: its TMDB id is on the excluded list, or its movie Discovery admission row is not current. The refusal is `policy_excluded`, and it holds for an import step or run and for the owner's match of an unresolved item with a TMDB movie. The admission row predicate is the one of [ADR 0313](0313-owner-adds-a-missing-film-from-a-limb-card.md) decision 4.

It governs admission only. A Film that the catalogue already holds under that id is resolved and added as before; nothing existing is removed or hidden.

## Amendment of 2027-01-01: Films are refreshed from the TMDB changes feed (AIR-1322)

**Status:** Accepted, 2027-01-01, with [ADR 0338](0338-films-are-refreshed-from-the-tmdb-changes-feed.md) (option «Да, принять»). **Approval source:** [Controller record on PR 2706](https://github.com/vladimino/iptv-watchlist/pull/2706#issuecomment-8292790370).

Decision 5: with ADR 0338 on, the release recheck reads the full detail and also compares part versions; a confirmed release is asked again by the feed or the safety pass.
