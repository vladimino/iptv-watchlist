# ADR 0298: Airing history is kept indefinitely as one compact row per broadcast slot

**Status:** Proposed
**Related work:** [AIR-1132](https://trello.com/c/A6vKoMtG); the analytics that will read it is [AIR-1131](https://trello.com/c/0vSrKIBe).
**Supersedes:** None (adds to [ADR 0079](0079-d1-authoritative-published-epg.md) and [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md))
**Superseded by:** None

## Context

Owner intent (25 December 2026, chat): keep the history of past film airings indefinitely, so that channel, film and day questions can be answered later.

What the code does today:

- Every publication inserts a full set of `published_epg_show` rows under its own `programme_run_id`. No code prunes earlier runs (ADR 0248 context 8). Retention is an accident, not a contract.
- One run's rows can still be removed or rewritten: a same-run replacement (`commitReplace`, reached from `patchProgramme`) deletes all show rows of the run and re-inserts them from the programme document without typed references; a Discovery decision correction deletes assigned rows of the pinned run; the availability binder and the identity correction update `canonical_film_id` of the pinned run.
- One airing is repeated across runs, because each run covers 72 hours back and at least 24 hours ahead (7 days for Watchlist matches). The one observed run held 19,214 rows on 576 channels, about 4,500 to 4,600 in each past 24-hour band ([evidence, with limits](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md)).
- A run also holds future slots that a later schedule may cancel, so "all rows of all runs" is not a list of airings.

Growth of the existing form, estimated and not measured: at one publication per day, about 7 million rows a year. At an assumed 500 bytes per row with indexes this is about 3.5 GB a year, in a database with a 10 GB limit that was 2.2 GB on 16 November 2026 ([evidence](../evidence/d1-migration/air-499-0023-apply-2026-11-16.md)). Keeping every run forever is therefore not a workable guarantee.

## Decision

Proposed: one new table, `airing_history`, with one row per broadcast slot.

1. **Key:** `(channel_id, start_ms)`. A slot carries one Film (the scan discards contested slots; ADR 0142 refuses a second assignment).
2. **Columns:** `end_ms`, `channel` (name as broadcast), `epg_title`, `basis`, the source references `film_id`, `source_lid`, `source_tmdb`, and the nullable `canonical_film_id`. No documents, no run copies. Indexes: the key, `(canonical_film_id, start_ms)` and `(start_ms)`.
3. **Writer:** the EPG publish batch. When the pointer moves, the same atomic batch upserts into `airing_history` the rows of the **outgoing** run with `start_ms <= now`. The outgoing run is complete by then (sealed and replayed Discovery rows). A later capture of the same slot wins. No new scheduler, queue or marker.
4. **Identity:** reads resolve `canonical_film_id` through `film_redirect`, so merged Films stay one Film. A NULL value means "not attached", never a guess; the stored source references allow a later explicit correction. This record adds no automatic rewrite of history.
5. **Retention:** nothing deletes from `airing_history`. A change that would delete or prune it needs a new owner decision.

Meaning and limits, stated to any consumer:

- A row means "the last publication that knew this slot scheduled this Film", not proof that it was broadcast. A slot cancelled after the last publication that listed it can remain.
- Only slots that the system attached to a film-shaped row are kept: Watchlist title matches, catalog matches and Discovery assignments. Unidentified broadcasts and excluded channels have no history.
- Assignments that appear only after a run stopped being the pin are not captured, except through a later run's 72-hour archive.

## Alternatives considered

- **Guarantee the existing rows** (declare that runs are never pruned, add a test). No migration and no new writer. Not recommended: about 3.5 GB a year of mostly repeated rows against the 10 GB limit; every history query must deduplicate across runs and drop cancelled future slots; same-run rewrites still apply.
- **Capture by a periodic job instead of the publish batch.** Not recommended: a new schedule, cursor and failure mode for the same rows.

## Consequences

- About 4,600 rows a day, 1.7 million a year; at an assumed 200 bytes per row with indexes about 0.3 GB a year.
- The publish batch gains one set-based statement. If it fails, the publication fails as a whole.
- History stops depending on old runs, so pruning old `published_epg_*` generations becomes possible. This record prunes nothing: until a separate decision does (it must keep the runs that the pin and the [ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md) carry-over read), the old growth continues and the new table adds to it.

## Recovery and migration boundary

Design only; nothing is delivered, applied or verified in production.

| Part | D1 migration | Separate owner approval |
| --- | --- | --- |
| Table and indexes | Yes; the owner assigns the number | Production apply |
| Capture statement in the publish batch (inert while the table is absent) | No | Routine delivery after this record is Accepted |
| One-time backfill from existing runs | No | Yes: a production write under its own plan |
| Any pruning of old runs | Its own decision | Yes |

**Backfill:** walk the retained runs in `published_at` order and upsert rows whose `start_ms` is earlier than the walk's start time, in bounded pages. The reach is what the live table holds; it was not read. Rows without `canonical_film_id` keep their source references and stay NULL; attaching them would need the shared identity resolver and is part of the backfill plan, not assumed here. Until the backfill, existing runs must not be pruned.

Code revert stops the capture and leaves the table in place.

## Evidence

- **Original decision:** owner request in chat, 25 December 2026; no ADR decision yet.
- **Implementation:** none.
- **Dated verification:** not recorded.
- **Uncertainty:** live row count, date of the oldest retained run, real bytes per row, publications per day and the current database size were not read.

## Follow-ups

After acceptance: the migration and capture card, the backfill card, and a separate proposal for pruning old generations.
