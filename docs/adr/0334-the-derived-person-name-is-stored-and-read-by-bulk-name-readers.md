# ADR 0334: The derived Person name is stored, maintained with its inputs, and read by every bulk name reader

**Status:** Accepted (2026-12-31; option: as written, Person search and catalog cards stay on live derivation)
**Original decision date:** not decided (on 2026-12-31 the Product Owner chose to store each name when it is written, to read it on every screen that builds many names, to derive missing or outdated names live, and to compare only after the backfill and after each rule change; this record is not yet accepted)
**Recorded at:** 2026-12-31
**Approval source:** [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2658#issuecomment-8255492402)
**Related work:** [AIR-1319](https://trello.com/c/iE7Tqyuk), [AIR-1294](https://trello.com/c/XmIlMkk3)
**Supersedes:** None. Extends [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) (display-name hierarchy unchanged) and reuses the maintenance seam of [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md) (Person search unchanged)
**Superseded by:** None

## Context

Bulk readers derive Person display and original names at read time from several rows per Person. The programme cast keeps the result only in one Worker isolate. The card records that a cold read derives about 17,000 names (about 320,000 rows, 1 to 4.6 s of SQL) and that D1 refused other requests with `window_limit` during such reads on 2026-12-31.

The name is a pure function, judged by the shared name policy (`canonicalCreditName`), of the Person's membership (`person_record.person_id`) and its members' localization rows (`person_dimension`), localization sources (`person_localization_source`) and `name` aliases (`person_record_alias`). Runtime writers of these inputs already call one seam (`src/person-search-index-writer.js`, ADR 0270) that derives the same result from the post-write state inside the writer's fenced batch; `tests/person-search-writer-inventory.mjs` fails CI on an unlisted writer. The search index stores only folded search text, so it cannot serve a display name.

The stored value is a materialization of derivable facts. It is justified because the derivation is JavaScript over several rows per Person, cannot be replaced by an index, and is needed for many Persons in one request.

## Decision

1. **One row per Person in a new table `person_display_name`:** `person_id` (primary key), `preferred_name`, `original_name`, `name_status`, `conflicts_json`, `rules_version`. It holds what the shared policy returns; a reader composes the shown name as `preferred_name ?? original_name`. It is a projection, never an authority: nothing decides identity from it and no writer sets it by hand. The search index is untouched.
2. **Maintenance is in the writer's batch.** The seam writes the row of **every Person it loaded**, changed for search or not, after the last input write and under the same input fence. No Cron, queue or second mechanism is added, and no GET writes ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).
3. **Invalidation is in the database.** Triggers delete the row of every affected holder (both on a membership move) for any writer, including an older Worker or a manual statement. They fire only on inserts, deletes and real value changes (`UPDATE OF` with a `WHEN` comparison) of what the seam's change test reads: membership; `person_dimension` of dimension `localization` only; localization sources; aliases of kind `name`, excluding their observation time and provenance. A trigger must never be broader than the rows the writer's seam loads. A test drives every real writer, including no-op and refresh writes, and requires a current row for every Person it touched.
4. **A table rebuild drops triggers** (as `migrations/0021` rebuilt an input table). A test over the whole migration chain requires every trigger to exist; a migration that rebuilds an input table recreates them and clears the projection.
5. **Read.** Every bulk name reader takes stored names inside its existing consistency fence. A Person with no row, or with another `rules_version`, is derived live at once and nothing is written. The one fallback for a set of Persons is the chunked set-based `CANONICAL_CAST_FACTS_SQL`, which **stays**: the per-Person name expression costs about twice as much (AIR-764).
6. **Scope.** The readers that switch:
   - programme and Watchlist cast (`catalogEmbeddedCast`, including the prediction run's member credits);
   - Admin programme People, Person queues and Person lookup (`admin-live-reader.js`);
   - credit lists of Film and Person pages and film cards (`canonicalFilmPage`, `film-aggregate.js`, `film-credits-reader.js`, `creditsOf` of `person-page-route.js`);
   - analytics group names, notification reconciliation and stuck enrichment items.

   A new bulk reader follows the same contract. Single-Person reads keep the live derivation. So do Person search and catalog cards (`hydratePersonCards`): they need every fact and alias for matching and conflict candidates, so a stored name removes none of their reads. `catalogPeopleFromD1` has no runtime caller.
7. **Inert before apply.** Until a cached schema probe finds the table, writers add no statement and readers behave as before.
8. **Rule changes.** A change to the name policy, the declared-language rule or the original-name order raises `rules_version` (guarded by a golden test). Old rows are ignored, so names are correct at once; the refill is planned with the delivery of that change.
9. **Backfill.** After the maintaining code is deployed, a bounded, resumable, owner-approved run writes only the name row, under the input fence, for every Person with a member record, programme actors first.
10. **Verification.** Stored rows are compared with the live derivation once after the backfill and once after each rule change. There is no periodic comparison. No authority marker is needed: a current row is its own readiness.

**Before building,** a read-only measurement splits the cold cast read between name facts, credit rows and revisions. If names are not the dominant share, the direction returns to the owner.

Nothing here is delivered, applied or activated. The migration number is assigned by the owner at delivery time. The schema apply, the backfill run and any repair run each need their own owner approval.

## Alternatives considered

- **Derive on read, paced, or share the cache between isolates.** Not chosen by the Product Owner: the work remains and only moves or spreads.
- **Cache rows stamped with the Person revision and filled by a background job.** No writer or trigger change, but it adds a scheduled producer and a lag after bulk changes. The maintenance seam already exists.
- **Columns on `person_search_sort`.** One table fewer, but the search writers refuse an unexpected column set, and name maintenance would be tied to search rebuilds and their cost.
- **Maintain in the seam without triggers.** Simpler schema, but a writer outside the seam (an older Worker after a rollback, a manual statement) would leave a wrong name that only a parity pass finds.

## Consequences

- With stored rows a cold cast read takes about four rows per actor for names and freshness instead of about nineteen. This is an estimate, measured before and after.
- The credit-row and revision reads are unchanged, so **this change alone may not remove `window_limit`**.
- Storage: 281,455 Persons and 263,293 indexed Persons were counted on 2026-12-31; the new table is expected to take some tens of MB.
- Backfill: about 263,000 rows written and, as an estimate, about 10 million rows read, paced over many calls.
- A writer adds one row write per loaded Person, plus the trigger delete when an input changed.
- Triggers add a hidden effect to the input tables; writer assertions and change counts must be tested with them.

## Recovery and migration boundary

The migration adds one table and its triggers and rewrites no existing row. Rollback is a code revert: readers derive names again, and the triggers keep the table free of stale rows while older code writes, so rolling forward needs only a refill of the missing rows. Dropping the table and triggers is a later, separately approved operation and loses nothing.

## Evidence

- **Original decision:** [AIR-1319](https://trello.com/c/iE7Tqyuk) records the chosen direction and the burst measurements.
- **Dated verification:** read-only production counts on 2026-12-31: 281,455 `person` rows, 263,293 `person_search_sort` rows (1,547 unnamed, 0 partial), Person search marker `open`.
- **Uncertainty:** the read and write figures above are estimates until measured; the split of the cold read is not measured.

## Follow-ups

Delivery under AIR-1319: measurement, migration, maintaining code, backfill with one comparison, read switch, each as its own step.
