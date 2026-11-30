# ADR 0233: A Catalog Enrichment user event is one logical busy episode, not one technical tick

**Status:** Proposed
**Original decision date:** not yet accepted (direction A and Choice R-T are selected; this text is not accepted)
**Recorded at:** 2026-11-29
**Approval source:** direction A, [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3). Choice R-T, [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0cb89e4a17d2c12fb9a268) and [PR #1167](https://github.com/vladimino/iptv-watchlist/pull/1167#issuecomment-7264701762). Neither accepts this text. Final disposition is a later Controller PR comment naming ADR 0233.
**Related work:** [AIR-733](https://trello.com/c/CZIW9tkV). Does not change [AIR-716](https://trello.com/c/Y5KMzQrh) or [AIR-717](https://trello.com/c/JRtR6S4o). Number 0232 is the earlier AIR-697 proposal.
**Supersedes:** None. When accepted, qualifies the user-visible half of [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and the `catalog_enrichment` row of [ADR 0230](0230-events-publication-index-in-d1.md) decision 5. Those records stay Accepted.
**Superseded by:** None

## Context

The deployed code publishes one `catalog_enrichment` event per terminal tick. The tick insert and the terminal update are best-effort and are not part of the batch that commits a Film or Person effect. `acquireLease` (`src/catalog-enrichment-store.js`) upserts the one `projection_run` lease row and then reads it back. A matching `lease_id` counts as acquired even when that upsert changed no row, because `leaseId` is `lease-` plus the drain `runId` and is reused. The run record is one JSON object. The workflow writes `parked` or `retired` before it rechecks `hasRunnable`. `yield` and `error_backoff` use that same `parked` phase. A kick to a parked instance sends a workflow event and does not edit the record. `hasRunnable` does not see work that is only deferred. The Monitor's catalog issues are an abandoned run, no progress, an upstream source, owner attention and stuck repair. A SQL counter and a deferred Film error are not those issues.

On 29 Nov 2026, 22:35–22:46 Europe/Madrid, the journal showed six cards, `units` 4, 25, 28, 11, 26 and 10. The 22:35 card had `failedStatements` 352 and `errors` 0. That sum is the sum of the visible cards, not an outbox census.

The owner selected direction A and Choice R-T. R-J is rejected. This record is the contract. It does not implement it.

## Decision

A user-visible episode event is one immutable warning transition, one immutable error transition, or one immutable final report. Routine handover, step continuation, `generation_moved`, a resumed hold, and a proven-empty interval publish nothing. Per-tick diagnostics, budgets, fairness, cooldown and the autopilot stay. No hourly job, no UI mute, and no new scheduler. Reporting never joins the canonical effect batch.

### The generation interval

`attempt_gen` is a monotonic integer on the existing lease row. It advances only in the lease-acquire update that actually takes a free lease (`lease_id` null or expired), in that same statement, and the statement returns the new value. A read-back that merely finds our reused `lease_id`, with no returned increment, is the same incarnation. It does not allocate a generation and it does not fill an earlier gap. Effects still proceed whenever the lease is held. A lost reply is settled by reading the row. If the generation moved and this attempt did not observe the returned value, it does not guess one and does not write a note for it. The next close treats that generation as a missing note.

The gate records `reporting_baseline_gen` on that same row, equal to `attempt_gen` at activation. `last_closed_gen` starts there. Both survive when every note fails. The owed interval at a boundary is every generation after `last_closed_gen` and through the high-water read in the close batch. Its id is `ceep-<last_closed_gen+1>-<high-water>`. No open row is required beforehand. If the first note and the first episode insert both fail, the next close still derives that id from the two integers and still owes the final. A retry finds the same id.

### Notes

A note is best-effort in the drain's existing `finally`, keyed by the `attempt_gen` this attempt observed. It is not in the effect batch. It may be written before any episode row exists. A complete note has whole-number counters and `partial` false. A throw after a committed effect, or any attempt that cannot claim its counters include every effect it committed, stores `partial` true or stores nothing. Both are gaps for the totals.

A known positive `failedStatements` or `errors` on a partial note is still an observation. It owes that class's one transition. It does not make the cumulative total known.

The note is write-once for that generation. A later incarnation does not update it. A zero-row update does not abort the drain.

### Close

Close is one batch on the existing reconcile paths (inactive, and nothing runnable), before they return. It does not scan the queue.

The batch reads `attempt_gen` and `last_closed_gen`. It inserts the episode row for `ceep-<last_closed_gen+1>-<high-water>` if that id is absent, then sets `last_closed_gen` to the high-water only when the boundary below matches, and inserts the final for that id if the interval is not proven empty. If the generation moved between the read and the update, the update matches nothing and inserts nothing. A lost reply is settled by reading `last_closed_gen` and the deterministic id. A second final is not created.

**Quiescence** is not the phase `parked`. The workflow sets `boundary=quiescence` on the run record only after the recheck found nothing runnable, together with the record revision and the `attempt_gen` it observed. The intent written before that recheck does not set it. A hold (`yield`, `error_backoff`) does not set it. A kick that does not edit the record leaves it unset. Close asserts that witness, that revision, that generation, and a lease that is not live. A newer acquire belongs to the next interval. It cannot close the previous one, and it cannot turn the unconfirmed intent into a close.

**Control stop** does not use that witness. The control is paused or inactive, and no lease is live. The interval still closes, including when work remains queued. The final says stopped. The remaining work is a later interval, after the control is active again.

`lease_held`, `handover_failed` and `lease_lost` do not close an interval.

The final's totals are known only when every generation in the interval has a complete note. Otherwise `units`, `filmSteps`, `errors`, `failedStatements` and `bySource` are unknown. Unknown is not zero. With every note complete, `units` is the sum of committed units and `filmSteps` is the sum of per-tick `films`. There is no `films` field. `filmSteps` is not a count of distinct Films. The two counters stay separate. Empty means every note is complete, the three sums are zero, and no transition was owed. That interval publishes nothing.

The final id is `<episode id>-final`. The visible 104 is an illustration, not a measured total.

### Transitions, and what recovery is not

R-T's journal events are the warning, the error and the final. Each class opens once per interval, id `ceep-<episode>-sql_warning-1` or `ceep-<episode>-enrichment_error-1`, from the first note that shows that counter above zero, including a partial note. Replay uses the same id.

The transition row is owed by that note. Reconcile inserts it if the note exists and the row does not, then delivers it. A crash between the note and the publication does not drop it and does not create a second id.

A park, a later zero counter, and a deferred Film do not emit a recovery. The Monitor already notifies recovery of its own issues (abandoned run, no progress, upstream source, owner attention, stuck repair) on its own path. Those issues are not `sql_warning` or `enrichment_error`, and they can outlive an interval. This record does not mint a journal recovery for them and does not pair a historical counter with an issue key. One path per incident: the journal carries the episode's warning, error and final; the Monitor keeps the notifications it already owns.

The final keeps a known historical sum. A positive observation on a partial note is named as an observation when the total is unknown. The final badge uses the cumulative counters when they are known, and no badge when they are not. A transition badge is warning or error.

Examples:

- Every note insert fails after generation N was taken, then the confirmed boundary is reached. The final for `ceep-N-N` is still owed, with unknown totals.
- The run record is `parked` for a yield, or the park intent is not yet rechecked. No close.
- A Film fails, `errors` becomes 1, and the run later parks because nothing is runnable. One error transition if the note was stored. The final still shows that error when the note is complete. No journal recovery. The Monitor, if it opens its own issue, recovers that issue itself.
- The 22:35 note has `failedStatements` 352 and later notes have 0. One warning transition. The final includes 352. No recovery event.

### Payload and publication

Report rows are `catalog_enrichment_episode_report`, one per owed id. `pub_mode` is frozen on that insert, before any put.

- **New mode.** The shared function of [ADR 0230](0230-events-publication-index-in-d1.md) decision 2: payload at `events/pub/<id>.json`, then the index insert, then a read-back. Only the read-back is publication. Payload `at` is the occurrence time. The API `at` is `published_at`. An object already stored at the key is not publication.
- **Legacy mode.** The key uses the occurrence time frozen on the report row. A retry does not read the clock again.

A put without the index read-back stays owed. AIR-716 is not extended.

The payload adds `report` (`transition` or `final`), optional `transition` (`sql_warning` or `enrichment_error`) and `counts.filmSteps` (a whole number or `null`). A partial observation uses `observation` rather than a total. Legacy stored events have no `report` and keep `counts.films`.

### Who still emits a per-tick event

`emission` is frozen on the tick row at insert. Null means code that does not know episodes, including an invocation already running. That identity stays owed.

The gate turns on only when no pre-gate invocation is live. Until that proof, new code does not advance the reporting baseline and does not treat a quiet lease row as a complete interval. After the gate, every new tick insert sets `emission=member`. A `member` tick is never a user event.

### Rollback

After the first `member` tick, the first moved `last_closed_gen`, or the first episode report, a binary that publishes every terminal tick is unsupported. Supported rollback still honours `emission`, closes an interval that has reached a confirmed boundary or a control stop, and finishes owed reports. Turning the gate off stops new admissions only.

## Alternatives considered

- **A note inside the effect batch.** Rejected. A reporting defect would roll the effect back.
- **An open episode row as the only way to learn that work happened.** Rejected in this revision. If that insert fails, the unknown final disappears. The lease generation is the witness.
- **A journal recovery derived from a park or from a Monitor issue.** Rejected in this revision. The Monitor already notifies its own issues. A counter is not one of those issues.
- **Clock aggregate, client mute, and R-J.** Rejected with direction A and R-T.

## Consequences

A lost note still produces a final, with unknown totals, because the generation moved. A hold and an unconfirmed park do not close the interval. Warning and error remain journal events. Recovery of a Monitor issue is not a second copy in the journal. Until the gate is on, the deployed path is unchanged.

## Recovery and migration boundary

This pull request is documentation. The generation column, the baseline, the note and report tables, the `emission` value, the boundary field and the gate are later slices. Each migration apply and the gate are their own authorization. This record authorizes none of them. Code rollback does not delete journal objects.

## Evidence

- **Original decision:** direction A and R-T, links above. Final disposition of this text: not recorded.
- **Implementation:** not started.
- **Dated verification:** not recorded. The later fixture covers every note missing, a park intent that the recheck has not confirmed, a yield that stays parked, a lost acquire reply, a lost close reply, a partial note with a positive `errors`, and no journal event for a Monitor recovery.
- **Uncertainty:** the six cards are a journal read, not an outbox census.

## Follow-ups

Implementation, the migration and the admission gate stay separate from [AIR-716](https://trello.com/c/Y5KMzQrh) and [AIR-717](https://trello.com/c/JRtR6S4o). Acceptance of this record does not authorize them.
