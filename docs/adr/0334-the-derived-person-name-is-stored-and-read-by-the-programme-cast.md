# ADR 0334: The derived Person name is stored, maintained with its inputs, and read by the programme cast

**Status:** Proposed
**Original decision date:** not decided (the direction "store each Person's name, computed when written" was chosen by the Product Owner on 2026-12-31; this record is not yet accepted)
**Recorded at:** 2026-12-31
**Approval source:** not documented
**Related work:** [AIR-1319](https://trello.com/c/iE7Tqyuk), [AIR-1294](https://trello.com/c/XmIlMkk3)
**Supersedes:** None. Extends [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) (display-name hierarchy unchanged) and reuses the maintenance seam of [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md) (Person search unchanged)
**Superseded by:** None

## Context

The programme cast derives the display and original name of every actor at read time (`CANONICAL_CAST_FACTS_SQL` plus `canonicalCreditName`). The result is kept only in one Worker isolate. The card records that a cold read derives about 17,000 names (about 320,000 rows, 1 to 4.6 s of SQL) and that D1 refused other requests with `window_limit` during such reads on 2026-12-31.

The name is a pure function of four inputs of the Person's member records: the localization row (`person_dimension`), the localization sources (`person_localization_source`), the `name` aliases (`person_record_alias`) and the membership itself (`person_record.person_id`), judged by the shared name policy. Every runtime writer of these inputs already calls one seam (`src/person-search-index-writer.js`, ADR 0270) that computes the same preferred and original name from the post-write state and writes in the writer's own fenced batch; `tests/person-search-writer-inventory.mjs` fails CI on an unlisted writer. The search index itself stores only folded search text, so it cannot serve a display name.

The stored value is a materialization of derivable facts. It is justified because the derivation is JavaScript over several rows per Person, cannot be replaced by an index, and is needed for thousands of Persons in one request.

## Decision

1. **One row per Person in a new table `person_display_name`:** `person_id` (primary key), `preferred_name` (nullable), `original_name` (nullable), `rules_version`. It is a projection, never an authority: nothing decides identity or a name from it, and no writer sets it by hand. A separate table keeps the schema and readiness of the search index untouched.
2. **Invalidation is in the database.** Triggers on the four inputs delete the row of every affected holder (both holders on a membership move) for any writer, including an older Worker version or a manual statement. A stale name therefore cannot survive an input change; the worst case is a missing row.
3. **Maintenance is in the writer's batch.** The existing seam writes the row of every Person it loaded, after the last input write, under the same input fence. It uses the same `preferredName` and `originalName` result as search. No Cron, queue or second mechanism is added, and no GET writes ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).
4. **Read.** The programme cast reads stored names together with `role_id` and the Person revision in one statement. A Person with no row, or a row of another `rules_version`, is derived live by the existing per-Person name expression and is not written by the read. Revision checks and the in-isolate memory stay as they are. The published names and their freshness are unchanged.
5. **Scope.** Only the programme cast switches. Readers that derive a few names (Film page, Person page, notifications, analytics, enrichment status, programme People, admin) keep the live derivation and may move later without a new decision if the contract above is unchanged.
6. **Rule changes.** A change to the name policy, the declared-language rule or the original-name order raises `rules_version` (a golden test guards it, as for the search unit). Old rows are then ignored, so the names stay correct and the cast is derived live until the refill; the refill is planned with the delivery of that change.
7. **Backfill.** After the maintaining code is deployed, a bounded, resumable, owner-approved run, on the pattern of the Person search backfill, writes only the name row, under the input fence, for every Person with a member record, programme actors first. It does not rewrite search units.
8. **Drift.** A missing row is visible as a count. A wrong row can only come from a defect in the seam; the existing read-only parity pass also compares this table, and is run after the backfill and after each rules change. No periodic checker is added.
9. **Cutover and retirement.** No authority marker is needed: the presence of a current row is its readiness, and before the backfill the behavior is today's. When the parity pass is clean and seven days show no cold cast read that derives more than 500 Persons live (one read chunk), `CANONICAL_CAST_FACTS_SQL` and `canonicalCastFacts` are removed. The per-Person fallback for a missing row stays.

Nothing here is delivered, applied or activated. The migration number is assigned by the owner at delivery time. The schema apply, the backfill run and any repair run each need their own owner approval.

## Alternatives considered

- **Derive on read, paced, or share the cache between isolates.** Not chosen by the Product Owner: the work remains and only moves or spreads.
- **Cache rows stamped with the Person revision and filled by a background job.** No writer or trigger change, but it adds a scheduled producer and a lag after bulk changes. The maintenance seam already exists.
- **Columns on `person_search_sort`.** One table fewer, but the search writers refuse an unexpected column set, and name maintenance would be tied to search rebuilds and their cost.
- **Maintain in the seam without triggers.** Simpler schema, but a writer outside the seam (an older Worker after a rollback, a manual statement) would leave a wrong name that only a parity pass finds.

## Consequences

- A cold cast read reads about three rows per actor (name, Person, revision) instead of about nineteen. This is an estimate; it is measured before and after. The credit-row read of the cast is unchanged and its share of `window_limit` is not measured here.
- Storage: about 281,000 Persons and 263,000 indexed Persons were counted on 2026-12-31; the new table is expected to take some tens of MB.
- Backfill: about 263,000 rows written and, as an estimate, about 10 million rows read, paced over many calls.
- Each later name change writes about two extra rows (trigger delete and seam insert).
- Triggers add a hidden effect to the Person input tables. Writer assertions and change counts must be tested with them.

## Recovery and migration boundary

The migration adds one table and its triggers and rewrites no existing row. Rollback is a code revert: the reader derives names again, and the triggers keep the table free of stale rows while older code writes, so rolling forward needs only a refill of the missing rows. Dropping the table and triggers is a later, separately approved operation and loses nothing.

## Evidence

- **Original decision:** [AIR-1319](https://trello.com/c/iE7Tqyuk) records the chosen direction and the burst measurements.
- **Dated verification:** read-only production counts on 2026-12-31: 281,455 `person` rows, 263,293 `person_search_sort` rows (1,547 unnamed, 0 partial), Person search marker `open`.
- **Uncertainty:** the read and write figures above are estimates until measured on a candidate.

## Follow-ups

Delivery under AIR-1319: migration, maintaining code, backfill, read switch, retirement, each as its own step.
