# ADR 0240: Events are D1-owned relational facts: durable admission is separate from visibility, and history moves to D1 before the new publication contract goes live

**Status:** Proposed  
**Original decision date:** not decided. Owner direction on the Concept Review of 5 Dec 2026 (history **C2**, recovery **R1**) is recorded below; it is direction, not acceptance of this record.  
**Recorded at:** 2026-12-05  
**Approval source:** not documented (Proposed). Concept Review direction: [owner choices C2 and R1, relayed by the Coordinator](https://trello.com/c/fqK6N0Nr#comment-6b13db3ac48a9c0a34ad84a1); [Concept Re-review PASS](https://trello.com/c/fqK6N0Nr#comment-6b13da02b99d893d04c9da18).  
**Related work:** [AIR-774](https://trello.com/c/fqK6N0Nr), [AIR-749](https://trello.com/c/CUd1OuQ0) ([audit §13.4–13.6](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md)), [AIR-771](https://trello.com/c/JfHNRgxJ) ([ADR 0237](0237-d1-native-target-architecture.md), INV-11), [ADR 0230](0230-events-publication-index-in-d1.md), [ADR 0233](0233-catalog-enrichment-episode-report.md), [ADR 0208](0208-producer-outcome-events-delivery-store.md), [ADR 0194](0194-prediction-auxiliary-state-d1-checkpoint-and-outbox.md), [probe evidence](../evidence/architecture/air-774-events-d1-native-probe-2026-12-05.md)  
**Supersedes:** None while Proposed. On acceptance it supersedes the clauses of [ADR 0230](0230-events-publication-index-in-d1.md) listed in decision 12 and nothing else. It does not change [ADR 0233](0233-catalog-enrichment-episode-report.md).  
**Superseded by:** None

## Context

Confirmed facts at `main` `5016fb9` (offline reading; no production state was read, and the present runtime state must be read live):

- **Today an Event spans two stores.** A legacy Event is an R2 object `events/items/<reverse-timestamp>-<id>.json`, ordered by key. A new-mode Event (inert) is an R2 payload `events/pub/<id>.json` plus a D1 row of `event_publication` ([migration 0057](../../migrations/0057_event_publication.sql), insert-only, `seq` AUTOINCREMENT, `id` UNIQUE, database-clock `published_at`, `payload_key`). The index is empty and `EVENTS_PUBLICATION` is off ([AIR-719](https://trello.com/c/ig75hudd)). The cost of the split is recorded in [ADR 0230](0230-events-publication-index-in-d1.md) and the audit: an orphan-payload window between the R2 put and the index row, a mode carrier per type, a two-stream merged cursor, and no standalone reconciler.
- **ADR 0230 settled order and uniqueness, not payload size.** Its full-D1 alternative is one line ("Not pursued … the owner's direction keeps R2"), with no measured size, streaming, cost or rollback reason. The product owner later chose D1 by default for structured Events ([ADR 0237](0237-d1-native-target-architecture.md), INV-11): an R2 payload needs a concretely demonstrated size, streaming or recovery need.
- **Writers are not uniform.** Most puts are create-only; `writeEvent` overwrites non-watchlist events with `saveJSON` ([worker.js:1143](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/worker.js#L1143)); the watchlist event is merged by etag compare-and-swap; the Discovery hour report replaces a `report_failed` notice or a `provisional` report of the same hour. Business fields are immutable per type; the mechanism of the legitimate updates (CAS at a stable R2 key) is a consequence of R2.
- **Several carriers already hold durable, indexed owed state, and some do not.** `canonical_producer_outcome` is inserted by the same D1 batch as the Producer outcome, has typed columns and a partial pending index ([0038](../../migrations/0038_canonical_producer_outcome.sql)). `closeSlot` freezes both Letterboxd slot payloads in the same batch that closes the slot, because the slot summary does not hold the original details ([letterboxd-sync.js:241](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/letterboxd-sync.js#L241)). `prediction_event_outbox` carries the event (≤ 65,536 characters) with states `pending`, `delivered`, `superseded` and `quarantined`, and a superseded or quarantined outcome is intentionally never published. The EPG and watchlist events are frozen in the run record before delivery ([worker.js:1635](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/worker.js#L1635), [worker.js:1664](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/worker.js#L1664)). `catalog_enrichment_tick` has no pending index and no pruning; the unmerged design of AIR-737 ([PR #1228](https://github.com/vladimino/iptv-watchlist/pull/1228)) added an immutable report row with no delivery state, which the AIR-737 review measured as a full table scan. That is a property of that design, not of every carrier.
- **Payload shape and existing loss.** The slot `watchlist` event keeps at most 100 added and 100 removed films (`FILM_CAP`, counts kept) and `fitPayload` drops `details`, then `diary` and `removal`, above 18,000 characters, with the markers `detailsDropped` and `contractDropped` ([letterboxd-sync.js:134](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/letterboxd-sync.js#L134), [:150](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/letterboxd-sync.js#L150)). The legacy EPG-run `watchlistEvent` has no cap on added or removed ([worker.js:1130](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/worker.js#L1130)). These are existing product behaviour.
- **A client reads the feed through a watermark.** The toast client stores `head.seq` on its first read (a null head is 0), announces only rows above it, and a later higher head fetches `?after=<watermark>` ([Events reference, AIR-717](../reference/domain/events.md#in-app-toasts-for-new-events-air-707)). An empty index and a disabled flag therefore do **not** mean there is no watermark: an import with `seq` above 0 would look new to a session that is already open.
- **References name keys.** `slotEventRef` and `stampWatchlistCompletion` fix an Event key before the object exists; the removal queue stores up to 20 `eventKey` references per film and `REMOVAL_EVENT_KEY` accepts both key families ([enrichment.js:477](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/enrichment.js#L477)); `linkLegacyRemovalRefs` lists `events/items/` page by page ([enrichment.js:646](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/enrichment.js#L646)); `enrichRecentRemovalRatings` reads the newest 100 objects ([worker.js:1069](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/worker.js#L1069)).

## Decision

**Events are D1-owned relational facts. An Event row is a *visibility* fact; the durable *admission* of the domain fact it reports stays with the domain that owns it. History moves to D1 before the new publication contract goes live.** This ADR is a domain contract. It authorizes no migration, schema apply, flag, import, inventory, backfill, Scheduled Task or production write (decision 13). Where this ADR says "the delivery card decides", the choice is an implementation detail inside the stated constraints.

### 1. Domain model (logical; the physical shape of 0057 is not a constraint)

One Event has:
- a **stable identity** `id`: deterministic, unique forever, never reused (the grammar of 0057: at most 120 characters of `[A-Za-z0-9_.:-]`), and **the reference** other records hold. A reference names an Event by `id` and may be issued before the Event is visible.
- a **type** and, through it, one owning domain and writer (decision 5). The writer, the run or slot and the other source keys are typed references.
- **three times that mean different things**: `occurred_at` (the domain's own time, frozen), `published_at` (the database clock at first visibility) and `seq` (the monotonic total order of first visibility). An Event that becomes visible late is ordered by `published_at`, as today.
- an **`origin`**, `live` or `archive` (an imported historical Event), a nullable unique **`legacy_key`** (the old `events/items/…` key of an archive row), a **frozen-content digest** and a **`rev`** that counts legitimate lifecycle mutations (decision 4).
- **typed relationships** as child rows: references to a canonical Film by `film.id`, resolved by the owning domain at write and **never guessed**. A film that has no verified canonical `film.id` keeps its source reference (a Letterboxd id, a TMDB id) as a source reference, not as a Film identity. A child row carries the parent `seq` so that "Events of this Film" is an indexed read.
- **bounded details**: JSON allowed for display facts that are not queried relationally, per type, never as a rudiment of a mutable document authority.

Facts, projections and derived values stay apart: stored facts are the identity, times, references and frozen content; the **current display title** is derived at read from the canonical Russian-first display-title resolver by Film reference (the historical text is kept as the fallback), and counts a reader can compute from child rows are not stored a second time.

### 2. Admission is not visibility: three classes of publication

The cause of an extra state is the storage split, not Events as such. The rule is by what the domain already guarantees.

- **(a) The Event rows commit in the same D1 transaction as the domain transition** (a D1 batch). Allowed **only** where the type's existing contract already couples the failure, so a failed Event statement rolls back what the contract already rolled back. It must not make an effect fail that was independent before; [ADR 0233](0233-catalog-enrichment-episode-report.md)'s independent failure boundary is such an effect.
- **(b) The domain keeps a durable, sufficient witness** (frozen identity, content, confirmed cutoff, eligibility, terminal disposition) in its own record, and the Event row is derived from it by an idempotent publication step. Where the witness is a D1 row in the **same database**, the Event insert and the flip of the witness marker are **one D1 batch**: visibility and "delivered" cannot disagree and there is no orphan window. Where the witness lives in another store (an R2 object, the run record behind `saveJSON`), **no cross-store atomicity is claimed**: the contract is a durable frozen witness, a verified idempotent publication and an external acknowledgement and retry, with an explicit exit condition (decision 10).
- **(c) A genuinely independent obligation.** Without a durable admission row and an indexed pending marker the facts or guarantees of the domain are lost (for example [ADR 0233](0233-catalog-enrichment-episode-report.md): the confirmed cutoff, once-per-episode transitions, an honest unknown final). The admission row lives in the domain's own table, with an **indexed pending marker** (a partial index), bounded oldest-due-first fairness and a per-row backoff.

Rules for all classes:
- **No universal outbox** and no second scheduler or queue. The publication step runs where the domain's drainer or reconcile already runs.
- **Reachability is indexed and bounded by the pending set.** "Missing Event" is not "owed": absence of an Event row is never the definition of work, and an anti-join over history is not a reachability mechanism. A derived "owed" is allowed only as a point lookup of a bounded current record (the current run, the current profile version).
- **Independent domain facts and terminal dispositions are never retired.** Superseded, quarantined and skipped outcomes that are intentionally never visible stay as domain facts. Only a **transport acknowledgement** (the `state`, `attempts`, `next_attempt_at`, `delivered_at` columns of a carrier) is a candidate for simplification, and only after a replacement is proven for that type.

### 3. Idempotency, conflict and the order key

An Event publication returns one of three outcomes:
- **exact replay**: the same `id` with the same type, `occurred_at`, frozen-content digest and references. It succeeds without a new row, a new `seq`, a new `published_at` or a new announcement;
- **conflict**: the same `id` with anything else. It is refused (`event_identity_conflict`), never a silent success. Readback of the stored row decides, as [`recordPublication`](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/event-publication.js#L140) does today;
- **a legitimate lifecycle mutation** (decision 4).

An exact replay and a lost reply are the same case: the retry finds the row. A parent row and its child rows are inserted in **one D1 batch**; a reader sees a parent only with its children. The insert **must not consume `seq` on a replay**: a bare `INSERT … ON CONFLICT DO NOTHING` on an `AUTOINCREMENT` table does (measured in the [probe](../evidence/architecture/air-774-events-d1-native-probe-2026-12-05.md): after two replays the next new row received 4, not 2), while the 0057 `BEFORE INSERT … RAISE(IGNORE)` trigger and `INSERT … WHERE NOT EXISTS` do not. The guarantee is a **monotonic total order, readable without a skipped or a duplicated row**; contiguous numbering is not promised and a gap alone is not a defect.

`published_at` of a live row stays the existing clock policy: the maximum of the statement time and the `published_at` of the highest `seq` ([ADR 0230](0230-events-publication-index-in-d1.md), decision 4), so it never decreases with `seq` among live rows.

### 4. Legitimate lifecycle mutation (closed list per type)

Business fields (identity, type, `occurred_at`, frozen content, references) never change. A mutation targets only the fields its row names, increments `rev` under a compare-and-swap on the previous `rev`, and changes neither `seq` nor `published_at` nor the announcement. The list below is exhaustive; any other update is a conflict.

| Type | Legitimate mutation | Today |
| --- | --- | --- |
| `watchlist` | stored confirmed rating of a removed film (`rating`, `ratingObservedAt`, `explainedBy`) | `enrichRecentRemovalRatings`, `mergeRemovalEvent` etag CAS. The delivery card confirms from the code whether `mergeRemovalEvent` changes any other field and records it here before activation |
| `discovery` (`hour`) | the report of an hour replaces a `report_failed` notice or a `provisional` report **of the same id** | etag CAS at the same key ([ADR 0118](0118-discovery-report-failure-notice.md)); a provisional event never replaces a report |
| `epg` | none declared. `writeEvent` writes it with `saveJSON`, so the same key can be overwritten; the delivery card classifies each such path as exact replay or conflict, and an unclassified path is a conflict | open inventory item, not a decision |
| all others | none (create-only today) | |

### 5. Per-type matrix (owner, witness, class, mutation, R2 dependency)

Verified means read in code at `5016fb9`. A value marked **not verified** is an inventory item of the delivery card, not a decision.

| Type | Witness today (store) | Class | Visibility step | Not verified or open |
| --- | --- | --- | --- | --- |
| `epg`, `watchlist` (EPG run) | frozen events in the run record (`run.events`, `epgEventPending`, `watchlistEventFixed`, `removalRefs`), fixed by `stampWatchlistCompletion` before any write; a retry keeps the timestamp | (b), external until proven | idempotent publication by `id`, acknowledgement by clearing the pending mark | whether the run-record store shares the Event transaction (`saveJSON` abstraction). Until proven, no atomicity is claimed |
| `started`, `unstarted` | `lastEvent` in the D1 `started_mark` row | (b) | the request semantics of [ADR 0230](0230-events-publication-index-in-d1.md) decision 5 are kept: the stored event is awaited before a transition commits | whether the mark write and the Event insert can share a batch |
| `ratings`, `watchlist` (Letterboxd slot) | `letterboxd_slot_event`, payload frozen by `closeSlot` in the slot-close batch | (a) | the Event rows are added to the slot-close batch; the existing frozen payload and its documented `fitPayload` loss are unchanged | the carrier's delivery columns are retained until the replacement is proven |
| `ratings` (run record) | the run record `pendingEvents` | (b) | idempotent publication | historical pipeline, reachability read from the code at delivery |
| `canonical_producer` | `canonical_producer_outcome` (typed, same batch as the outcome, immutable facts, partial pending index) | (b) | one D1 batch: insert the Event and flip the marker. The **hourly cadence is unchanged**. [ADR 0208](0208-producer-outcome-events-delivery-store.md) delays delivery so the Producer never waits for the journal and never fails on it; that reason lapses when the sink is D1, but publishing inside the terminal batch would add statements to the [ADR 0141](0141-producer-workflow-chain-protocol.md) budget and change what users see, so it is a separate decision, not made here | whether the cadence is a product requirement |
| `enrichment` (prediction batch) | `prediction_event_outbox` (typed state, `event_json` ≤ 65,536, `superseded`/`quarantined` never visible, skipped requests have no run) | (b) | one D1 batch: insert the Event and flip the marker; the `event_json` copy is compacted at the flip, so the Event row is the one payload copy | |
| `catalog_enrichment` | `catalog_enrichment_tick` | (c) | durable admission and an indexed pending marker in the domain row. The principle: an independent effect and its report; the Event is derived, the effect never waits for it. A separate report carrier is **not** assumed: the delivery card of ADR 0233's downstream redesign decides it | the detailed episode model and any change of ADR 0233 are downstream (decision 11) |
| `catalog_posters` | the R2 checkpoint `epg/catalog-poster-weekly.json`, `outbox` of at most 8 entries frozen in the CAS that commits the result | (b), external | idempotent publication by `catalog_posters-<week>-<kind>`, acknowledgement by the checkpoint CAS `deliveredAt` | exit: the checkpoint authority moves to D1 (another domain's change) |
| `taste_profile` | the committed profile version and `tasteProfileEventExpected`, Event id `taste-profile-<toVersion>` | (b) | idempotent publication; "owed" is a point lookup of the current version's Event id, no stored acknowledgement | the version store (R2 object or D1 row) is read live |
| `discovery` (hour, provisional, `report_failed`) | the executor record `outbox`, closed by **one** CAS together with the accumulator; D1 when the Discovery authority is `d1` | (b) | when the authority is `d1`, the Event insert joins the closing batch, and the three R2 fault ledgers `discovery-report-faults{,-v2,-v3}.json` stop being needed for that path; the notice replaced by a report is a decision 4 mutation | the live authority value (read live); the report semantics follow [ADR 0239](https://github.com/vladimino/iptv-watchlist/pull/1241) as it is accepted, this ADR does not redesign them |

### 6. Reads, order, cursor and title

- **One D1 feed after the import** (decision 8). Order: `(published_at desc, seq desc)`; the cursor is a keyset on that pair, **not** on `seq` alone, because archive rows and late-drained rows are placed by their chronology. During the compatible stage the merged reader of ADR 0230 decision 4 stays.
- **`head.seq` and `?after=<seq>` are defined over `origin = 'live'` rows only.** The toast contract of AIR-717 is unchanged (a null head is 0, the watermark moves to the highest `seq` actually returned).
- A page of at most 20 Events is one indexed query plus its child rows, not up to 20 object reads. "Events of a Film" and "Events of a type" are indexed reads (the probe's plans).
- **A GET writes nothing and repairs nothing** ([ADR 0107](0107-get-head-read-side-effect-boundary.md)). D1 failing answers an explicit degraded error and is **never** answered from a legacy list (ADR 0230 decision 8, retained).
- The title at read uses the canonical display-title resolver. `presentRatingsEvents` fills titles from the LID-to-TMDB bridge, capped at 50, without that resolver ([worker.js:1199](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/worker.js#L1199)); this is a gap the delivery card closes, not a hidden product change.

### 7. Payload placement and constraints

All Event content lives in D1: typed columns, child rows, bounded details. **No R2 exception is demonstrated for any type**, and none is adopted. D1 limits on Workers Paid (documentation read 5 Dec 2026; re-verify at delivery): 2,000,000 bytes per row or value, 100,000 bytes per statement, 100 bound parameters, a batch counts as one query against 1,000 queries per invocation, 10 GB per database, 30 s per query. The measured worst case of one watchlist film is 651 bytes; as child rows at seven columns it is 14 rows per statement ([probe](../evidence/architecture/air-774-events-d1-native-probe-2026-12-05.md)). The **real** production diff size, the **total D1 capacity** the imported history needs, and the duration and memory of a large import are **unknown** and are named gates, not assumptions (decision 8).

**No new product cap is introduced and the existing loss is not changed.** `FILM_CAP = 100` and `fitPayload` stay exactly as they are, with their markers `detailsDropped` and `contractDropped`; the legacy EPG watchlist list stays uncapped. D1's 2 MB row limit removes the *technical* reason for `fitPayload` but changing what an Event shows is a product decision outside this ADR. An R2 exception for any type needs a demonstrated size, streaming or recovery fact, written as an amendment.

### 8. History moves to D1 before the new contract goes live (owner direction C2)

Goal: one D1 feed at runtime. Historical content, chronology, identity and old references are preserved. The `events/items/*` objects stay as **offline historical evidence**: not a second runtime authority, not deleted by this work.

- **H0, prerequisites.** The Event contract and the reader are delivered **inert**; the new publication stays off; an owner-agreed, **read-only inventory brief** for `events/items/` (count, size, type mix, per-reader paths) is approved and run. **No census or import is run by this ADR.** The object count and total size are unknown.
- **H1, bulk import (separate owner-approved L3).** Chronological order (ascending time, that is the legacy keys in descending order), idempotent by `id`, resumable by a key cursor. An archive row has `origin = 'archive'`, `legacy_key` set (unique), `occurred_at` and `published_at` equal to the legacy `at`, the digest of the frozen legacy payload, typed child rows and bounded details by a per-type mapping that the delivery card lists and tests with a fixture of every stored shape. An old key resolves through `legacy_key`.
- **Toast and baseline exclusion.** Archive rows are **never** announced, whatever their `seq`, because `head.seq` and `?after` count live rows only (decision 6). A session opened before the import keeps its watermark of 0 and stays quiet. This is a **requirement with a proof obligation**: a client fixture shows a session open before the import sees no toast during or after it and one toast for the first live publication. This ADR does not claim zero toast without that proof.
- **H2, compatible switch per writer family** (an owner GO), under an Events authority marker with the same fencing pattern as the other domain markers (its states are the delivery card's design). The invariants: admission of an Event is one-way per identity (as ADR 0230 decision 3); a legacy writer family stops admitting new legacy objects only after a deployed-version proof for every affected writer family and no in-flight old instance; **lifecycle mutations of a legacy object that is not yet replaced stay legal** (`enrichRecentRemovalRatings`, the Discovery report replacing a notice) until their D1 replacement is verified.
- **H3, final reconciliation.** After the switch a drain re-lists `events/items/` beyond the stored high-water key and for every object whose etag changed since its import, imports new objects (`origin = 'archive'`, even though they arrive late) and applies a decision 4 mutation to changed ones. **Parity** is checked as count, id set, frozen-content digest and order against the R2 listing and recorded as evidence. Then the legacy reader is turned off and the physical evidence snapshot is frozen. Cleanup and deletion are **not** part of this work.
- **Rollback.** Import is additive and idempotent and R2 is untouched, so before the switch rolling back loses nothing. After the switch new Events exist only in D1: a return to legacy writers would fork the journal and is not a rollback; a forward fix or the recovery of decision 9 applies. Code rollback is not data rollback.
- **Not done:** the present split is **not** activated in order to migrate it later ([ADR 0237](0237-d1-native-target-architecture.md), INV-11).

### 9. Recovery (owner direction R1)

The recovery baseline of Events is the **common D1 baseline**: [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), 30 days on Workers Paid, any minute, always on. This ADR adds **no Events-specific backup or export writer, no Scheduled Task and no permanent R2 copy of new Events.** What that does and does not provide:
- The 30 days is a window in which the database can return to a state **before** an incident; it is not the age of an Event. A year-old Event deleted yesterday is recoverable by a whole-database restore; corruption that began more than 30 days ago may have no earlier point to return to.
- A restore is **destructive and whole-database**: it overwrites the database in place, cancels in-flight queries and returns a bookmark that undoes it. There is **no isolated per-domain or per-Event restore**.
- The legacy R2 copy from decision 8 is a historical snapshot up to the freeze. It covers neither Events published after the freeze nor later mutations, and it is **not a backup** of new Events.
- Wider disaster recovery, if needed, is a separate cross-domain scope.

### 10. Retirement and compatibility

| Artifact | Disposition | Exit condition |
| --- | --- | --- |
| `events/pub/*` | never populated; not written by the new contract | the family is retired with the dual-key validator |
| 0057 `event_publication` and the three `pub_mode` columns | inert; reshaped by a new migration (no number is reserved here) or replaced; the table is empty | the migration card; no data to preserve |
| `EVENTS_PUBLICATION` and the Discovery hour-interval grammar | replaced by the Events authority marker and per-family switch | removed after the switch, with an owner flag disposition |
| `events/items/*` | historical evidence; no new legacy admissions after the switch | decision 8, H3 |
| the legacy `GET /api/events` R2 list, the merged two-stream cursor, `events/bootstrap.json` | compatible stage only | removed after H3 parity and the reader switch |
| `linkLegacyRemovalRefs`, the R2 scan of `enrichRecentRemovalRatings` | read the archive through `legacy_key` or the D1 mutation path | replaced when the D1 reader is verified for old references; the removal queue itself is not rewritten and keeps accepting both key forms |
| Discovery fault ledgers `discovery-report-faults{,-v2,-v3}.json` | kept for rollback compatibility | retired after the D1 close path and the rollback window |
| per-carrier outboxes and ack columns (`canonical_producer_outcome`, `letterboxd_slot_event`, `prediction_event_outbox`, `catalog_enrichment_tick`) | **retained**; facts never retire; only the ack part is a candidate | a verified replacement per type (decision 2) |

### 11. Downstream: ADR 0233 and AIR-737

[ADR 0233](0233-catalog-enrichment-episode-report.md)'s product semantics and independent failure boundary (a confirmed cutoff, once per episode transition, an honest unknown final, no idle flood, Monitor independence) **remain**. The detailed episode model, whether a separate immutable report carrier is needed at all, and any amendment of ADR 0233 are a downstream design **after** this contract. [PR #1228](https://github.com/vladimino/iptv-watchlist/pull/1228) is not merged and is not changed by this ADR.

### 12. What this ADR supersedes in ADR 0230 (on acceptance)

| ADR 0230 decision | Disposition |
| --- | --- |
| 1 (D1 owns the fact, R2 owns payload, stable key and references) | **superseded**: D1 owns the whole Event; the reference is the Event `id` |
| 2 (R2 put at `events/pub/<id>.json`, then index row) | **superseded**: one D1 batch; no R2 payload |
| 3 (per-type `pub` mode carrier, reference stability, reference consumers) | **superseded** by decisions 2, 3 and 8; the compatible-stage rules (a deployed-version proof for every writer family, one-way per identity) are **retained** |
| 4 (clock policy, total order, merged read) | clock policy and total order **retained**; the merged two-stream read is **compatible stage only**; the cursor becomes decision 6 |
| 5 (admission matrix) | **superseded** by the decision 5 matrix; the `started` rule (new chronology only under `d1` authority) is **retained** |
| 6 (replacement at the stable key by etag CAS) | **superseded** by decision 4 (`rev` CAS on the row) |
| 7 (toast catch-up by `seq`) | **retained**, narrowed to live rows (decision 6) |
| 8 (D1 unavailable is an explicit error, never a legacy fallback) | **retained** |
| 9 (compatible rollback) | **superseded** by decision 8 rollback and decision 9 |
| 10 (not decided; no production authority) | **retained** |

[ADR 0118](0118-discovery-report-failure-notice.md) and [ADR 0209](0209-discovery-report-fault-ledger-in-two-objects.md) are qualified for the D1 path only (decision 5, `discovery`); [ADR 0208](0208-producer-outcome-events-delivery-store.md) decision D5 (the key derived from `id` and `at`) is superseded for new Events by the `id` reference. None is rewritten.

### 13. Not decided and not authorized

The migration number and DDL, the Events authority marker's states, index choices, the flag or marker names, the history inventory, the import, the switch, any activation, the producer cadence, the `fitPayload` semantics, the episode model, any registration of downstream cards and any change to AIR-720, AIR-735, AIR-737, AIR-738 or AIR-739 are **not** decided here. No production write, migration, flag, run or Scheduled Task is authorized by this record.

## Alternatives considered

- **Keep the ADR 0230 split (D1 index, R2 payload).** Rejected as a target by INV-11 and the evidence: it keeps the orphan window, the mode carrier per type, the two-stream cursor and CAS-at-a-key mutation, and no demonstrated size, streaming or recovery need for R2 exists. It stays the *compatible stage* until the switch.
- **A universal outbox or acknowledgement for every Event.** Rejected: where the witness is a D1 row, the Event insert and the marker flip are one batch; where it is not, the existing witness plus an idempotent publication is enough; a universal table is a second scheduler and repeats the transport state the audit identified.
- **"Owed" derived by an anti-join over history.** Rejected: it is a history scan (the AIR-737 measurement), and an absent Event is not necessarily owed (superseded, quarantined and skipped outcomes are never visible).
- **C1: a frozen R2 archive with a long-term read adapter.** Not chosen by the owner: the runtime keeps an R2 dependency, a two-stream cursor and R2 mutation for old rows, so the retirement is incomplete. Retained as the compatible stage only.
- **R-2 and R-3 (a permanent R2 export or a periodic Events export).** Not chosen by the owner: R-3 adds a writer or Task; wider recovery is a cross-domain scope.
- **Publishing the Producer outcome inside the terminal batch now.** Not decided: a budget and visible-cadence decision (decision 5).
- **Import with `seq` above the watermark and an unconditional baseline claim.** Rejected: an open session would announce history; the exclusion is by `origin` with a client proof.

## Consequences

- **Removed:** the R2→index window and orphan payloads, the `pub_mode` carriers and the per-type mode, the two-stream merged cursor and its legacy list, the reference-before-payload key, CAS at a stable key, the Discovery R2 fault ledgers (after proof) and the runtime R2 dependency of the archive.
- **Kept on purpose:** the independent domain facts and terminal dispositions, the indexed pending markers where an effect is independent, the ADR 0233 failure boundary, the existing `fitPayload` loss and the Producer cadence.
- **New complexity:** the closed mutation table with `rev`; the `origin` filter for `head.seq` and `?after`; a one-time import with parity and a final drain; the per-type mapping of every stored legacy shape.
- **Costs and risks:** history size, D1 capacity, duration and memory of the import are unknown; a client that is open during the import needs a fixture proof; recovery is whole-database and bounded by 30 days (decision 9); the D1 batch atomicity relied on here is demonstrated in SQLite and by existing repository use, not by a D1 fault test. A restore of the database also restores Events, and restoring only Events is not possible.

## Recovery and migration boundary

Reversible: this ADR (docs only), the inert contract delivery (additive code; a reshape migration is forward-only and its table is empty), the import before the switch (additive, idempotent, R2 untouched). **Irreversible or one-way:** the first live Event admitted in D1 under the switch; after it a return to legacy writers would fork the journal. Separate owner approvals: the inventory brief, each L3 (schema apply, import, the switch per writer family, final drain, flag disposition) and any extended disaster recovery. An ADR never authorizes an operation; code rollback does not roll back D1 data, authority markers, secrets or schedules.

## Evidence

- **Original decision:** not decided; owner direction C2 and R1 on [AIR-774](https://trello.com/c/fqK6N0Nr#comment-6b13db3ac48a9c0a34ad84a1).
- **Implementation:** none.
- **Dated verification:** [offline probes, 5 Dec 2026](../evidence/architecture/air-774-events-d1-native-probe-2026-12-05.md): `ON CONFLICT DO NOTHING` consumes `seq`, the trigger and `WHERE NOT EXISTS` do not, an atomic parent plus child batch, query plans, worst-case row size; D1 limits and Time Travel read from the provider documentation. No D1 run, no production read.
- **Uncertainty (named gates):** the number, size and type mix of `events/items/`; real watchlist and Discovery payload sizes; D1 capacity, duration and memory of the import; the live Discovery authority and the store behind the EPG run record; whether the mark write and the Event insert can share a batch for `started`; whether `mergeRemovalEvent` changes fields beyond the rating; the Producer cadence requirement; behaviour of open browser sessions during import (a client fixture); the D1 behaviour of a large parent-plus-children batch.

## Follow-ups

Proposed atomic delivery outcomes, **not registered** and not ordered by a native dependency until a separate roadmap reconciliation. Reuse: [AIR-719](https://trello.com/c/ig75hudd) (0057 applied, empty) and [AIR-736](https://trello.com/c/H18VuOQX) (the reader-first change) are delivered inputs and are not redone.

1. **Event schema and shared publisher, inert.** The reshape migration, the guarded insert, the exact-replay and conflict contract, the child rows, the `rev` mutation, scratch-plan tests on the real migrations. Prerequisite: this ADR accepted.
2. **Reader contract, inert.** The `(published_at, seq)` keyset cursor, `head.seq` and `?after` over live rows, the child reads, title by the canonical resolver. Prerequisite: 1. Compatible with the existing merged reader.
3. **Per-type visibility adapters**, independent slices that share no ordering among themselves: the slot close and `started` (a, b); the Producer, the prediction outbox, `taste_profile`, `catalog_posters`, EPG and watchlist, Discovery (b). Prerequisite: 1. Each keeps its carrier until a replacement is proven.
4. **Reference and mutation compatibility.** Resolution by `id` and `legacy_key` for the removal queue and readers, and the D1 mutation path for rating enrichment and the Discovery replacement. Prerequisite: 1.
5. **History inventory (read-only, owner-agreed brief), then the import tool with parity and the client fixture (inert), then the L3 import GO.** Prerequisites: 1, 2, 4 and the inventory result.
6. **Switch per writer family and final drain (L3, owner GO), then the legacy reader off.** Prerequisites: 3, 5 and a deployed-version proof for every affected writer family.
7. **Retirement slices** after proof: the R2 readers, the fault ledgers, the flag and the ack columns.
8. **Episode redesign** (ADR 0233 downstream) after 1. [AIR-737](https://trello.com/c/mByDjKR4) and [AIR-738](https://trello.com/c/Dcbdlf40) are not closed by this ADR.

Disposition proposals for the existing cards (recommendations for the Coordinator and the owner; no status or dependency is changed by this PR): [AIR-720](https://trello.com/c/yO6f8omz) (activation of the ADR 0230 chronology) is **re-scoped or rejected with a linked successor**, because activating the R2-plus-index split is not wanted ahead of the import; [AIR-735](https://trello.com/c/OoPAwCfl) (Done, inert carrier schema for the original episode design) and [AIR-739](https://trello.com/c/xx13311j) (episode activation) are re-examined after outcome 8; [AIR-737](https://trello.com/c/mByDjKR4) stays unmerged and [AIR-738](https://trello.com/c/Dcbdlf40) stays held until then.
