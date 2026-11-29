# ADR 0230: The time, order and uniqueness of the first visible publication of a new Event are owned by an additive D1 publication index; R2 keeps the payload, its stable key and the references

**Status:** Proposed  
**Original decision date:** unknown (Proposed; the architectural direction, option C, was approved by the Product Owner on 2026-11-29 and is not an ADR acceptance)  
**Recorded at:** 2026-11-29  
**Approval source:** not documented (ADR acceptance pending). Direction only: [owner decision on the Concept Brief v3, relayed by the coordinator on the card](https://trello.com/c/1TMYSWX9#comment-6b0c4f8ab652d48848c3a2ac)  
**Related work:** [AIR-713](https://trello.com/c/1TMYSWX9) ([Concept Brief v3](https://trello.com/c/1TMYSWX9#comment-6b0c20ffcffd1ddfe4485577), [independent Concept Review v3](https://trello.com/c/1TMYSWX9#comment-6b0c21627a67a4b522b54ea3)), [AIR-698](https://trello.com/c/8JP73qby) (the case: operation 12:26, visible 13:00), [AIR-707](https://trello.com/c/MzGevab3) (toast), [ADR 0208](0208-producer-outcome-events-delivery-store.md), [ADR 0194](0194-prediction-auxiliary-state-d1-checkpoint-and-outbox.md), [Events contract](../reference/domain/events.md)  
**Supersedes:** None. It qualifies [ADR 0208](0208-producer-outcome-events-delivery-store.md) decision D5 (the key of an Event is derived from `id` and `at`) for events admitted in the new mode only; it does not rewrite it.  
**Superseded by:** None

## Context

The Events Log is the R2 prefix `events/items/`. An object key is `reverse(at)-<id>.json`, so the **operation time `at`** is at once the title time, the position in the feed, the cursor order and half of the identity: a repeat of the same event must hit the same key, and a create-only put makes that idempotent. Six writers build that key by their own copy of the formula (`removalEventKey` in `src/worker.js`, `watchlistEventKey` in `src/epg-orchestration.js`, `eventKey` in `src/catalog-poster-weekly.js`, `producerEventKey` in `src/canonical-producer-events.js`, `tickEventKey` in `src/catalog-enrichment-store.js`, `eventObjectKey` in `src/letterboxd-sync.js`). Removal references (`{eventKey, at}`) store the key, and some are issued **before** the payload exists (`slotEventRef`, `stampWatchlistCompletion`; a missing object is the tolerated `event_missing`).

When an event is delivered late (an outbox retry, a replay) it appears **behind** newer entries: it is written under its operation time, not the time it became visible ([AIR-698](https://trello.com/c/8JP73qby): operation 12:26, delivered about 13:00, listed at 12:26). Replacing `at` by the delivery time on a retry is unsafe: a retry would compute another key and publish a second object. The owner has decided the product rule: **the title, order and position are the time the record first became visible; the operation time stays in the details; existing records are not rewritten.** What is open is the mechanism.

Facts in `main` that bind the design (read 29 Nov 2026):

- `GET /api/events` (`eventPage`, `src/worker.js`) lists **every** object under `events/items/`, 20 a page, with the R2 cursor, and reads each. A payload placed under that prefix is visible at once, so an object that is stored but not yet published must not live there.
- The browser deduplicates by `id`; the toast scan (`toastScan`, `toastPlan`, `public/app.js`) stops at the first already seen id and keeps unread cursors in `toastPending`; it baselines on the first page only.
- Writers are not uniform: most puts are create-only (`etagDoesNotMatch:'*'`), but `writeEvent` writes non-watchlist events with `saveJSON`, the watchlist event with an etag compare-and-swap and the Discovery `report_failed` notice is replaced by the report of the same hour by a compare-and-swap.
- Delivery paths already differ: outbox rows with a delivery marker (Canonical Producer, Letterboxd slots, Prediction auxiliary outbox in D1) and direct writers that rely on their run record to retry.
- R2 offers no fencing of a put by a condition on **another** object. A reservation in one object followed by a put under a time-derived key in another cannot be made unique (the rejected options below).

## Decision

**Option C, direction approved by the Product Owner; this ADR is Proposed until a separate ADR-specific owner decision.** The owner explicitly accepts that the availability of the journal then depends on D1.

**1. Responsibilities.** D1 owns the *fact, order and time of the first visible publication* of a new-mode Event, the uniqueness of its identity and its sequence. R2 keeps authority over the **payload**, its **stable key** and **references**. One additive table, no other store, no background process:

`event_publication(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, occurred_at TEXT NOT NULL, published_at TEXT NOT NULL, payload_key TEXT NOT NULL)`

(the exact DDL, the index choice and the schema version belong to the migration, not to this ADR). The row is **insert-only**: never updated, never deleted. The row's commit is the boundary of visibility.

**2. Publication.** One shared function replaces the six key builders for new-mode events: (a) create-only put of the payload at the stable **new-mode key** `events/pub/<id>.json` (a prefix `eventPage` does not list, a key derived from `id` alone, so a reference can name it before the object exists); (b) `INSERT ... ON CONFLICT(id) DO NOTHING` with `published_at` taken by the same statement; (c) a read of the row by `id`; only a row read back counts as published. A repeat, a lost reply, a concurrent writer or a late stale writer finds the same payload key and the same row: the first insert wins, every other attempt is a no-op that reads the row. This is the uniqueness that an object store could not give. The payload keeps its **operation** `at`; the API presents `at = published_at` and `occurredAt = payload.at`. `published_at` is the **statement time of the committed insert**, an honest approximation of the commit, not a physical instant; duration and business time are computed from `occurredAt` as before.

**3. Admission and version boundary (one-way, per identity).** The mode of an event is decided **once**, at the first admission of its identity in the writer's existing durable record (outbox row, run record, slot row), as a stored field; no field means legacy. The mode selects the key family (`events/items/<reverse(at)>-<id>.json` or `events/pub/<id>.json`), so a reference issued before the write names the right key and never changes. An activation flag (documented in the [feature flag contract](../reference/feature-flags.md) when implemented) only decides the mode of **new** admissions. Consequences, each a required test: a legacy pending event or a replay of one is delivered legacy to its original key, never re-published as new-mode; a new-mode payload is never under `events/items/`, so it cannot be seen before its row commits; a new-mode event whose legacy twin appears (below) is not announced twice.

**4. Reading a mixed history.** `GET /api/events` merges two streams, both bounded to one page each: the index (`WHERE seq < ? ORDER BY seq DESC LIMIT 20`, then one R2 get per row) and the legacy list (`events/items/`, `startAfter` the last consumed key, 20). The merge orders by the visible time (`published_at` for a row, `at` for a legacy object) and takes 20; the cursor is the **pair** `{seq, legacyKey}` of the last consumed positions of the two streams, so nothing is skipped or repeated between pages, and a legacy event admitted after an activation is switched off is read in its legacy position as it is today. Legacy objects whose `id` has an index row are dropped by one `WHERE id IN (...)` per page (the id is the key suffix): the index wins, so a stale or rolled-back old writer that replays an identity already published new-mode cannot make it visible twice. The merge is read-only. Legacy filters, compact feed and `/events` pagination keep their meaning; the archive is not rewritten, rekeyed or backfilled.

**5. Delivery markers and failure windows.** An outbox row's delivery marker is set only **after** the index row is read back; a lost reply repeats the idempotent steps. A direct writer treats a failed index insert exactly as it treats a failed R2 put today: its own retry path (run record, slot, parked event) calls the same function again. A crash between the payload put and the insert leaves an **unlisted** payload and no visible event; it never produces a visible duplicate, and the retry completes it. **No new scheduler, sweeper or producer.** A writer that today has no retry for a failed put keeps that exact behaviour; the implementation inventory must name each such writer, and a writer that would need a new recovery job is returned to the owner instead of being given one. Delivery never fails the user or domain action it reports.

**6. Replacement and enrichment.** A later change of an existing event (the rating enrichment of a watchlist event, the Discovery report replacing its `report_failed` notice, `mergeRemovalEvent`) updates the payload at the same stable key by the existing etag compare-and-swap and **never touches the row**: the first visible time is kept, no second publication. Every replacement validates that the stored `id` and `type` equal the row's; a mismatch refuses the write and is counted. Consequence for the owner to note: the Discovery report that replaces a notice keeps the **notice's** time.

**7. Toast, baseline and catch-up.** `published_at` is shown; `seq` is the order and the watermark. The first page carries the head `seq` read in the same consistent read. The client keeps the highest `seq` it has **fully** consumed and advances it only after a catch-up has reached its boundary; a budget-limited catch-up keeps its unread cursor in `toastPending` and does not advance the watermark over the unread batch (the existing rule, now with a monotone boundary). A row can only be committed with a `seq` above every seq already visible, so a late publication is always `seq > watermark` and cannot hide behind the boundary. The archive is below the baseline and is never announced; the legacy stream keeps the id-based rule. D1 read consistency is an implementation proof (one consistent read per page or a session bookmark), not an assumption of this ADR.

**8. D1 unavailable.** A publication that cannot reach D1 is a failed publication (retry by the path's own mechanism). `GET /api/events` with the table present and D1 failing answers an explicit degraded error; it **never** silently falls back to the legacy list, which would show a wrong order and re-announce. A schema probe that finds the table **absent** means the feature is inert: legacy only, as before the migration.

**9. Compatible rollback.** Rolling back to code that retains the index **reader**, the resolver and the identity-aware writer, with the activation flag off, is supported: new admissions are legacy, already published rows stay visible, pending new-mode events still complete. Rolling back to a binary that predates the reader is **not** supported once a row exists: it would hide new-mode events. This is stated, not hidden; rollback of code never reverts R2 or D1 data.

**10. Not decided.** The migration number and its apply, the activation, any backfill or rekey (none is planned), the exact DDL and indexes, the Monitor fact (pending count, head `seq`, readability; no alert policy) and the feature flag name belong to the implementation slices registered after acceptance. This ADR authorizes **no** production write, migration, flag, run or Scheduled Task.

## Alternatives considered

- **A: claim object, then time-keyed put (v1 of the brief).** Rejected. A claim proves a reservation, not visibility; a retry an hour later reuses the old time and is back-dated.
- **B2: identity object plus time-keyed feed entry reassigned by compare-and-swap.** Rejected. The compare-and-swap fences the identity object, not a put under another key: a delayed put of an earlier attempt can commit under the earlier time after a replacement published under the later one, and no deadline or abort proves otherwise. Browser deduplication or a sweeper hides or repairs a duplicate; it does not make the identity unique.
- **B3: stable key plus an R2 head object compared-and-swapped, with immutable pages and a per-id marker.** Rejected as too complex: a new self-made storage protocol, a marker window of its own and a composite cursor, with uniqueness only through a page search.
- **Full move of the Events Log to D1.** Not pursued: it changes payload and reference authority and is far larger than the problem; the owner's direction keeps R2 for payload and references.
- **Do nothing.** Keeps delayed records behind newer ones; it contradicts the owner's product rule.

## Consequences

- **Gain:** one rule for every type; uniqueness, order, cursor and toast watermark come from one unique key and one sequence; payload keys and references stay stable; the six key copies collapse into one function; no history scan and no new background process.
- **Cost:** one additive table and one migration with its own owner GO; the journal now depends on D1 for new-mode events; one extra D1 insert per event (a few events an hour; the write count is a measurement, not a gate) and one D1 read per feed page beside the same R2 gets; a two-stream merge with a composite cursor; the Discovery replacement keeps the first time.
- **Risks to prove in implementation:** no double visibility in either direction (activation, rollback, stale writer); lost reply and crash windows per writer; cursor continuity with late legacy events; toast watermark without a skip; D1 read consistency; the identity validation of replacements.
- **Not changed:** EPG `lastSuccessAt`, `publishedAt`, the Watchlist commit, cron-hour identity, Monitor and Telegram times, domain timestamps, and every event already written.

## Recovery and migration boundary

The table is additive and insert-only: nothing is lost by turning the flag off, and nothing is deleted by a code rollback. Applying the migration, switching the activation and any production read beyond the authorized live probes each need their own owner authorization and an exact plan; a deploy never applies a migration. Proof is offline first (fault injection on the R2 and D1 stand-ins: lost reply, concurrent insert, crash between put and insert, hourly retry, stale old-writer replay, rollback with the flag off, mixed-history cursor, toast catch-up), then a scratch verification under a separate owner authorization.

## Evidence

- **Original decision:** [AIR-713](https://trello.com/c/1TMYSWX9) (direction only, 29 Nov 2026 17:14 Madrid).
- **Implementation:** none.
- **Dated verification:** not recorded. No fault test has been run for this ADR; the analysis above is logical.
- **Uncertainty:** the exact D1 read-consistency mechanism for the toast watermark; the inventory of direct writers without their own retry; the cost of the id filter on the legacy stream at a very deep page.

## Follow-ups

On acceptance: the migration and probe slice, the shared publication function with the writer inventory, the merged reader and cursor, the toast watermark and the monitoring fact, each as its own card. Documentation to change with them: [Events contract](../reference/domain/events.md), the `GET /api/events` reference under `docs/reference/api/`, [read side effects](../reference/api/read-side-effects.md), [monitoring runbook](../runbooks/monitoring.md), [observability and failures](../architecture/observability-and-failures.md) (with rendered diagram QA), the [D1 schema contract](../reference/data/d1-schema.md), the [migration registry](../../migrations/README.md) and dated evidence.
