# ADR 0233: A Catalog Enrichment user event is one logical busy episode, not one technical tick

**Status:** Proposed
**Original decision date:** not yet accepted (direction A only; Choice R below is open)
**Recorded at:** 2026-11-29
**Approval source:** direction A recorded by the Coordinator on [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3) («утверждаю A», 2026-11-29). That comment is not acceptance of this record. Choice R has no owner selection. Final disposition is a later Controller PR comment naming this ADR, direction A and the selected side of Choice R.
**Related work:** [AIR-733](https://trello.com/c/CZIW9tkV). Does not change [AIR-716](https://trello.com/c/Y5KMzQrh) or [AIR-717](https://trello.com/c/JRtR6S4o). Number 0232 belongs to the earlier open PR for AIR-697 and is not used here.
**Supersedes:** None. When accepted, qualifies the user-visible half of [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and the `catalog_enrichment` row of [ADR 0230](0230-events-publication-index-in-d1.md) decision 5. Those records stay Accepted.
**Superseded by:** None

## Context

The deployed code publishes one `catalog_enrichment` event per terminal `catalog_enrichment_tick` (`tickEvent`, `deliverTicks`). A handover, a yield, a retry and an empty idle are the same notification as a real stop. On 29 Nov 2026, 22:35–22:46 Europe/Madrid, the journal showed six cards (five `handover`, one `idle`) with `units` 4, 25, 28, 11, 26 and 10. Their visible sum is 104. The 22:35 card had `failedStatements` 352 and `errors` 0. That sum is not proof the outbox held exactly those rows.

The tick insert and the terminal update are best-effort. `films` on a tick is film steps, not distinct Films. The workflow writes a park or retire intent and then re-checks `hasRunnable`; `settle` can fail, so that pair is not an atomic end. `lease_held` means another owner may be writing. `handover_failed` and `lease_lost` can be resumed by `reconcile`. The Monitor already treats a parked or handed-over run as healthy and alerts an abandoned run from the record and the lease.

The owner accepted direction A and rejected a clock bucket. This record is the contract for that direction. It does not implement it. Choice R is still open, so this record is not ready for final disposition.

## Decision

One busy episode is the unit of user-visible reporting. Routine handover, step continuation, `generation_moved`, `yield`, `error_backoff` that the workflow resumes, a park or retire that `hasRunnable` cancels, and an empty idle or park publish nothing. Per-tick rows, budgets, fairness, cooldown and the autopilot stay. Delivery never blocks a run. No hourly job and no UI mute.

### Admission, before effects

An attempt is admitted by a compare-and-swap on the run record that allocates the next `attemptSeq` for the open episode, and that cas happens before the attempt's effects. The same `attemptSeq` is not allocated twice: a retry of the same run id that finds the seq already stored continues that attempt. A crash before the cas admits nothing and must not have committed effects. A crash after the cas and after committed effects, with no terminal counts, is a member with a gap.

The tick outbox remains best-effort and is not the membership list. Membership is the inclusive range of `attemptSeq` from the episode's open seq to its close seq on the run record. A member whose terminal counts are missing, or whose counters are not known whole numbers, is a gap for those fields.

If the reporting write cannot be made, the effect batch still commits. The episode's coverage stays `unknown`. It is not marked complete, and the attempt is not given a legacy user-event identity to compensate.

One open episode is a partial unique index on the episode row (`state = open`). A second open insert fails and joins the open row. Close is a compare-and-swap of that row from `open` to `closed`, and it is allowed only when the cas reads a run record that already shows the boundary below: parked or retired, no successor, `hasRunnable` false, drainer lease not live. A failed `settle` does not present that record, so the close is refused and a later reconcile retries it. A causal wake that finds runnable work clears a pending close and keeps the episode open.

### What closes the episode

The episode closes only on a confirmed boundary, not because an instance function returned:

1. **Quiescence.** The run record shows park or retire, `hasRunnable` is false, no successor is recorded, and the drainer lease is not live. A later wake that commits work opens a new episode.
2. **Control stop.** The control is `paused` or not active, and the run record has retired for that reason. While the control stays there, empty reads do not open another episode.

`lease_held` does not close. `handover_failed` and `lease_lost` do not close while `reconcile` can still resume an owner. A sustained abandonment with runnable work stays an open episode; the existing Monitor abandoned-run fact is the alert. The autopilot is unchanged.

An empty episode (no committed units and no warning or error class, coverage known) publishes nothing.

### Completeness of the final report

The final report is always owed when an episode that published, or that has committed units or a warning or error class, reaches a confirmed close. It is immutable. It is not replaced.

- A gap makes `units`, `filmSteps`, `errors`, `failedStatements` and `bySource` unknown. A partial sum is not the total. Unknown is not zero, so it neither raises nor clears a class.
- With no gap, `units` is the sum of committed units and `filmSteps` is the sum of per-tick `films`. There is no `films` field on an episode report. `filmSteps` is not a count of distinct Films.
- `failedStatements` and `errors` stay separate. The 104 figure is the illustration of six visible cards, not a measured outbox total.

Cumulative counters describe the episode. They are not a current incident flag. A class is a transition (below), not the result of subtracting two sums.

### Choice R, open: how a meaningful transition is shown

A meaningful transition is the first time a class becomes true, or a recovery (the class is no longer true at a later confirmed observation). Classes are `sql_warning` (known `failedStatements` > 0), `enrichment_error` (known `errors` > 0) and `control_stop`. Repeating the same class on later ticks publishes nothing. The final report is still owed either way.

The 29 Nov shape, told as a contract example: the first tick has 4 units and a SQL warning; later ticks add 100 units and the warning counters stay positive; the episode then quiesces.

- **R-T, distinct immutable events (executor recommendation).** The warning is its own id, frozen at that observation, with the counters known then (or unknown if that member is a gap). The final report is a second id, `report: final`, with the cumulative totals (104 units only if every member is known) and the warning still recorded because the cumulative counter did not go to zero. Each id toasts once under the current AIR-707 rule. A later error, and a recovery, are further ids, so each is announced. Nothing is replaced, so [ADR 0230](0230-events-publication-index-in-d1.md) decision 6 is not used for these reports.
- **R-J, one id, versioned replacement, journal only after the first toast.** The same episode id is replaced in order. Each owed revision is stored on the report row before the put. Delivery of revision N is complete only when the payload read back is that revision and, in new mode, the index row is read back. A stale writer loses the compare-and-swap. The first publication toasts; a replacement does not ([ADR 0230](0230-events-publication-index-in-d1.md) decision 6 keeps the first visible time; AIR-707 dedups by id). In the example the 4-unit warning toasts and the 104-unit final updates the card without a second toast. A later error or a recovery on that same id also does not toast.

R-J hides a later error and a recovery from the toast. That is a product choice, not a default. This record does not select R-T or R-J. Final disposition waits for that selection.

### Payload the renderer must accept

Episode reports add `report` (`transition` or `final`), optional `transition` (`sql_warning`, `enrichment_error`, `recovery`, `control_stop`), and `counts.filmSteps`. A count is a whole number or JSON `null` (unknown). Legacy stored events have no `report` and keep `counts.films`; the renderer keeps today's card for those. An episode report with `report: final` uses the existing badge table on `errors` and `failedStatements`. A transition uses a warning or error badge for those two classes, and a neutral line for `recovery` that names the class that cleared. Unknown stays «неизвестно», never 0.

### Publication, both modes

The report row is inserted when the report becomes owed, and `pub_mode` is frozen on that insert, before any put. It is not recomputed. Null mode is legacy for identities that already had no mode; a new episode report takes the mode the shared publication rules give a new identity at its creation.

- **New mode.** The shared function of [ADR 0230](0230-events-publication-index-in-d1.md) decision 2: payload at `events/pub/<id>.json`, then the index insert, then a read-back of the row. Only that read-back is publication. The payload `at` is the occurrence time. The API `at` is `published_at`. An object already present at the key is not publication.
- **Legacy mode.** The key is the existing `events/items/` layout from the occurrence time frozen on the row, not from the clock at retry. A retry uses that frozen key. Finding the object is delivery only for legacy mode.

A crash after the put and before the index insert leaves the report owed. The same row retries. AIR-716 is not extended: it keeps the shared writer and the tick column. Episode rows are the publication identity for this type once this record is implemented. Tick rows admitted below are not.

### Who still emits a per-tick event

`emission` is frozen on the tick row at its insert.

- Rows already stored, and an in-flight invocation that does not know episodes, keep `emission` null. Null means the identity is already owed as a tick event. Those deliveries complete. They are not rewritten.
- After the episode-admission gate, every new tick insert sets `emission` to `member`. A `member` tick is never a user event, including an empty or technical tick. It is not left null.

The gate is a separate owner step from this record and from the ADR 0230 activation flag. Before the gate, production stays one event per terminal tick.

### Rollback

After the first `member` tick or the first episode report row, a binary that publishes every terminal tick is unsupported: it would emit member ticks and leave owed episode reports unfinished. A supported rollback is a producer, reader and drainer that still honour `emission` and finish owed episode reports. Turning the gate off stops new episode admissions only. Rows already admitted keep their frozen eligibility.

## Alternatives considered

- **Clock aggregate.** Rejected by the owner on 29 Nov 2026.
- **Client mute of tick events.** Rejected on the card.
- **Sum the tick rows that happen to exist.** Rejected. The terminal write is best-effort.
- **Close when the instance returns `lease_held`, `handover_failed` or `lease_lost`.** Rejected here. Those returns are not a confirmed end, and reconcile may resume.
- **R-J as a silent default.** Not selected. See Choice R.

## Consequences

A handover chain becomes one final report, plus the transition events Choice R allows. A long drain stays out of the journal until a transition or the close; the Monitor stays the liveness surface. A gap makes the totals unknown. The implementation needs the episode row, the attempt sequence on the run record, and the frozen `emission` value. Until that slice is deployed and the gate is on, the deployed topology is unchanged.

## Recovery and migration boundary

This pull request is documentation. It applies no migration and writes nothing in production. The migration file, the gate and the implementation are later slices, each with its own authorization. Code rollback does not delete journal objects.

## Evidence

- **Original decision:** direction A, [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3). Choice R: not selected. Final disposition: not recorded.
- **Implementation:** not started.
- **Dated verification:** not recorded. The later offline fixture covers the six-card illustration, a missing tick insert, a crash after a committed effect, a missing terminal, a replayed run id, unknown counters, a failed `settle`, `lease_held` leaving the episode open, `handover_failed` resumed by reconcile, a `member` tick that must not publish, an already-owed null-emission tick that still publishes, a lost put before the index read-back, and both sides of Choice R.
- **Uncertainty:** the six cards are a journal read, not an outbox census.

## Follow-ups

The owner selects Choice R before final disposition. Implementation, migration and the admission gate stay separate from [AIR-716](https://trello.com/c/Y5KMzQrh) and [AIR-717](https://trello.com/c/JRtR6S4o).
