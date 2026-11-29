# ADR 0233: A Catalog Enrichment user event is one logical busy episode, not one technical tick

**Status:** Proposed
**Original decision date:** not yet accepted (direction A and Choice R-T are selected; this text is not accepted)
**Recorded at:** 2026-11-29
**Approval source:** direction A, [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3). Choice R-T, recorded by the Coordinator on [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0cb89e4a17d2c12fb9a268) and on [PR #1167](https://github.com/vladimino/iptv-watchlist/pull/1167#issuecomment-7264701762). Neither comment accepts this record. Final disposition is a later Controller PR comment naming ADR 0233.
**Related work:** [AIR-733](https://trello.com/c/CZIW9tkV). Does not change [AIR-716](https://trello.com/c/Y5KMzQrh) or [AIR-717](https://trello.com/c/JRtR6S4o). Number 0232 is the earlier AIR-697 proposal.
**Supersedes:** None. When accepted, qualifies the user-visible half of [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and the `catalog_enrichment` row of [ADR 0230](0230-events-publication-index-in-d1.md) decision 5. Those records stay Accepted.
**Superseded by:** None

## Context

The deployed code publishes one `catalog_enrichment` event per terminal tick. The tick insert and the terminal update are best-effort and do not share the batch that commits a Film or Person effect. The run record is one JSON object, replaced by kick, handover and settle; it is not the lease and it is not a log. The lease on `projection_run` (`catalog_enrichment`) is the write authority.

On 29 Nov 2026, 22:35–22:46 Europe/Madrid, the journal showed six cards, `units` 4, 25, 28, 11, 26 and 10. The 22:35 card had `failedStatements` 352 and `errors` 0. That sum is the sum of the visible cards, not an outbox census. `films` on a tick is film steps, not distinct Films.

The owner selected direction A and Choice R-T. R-J is rejected. This record is the contract. It does not implement it.

## Decision

A user-visible event is either one immutable transition or one immutable final report of a logical busy episode. Routine handover, step continuation, `generation_moved`, a resumed `yield` or `error_backoff`, a park or retire that still has runnable work, and a proven-empty idle or park publish nothing. Per-tick diagnostics, budgets, fairness, cooldown and the autopilot stay. No hourly job and no UI mute.

### What may fail on its own

Effects already require D1. The episode member row is one more statement in the same leased D1 batch as the attempt's first canonical effect. If that statement fails, the batch fails and the effect does not commit. That is the same D1 dependency the effect already has, not a second store and not a reason to skip the effect while pretending the report is complete.

These writes stay outside that batch and may fail without undoing the effect: the best-effort tick outbox, the terminal counts on the member, and the journal put. A member with no terminal counts is a durable gap. Nothing backfills it from state rows or from a later attempt.

### Admission

`attempt_id` is the drain `runId` (instance id and round), not a field of the overwritten run record. The first leased effect batch inserts `catalog_enrichment_episode_member(attempt_id PRIMARY KEY, episode_id, lease_id, counts_json NULL)` with `ON CONFLICT DO NOTHING`, and in the same batch attaches it to the one open episode or opens one. The episode row holds `admit_seq`, incremented in that same batch. A lost reply is settled by reading the member. A retry of the same `runId` finds the same primary key.

A crash before that batch commits has no effect and no member. A crash after it commits, with `counts_json` still null, is a gap.

Terminal counts are written once: `UPDATE ... SET counts_json=? WHERE attempt_id=? AND lease_id=? AND counts_json IS NULL`. Only the lease that admitted the member may write them. A replay that did no new work, or a later lease, does not overwrite them and does not store zeros in their place. A null therefore stays null. Coverage cannot become "known" afterwards.

The tick outbox is not membership. The run record is not membership.

### Close

Close is one D1 batch, not a `hasRunnable` read taken earlier. It updates the episode from `open` to `closed` only when all of the following are true in that batch:

- the episode revision and `admit_seq` still equal the values the batch read, so an admission that landed after the read changes `admit_seq` and the close matches nothing;
- the runnable predicate is false in the same batch (a kick that only sends a workflow event does not hide runnable rows);
- the run record shows park or retire, or the control is paused or inactive, and it names no successor;
- the drainer lease is not live.

The same batch inserts the owed final report with `ON CONFLICT DO NOTHING`. A lost reply is settled by reading the closed episode and that report row. A second final is not created.

Work still runnable at that statement stays in the open episode: the close does not commit, and the next effect joins the same episode. Work that becomes runnable after the close commits opens a new episode, because the partial unique index no longer has an open row. A member insert whose `admit_seq` update matches nothing does not attach to the closed episode; it opens the next one. An attempt is never in both and never in neither once its effect batch has committed.

`lease_held`, `handover_failed` and `lease_lost` do not close the episode. Reconcile may still resume an owner. The Monitor remains the alert for an abandoned run.

`reconcile` already returns immediately when the control is inactive and when nothing is runnable, after a best-effort `deliverTicks`. The implementation adds the close batch and the delivery of owed episode reports to those two paths, before the return. It does not add a scheduler. Delivery stays retryable and never blocks a drain.

### Empty, unknown, final

Empty means every member has known counts and the sums of `units`, `errors` and `failedStatements` are zero, and no transition was owed. That episode publishes nothing, including on a control stop. A second close does not publish an empty report.

A member with null counts is not empty. The final report is owed and the affected totals are unknown. Unknown is not zero. A later attempt cannot fill the gap.

The final id is `ceep-<episode>-final`. It is immutable. Its totals are the write-once counts of every member. A gap makes `units`, `filmSteps`, `errors`, `failedStatements` and `bySource` unknown. With no gap, `units` is the sum of committed units and `filmSteps` is the sum of per-tick `films`. There is no `films` field. `filmSteps` is not a count of distinct Films. `failedStatements` and `errors` stay separate. The visible 104 is an illustration, not a measured total.

### Transitions (R-T)

An incident is a row of the episode, one per class, not a reading of each tick and not a timer. Classes are `sql_warning` (known `failedStatements` > 0) and `enrichment_error` (known `errors` > 0).

The incident opens when a write-once count first shows that class and the episode has no open incident of that class. The transition id is `ceep-<episode>-<class>-1`. The same id is reused on replay and on a lost reply. Later ticks of the same episode do not open another incident of that class, whether their own counter is positive or zero. A tick that alternates does not publish and does not recover.

Recovery is a different id, `ceep-<episode>-<class>-recovered`, owed in the close batch only when the close is quiescence (not a control stop), the incident is open, and every member's counter for that class is known. The final report still carries the historical sum, so a recovery does not erase the warning from the totals. Unknown does not recover. A control stop does not recover. Recurrence is a new episode, not a second generation inside the one that just closed.

The final badge uses the cumulative counters when they are known (a positive `failedStatements` stays a warning) and no badge when they are unknown. A transition badge is warning or error. A recovery is a neutral line that names the class.

### Payload and publication

Episode reports live in `catalog_enrichment_episode_report`, one row per owed id, separate from the one open episode. The row is inserted when the report is owed. `pub_mode` is frozen on that insert, before any put.

- **New mode.** The shared function of [ADR 0230](0230-events-publication-index-in-d1.md) decision 2: payload at `events/pub/<id>.json`, then the index insert, then a read-back of the row. Only the read-back is publication. Payload `at` is the occurrence time. The API `at` is `published_at`. An object already stored at the key is not publication.
- **Legacy mode.** The key is the existing `events/items/` layout from the occurrence time frozen on the report row. A retry uses that frozen time, not the clock. Finding the object is delivery only in legacy mode.

A put that lands without the index read-back stays owed. AIR-716 is not extended. Tick rows are not the publication identity of an episode report.

The payload adds `report` (`transition` or `final`), optional `transition` (`sql_warning`, `enrichment_error`, `recovery`) and `counts.filmSteps` (a whole number or `null`). Legacy stored events have no `report` and keep `counts.films`. The renderer keeps today's card for those.

### Who still emits a per-tick event

`emission` is frozen on the tick row at insert. Null means the row was admitted by code that does not know episodes, including an invocation already running. That identity stays owed and is delivered as a tick event. It is not rewritten.

The admission gate turns on only when no pre-gate invocation is still live: no live drainer lease and no workflow instance started by the older build. Until that proof, new code does not open an episode and does not treat missing tick rows as complete coverage. After the gate, every new tick insert sets `emission=member`. A `member` tick is never a user event.

### Rollback

After the first `member` tick, the first episode row or the first episode report, a binary that publishes every terminal tick is unsupported. Supported rollback is a producer, reader and drainer that still honour `emission`, close an open episode that has reached a boundary, and finish owed reports. Those drains are a precondition, not a hope that inserted rows will be noticed later. Turning the gate off stops new admissions only. Frozen eligibility does not change.

## Alternatives considered

- **Clock aggregate.** Rejected by the owner with direction A.
- **Client mute.** Rejected on the card.
- **R-J, one id replaced in place.** Rejected by the owner with R-T. A replacement would not toast a later error or a recovery.
- **Sum the tick rows that exist, or store the episode on the run record.** Rejected. The terminal tick write is best-effort, and the run record is overwritten.
- **Treat a zero tick after a positive tick as recovery.** Rejected. It republishes on every alternation. The historical total would also be cleared, which the final report must not do.

## Consequences

The 29 Nov shape, once the members are known, is one warning transition and one final report whose totals include the historical `failedStatements`. A recovery is a third event only when quiescence confirms the class, and the final still shows the historical total. A gap leaves the totals unknown for good. The extra statement sits in the effect batch the drain already runs. Journal delivery stays best-effort. Until the gate is on, the deployed path is unchanged.

## Recovery and migration boundary

This pull request is documentation. The tables, the `emission` value, the reconcile change and the gate are later slices. Each migration apply and the gate are their own authorization. This record authorizes none of them. Code rollback does not delete journal objects.

## Evidence

- **Original decision:** direction A and R-T, links above. Final disposition of this text: not recorded.
- **Implementation:** not started.
- **Dated verification:** not recorded. The later fixture covers a lost effect-batch reply, a null `counts_json` that a replay must not fill, a close racing a new admission, a kick that does not edit the run record, reconcile while inactive and while nothing is runnable, alternating `failedStatements`, a control stop with a proven zero, a `member` tick that must not publish, and a pre-gate invocation still live.
- **Uncertainty:** the six cards are a journal read, not an outbox census.

## Follow-ups

Implementation, the migration and the admission gate stay separate from [AIR-716](https://trello.com/c/Y5KMzQrh) and [AIR-717](https://trello.com/c/JRtR6S4o). Acceptance of this record does not authorize them.
