# ADR 0298: Airing history is kept indefinitely as one compact row per broadcast slot

**Status:** Accepted
**Decision date:** 2026-12-24
**Selected option:** Accept the compact `airing_history` table
**Approval source:** [Product Owner decision, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2213#issuecomment-8049803535)
**Related work:** [AIR-1132](https://trello.com/c/A6vKoMtG); the analytics that will read it is [AIR-1131](https://trello.com/c/0vSrKIBe).
**Supersedes:** None (adds to [ADR 0079](0079-d1-authoritative-published-epg.md) and [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md))
**Superseded by:** None

**Amended by ADR 0333:** [ADR 0333](0333-the-owner-corrects-the-title-match-of-one-airing.md) (Accepted 2026-12-31; accepted design only, not implemented) amends decision 5: an owner answer about one airing may remove or replace its history rows; the previous rows are kept in the press record.

## In plain words

The recommended option keeps a small, permanent list of which Film was scheduled on which channel and when. The price: one new table and one extra step at each publication; the list is about one publication behind; it can miss broadcasts in the cases listed below; and a wrong identification older than three days stays wrong until someone corrects it on purpose. It does not solve the database size problem, which needs its own urgent work.

## Context

Owner intent (25 December 2026, chat): keep the history of past film airings indefinitely, so that channel, film and day questions can be answered later.

What the code does today:

- Every publication inserts a full set of `published_epg_show` rows under its own `programme_run_id`. No code prunes earlier runs (ADR 0248 context 8). Retention is an accident, not a contract.
- One run's rows can still be removed or rewritten: a same-run replacement (`commitReplace`, reached from `patchProgramme`, which has no caller in `src` today, so this path is latent) deletes all show rows of the run and re-inserts them from the programme document without typed references; a Discovery decision correction deletes assigned rows of the pinned run; the availability binder and the identity correction update `canonical_film_id` of the pinned run.
- One airing is repeated across runs, because each run covers 72 hours back and at least 24 hours ahead (7 days for Watchlist matches). The one observed run held 19,214 rows on 576 channels, about 4,500 to 4,600 in each past 24-hour band ([evidence, with limits](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md)).
- A run also holds future slots that a later schedule may cancel, so "all rows of all runs" is not a list of airings.

**Capacity.** The database has a 10 GB limit. It was 3,489,746,944 bytes on 15 December 2026 ([evidence](../evidence/d1-migration/air-764-0080-apply-2026-12-15.md)) and 4,760,825,856 bytes on 24 December 2026 (live D1 database list, read by the coordinating session; not repeated by the author). That is about 140 MB a day for the whole database; the share of each table was not measured. At that rate the limit is reached in about five weeks.

Each published run keeps more than its show rows: its documents and members, and also its staging copy (`published_epg_stage`, `_chunk`, `_row`), which the code deletes only when a commit is refused. So the existing form grows by far more than the roughly 7 million show rows a year estimated from one run a day. **Pruning old runs is urgent and needs a separate card now.** This record neither does nor replaces it.

## Decision

One new table, `airing_history`, with one row per broadcast slot.

1. **Key:** `(channel_id, start_ms)`. A slot carries one Film (the scan discards contested slots; ADR 0142 refuses a second assignment).
2. **Columns:** `end_ms`, `channel` (name as broadcast), `epg_title`, `basis`, the source references `film_id`, `source_lid`, `source_tmdb`, and the nullable `canonical_film_id`. No documents, no run copies. Indexes: the key, `(canonical_film_id, start_ms)` and `(start_ms)`.
3. **Writer:** the EPG publish batch. When the pointer moves, the same batch upserts into `airing_history` the rows of the **outgoing** run whose `start_ms` is not later than that run's own `published_at` (`created_at` if it is null). This drops slots that were still in the future when the run was published, so a slot cancelled or moved after publication is not written as aired. `published_at` is later than the moment the feed was read, so a slot cancelled or moved between the read and `published_at` can still be recorded. A later capture of the same slot wins; an unchanged row is not rewritten. No new scheduler, queue or marker.
   - **The history never blocks a publication.** If the batch fails with the history statement, the publisher retries it without that statement and reports the missed capture.
   - **Inert until applied.** The writer first probes the schema and omits the statement while the table is absent.
   - **Measured.** The implementation measures the publish batch time with and without the statement before delivery and observes it after.
4. **Identity:** reads resolve `canonical_film_id` through `film_redirect`, so merged Films stay one Film. A NULL value means "not attached", never a guess; the stored source references allow a later explicit correction. This record adds no automatic rewrite of history.
5. **Retention:** nothing deletes from `airing_history`. A change that would delete or prune it needs a new owner decision.

Meaning and limits, stated to any consumer:

- A row means "a run published at or after the start time still listed this Film in this slot", not proof that it was broadcast.
- History is about one publication cycle behind. Analytics that need recent airings union the history with the pinned run's rows that started before its `published_at`; history does not override them for the same slot.
- **The outgoing run is not always complete.** A run can be replaced before its Discovery replay finishes ([ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md)); its missing Discovery rows are recovered only if a later run replays the same slot inside its 72-hour archive and is then captured. Otherwise they are lost. This record adds no catch-up.
- A gap between publications longer than the 72-hour archive loses airings.
- A wrong identification is corrected in history only while the slot is still inside the 72-hour archive and a later capture names another Film. After that it stays. A slot whose assignment was simply removed also keeps the earlier row. This record defines no correction route; the stored source references allow an explicit owner-approved one later.
- Only slots attached to a film are kept: Watchlist title matches, catalog matches and Discovery assignments. Unidentified broadcasts and excluded channels have no history.

## Alternatives considered

- **Guarantee the existing rows** (declare that runs are never pruned). No migration and no new writer. Rejected: it keeps every repeated copy against the 10 GB limit, forbids the pruning that capacity needs, and every history query must deduplicate and drop cancelled future slots.
- **Compact the existing table** (delete superseded duplicates from `published_epg_show`, keeping one row per slot). No new table. Rejected: rows belong to a run and are read by run (pin, carry-over), so removing some changes what a run means; it is a recurring destructive rewrite of the live availability table; and the history would still depend on that table's lifecycle.
- **Latest forecast:** capture every row of the outgoing run with `start_ms <= now`. Less lag. Rejected: a slot cancelled or moved after that run was read would be recorded as aired.
- **A periodic capture job instead of the publish batch.** Rejected: a new schedule, cursor and failure mode for the same rows.

## Consequences

- About 4,600 rows a day, 1.7 million a year; at an assumed 200 bytes per row with indexes about 0.3 GB a year. Neither figure is measured.
- The publish batch gains one set-based statement and a fallback path without it.
- History stops depending on old runs, so pruning old `published_epg_*` generations becomes possible. This record prunes nothing: until a separate decision does (it must keep the runs that the pin and the [ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md) carry-over read), the old growth continues and the new table adds to it. That decision is urgent (see capacity).

## Recovery and migration boundary

Design only; nothing is delivered, applied or verified in production.

| Part | D1 migration | Separate owner approval |
| --- | --- | --- |
| Table and indexes | Yes; the owner assigns the number | Production apply |
| Capture statement in the publish batch (inert: schema probe) | No | Routine delivery |
| One-time backfill from existing runs | No | Yes: a production write under its own plan |
| Any pruning of old runs | Its own decision | Yes |

**Backfill:** walk the retained runs in `published_at` order and apply to each the same rule (`start_ms` not later than that run's `published_at`, or `created_at` if it is null), in bounded pages. Pruning before the backfill loses history, so the pruning card either runs the backfill first or puts that loss to the owner. The reach is what the live table holds; it was not read. Rows without `canonical_film_id` keep their source references and stay NULL; attaching them would need the shared identity resolver and is part of the backfill plan, not assumed here.

Code revert stops the capture and leaves the table in place.

## Evidence

- **Original decision:** owner request in chat, 25 December 2026; [acceptance](https://github.com/vladimino/iptv-watchlist/pull/2213#issuecomment-8049803535), 2026-12-24 UTC. It authorizes implementation, not a migration number, a production apply or the backfill.
- **Implementation:** none.
- **Dated verification:** not recorded.
- **Uncertainty:** live row counts, the size of each table, date of the oldest retained run, real bytes per row and publications per day were not read.

## Follow-ups

Next: the migration and capture card, the backfill card, and a separate urgent card, now, for pruning old runs (it does not wait for this record's delivery; see the backfill ordering above).
