# ADR 0233: A Catalog Enrichment user event is one logical busy episode, not one technical tick

**Status:** Proposed
**Original decision date:** not yet accepted (direction A and Choice R-T are selected; this text is not accepted)
**Recorded at:** 2026-11-29
**Approval source:** direction A, [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3). Choice R-T, [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0cb89e4a17d2c12fb9a268) and [PR #1167](https://github.com/vladimino/iptv-watchlist/pull/1167#issuecomment-7264701762). Neither accepts this text. Final disposition is a later Controller PR comment naming ADR 0233.
**Related work:** [AIR-733](https://trello.com/c/CZIW9tkV). Does not change [AIR-716](https://trello.com/c/Y5KMzQrh) or [AIR-717](https://trello.com/c/JRtR6S4o). Number 0232 is the earlier AIR-697 proposal.
**Supersedes:** None. When accepted, qualifies the user-visible half of [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and the `catalog_enrichment` row of [ADR 0230](0230-events-publication-index-in-d1.md) decision 5. Those records stay Accepted.
**Superseded by:** None

## Context

The deployed code publishes one `catalog_enrichment` event per terminal tick. The tick insert and the terminal update are best-effort and are not part of the batch that commits a Film or Person effect. `acquireLease` already runs before effects. `leaseId` is `lease-` plus the drain `runId`, and the same id is reused when that run acquires the lease again. The run record is one JSON object, replaced by kick, handover and settle. `hasRunnable` does not see work that is only deferred or cooling down. A `processFilm` failure can increment `errors` and defer the Film before any canonical effect. A throw after a partial commit can leave `counts.units` short of the effects already stored. `reconcile` returns early when the control is inactive and when nothing is runnable.

On 29 Nov 2026, 22:35–22:46 Europe/Madrid, the journal showed six cards, `units` 4, 25, 28, 11, 26 and 10. The 22:35 card had `failedStatements` 352 and `errors` 0. That sum is the sum of the visible cards, not an outbox census.

The owner selected direction A and Choice R-T. R-J is rejected. This record is the contract. It does not implement it.

## Decision

A user-visible event is either one immutable transition or one immutable final report of a logical busy episode. Routine handover, step continuation, `generation_moved`, a resumed `yield` or `error_backoff`, and a proven-empty idle or park publish nothing. Per-tick diagnostics, budgets, fairness, cooldown and the autopilot stay. No hourly job, no UI mute, and no new scheduler.

Reporting never joins the canonical effect batch. A defect in the episode tables cannot roll those effects back. The cost is that a missing note stays unknown. An exact sum is not bought by blocking enrichment. That tradeoff is the contract, not a further owner choice.

### Attempt generation

The existing lease-acquire update also advances `attempt_gen`, a monotonic integer on the same lease row, in the same statement. No second round trip. If that statement fails, there is no lease and there are no effects, which is already true today. `attempt_gen` is the incarnation. The reused `leaseId` is not.

The number is not a log. The notes below are separate and best-effort. A generation with no note is a gap.

### Notes, after the attempt

When the drain reaches its existing `finally`, it best-effort inserts one note for that `attempt_gen`: the counters it actually observed, and `partial` when the attempt threw or otherwise cannot claim that those counters include every effect it committed. The insert does not run inside the effect batch. A failure leaves the generation without a note. A later retry does not invent the missing counters.

The note is written only while the episode it targets is still `open`, and only into a null slot: `INSERT` or `UPDATE ... WHERE attempt_gen=? AND counts_json IS NULL AND episode.state='open'`. A zero-row update is not a failure of the effect and does not abort the drain. A replay with a new `attempt_gen` does not fill an older null and does not attach work to a closed episode. Work acquired after `closed_through_gen` belongs to the next episode.

The note covers attempts that commit nothing. A Film that fails, increments `errors` and is deferred before any canonical write is still that attempt's note, when the `finally` write succeeds. When it does not, the generation is a gap and the final report must not claim `errors` 0.

A non-null note with `partial` true is also a gap. `counts.units` taken from step reports is not proof that a thrown `processFilm` recorded every committed effect.

### Close

Close is one batch. It updates the episode from `open` to `closed` only when the episode is still open and `attempt_gen` still equals the value just read (`closed_through_gen`). The owed final is inserted by a following statement in that batch that reads the row just closed and inserts nothing if the update matched nothing or the report already exists. A zero-row update does not abort the batch and does not create a report. A lost reply is settled by reading the closed row and the report. A second final is not created.

Two boundaries:

- **Quiescence.** The run record already shows the workflow's park or retire after its own `hasRunnable` recheck, no successor is recorded, and the drainer lease is not live. The close batch does not run its own scan of due Films, repair rows and signals. That scan is bounded and can be incomplete; the workflow's existing recheck remains the safety. A kick that finds work cancels the park intent before close, as it does today.
- **Control stop.** The control is paused or inactive. Close runs even if work is still queued. The final says the episode stopped, not that the queue was empty. Remaining work is the next episode after the control is active again. The episode is not left open until the queue drains.

`lease_held`, `handover_failed` and `lease_lost` do not close the episode. Reconcile may still resume an owner.

`reconcile`, on the inactive path and on the nothing-runnable path, runs this close and the delivery of owed episode reports before it returns. It does not add a cron.

The final's totals are frozen from the notes visible in that close batch. A note that arrives after close is not applied. Any generation from the episode's open generation through `closed_through_gen` with no complete note makes `units`, `filmSteps`, `errors`, `failedStatements` and `bySource` unknown. Unknown is not zero. With every note complete, `units` is the sum of committed units and `filmSteps` is the sum of per-tick `films`. There is no `films` field. `filmSteps` is not a count of distinct Films. `failedStatements` and `errors` stay separate.

Empty means every generation in the range has a complete note, the three sums are zero, and no transition was owed. That episode publishes nothing, including on a control stop.

The final id is `ceep-<episode>-final`. It is immutable. The visible 104 is an illustration, not a measured total.

### Transitions (R-T)

An incident is one row on the episode per class. Classes are `sql_warning` (a complete note with `failedStatements` > 0) and `enrichment_error` (a complete note with `errors` > 0). It opens once, when the first such note is stored and the class is not already open. The id is `ceep-<episode>-<class>-1`. Replay and a lost reply use that id. Later notes in the same episode do not open another and do not clear it. A tick whose counter is zero does not publish.

The final report always keeps those historical sums when the notes are complete. A recovery event is not implied by the sums, by a park, or by `hasRunnable` being false.

A recovery id, `ceep-<episode>-<class>-recovered`, is owed only when the existing Monitor recovery for a `catalog_enrichment` issue of that same class fires during the episode. `failedStatements` and a deferred Film error are not such an issue. If the Monitor has no recovery for the class, there is no recovery event. The final still shows the historical counts. R-T does not require a recovery for every episode that warned.

Examples:

- A Film fails, `errors` becomes 1, the Film is deferred, and the run parks because nothing is runnable now. One error transition if this is the first, then a final that still shows `errors` ≥ 1. No recovery.
- The 22:35 note has `failedStatements` 352 and later notes have 0. One `sql_warning` transition. The final includes 352. No recovery.
- The Monitor's existing recovery fires because an upstream source answered or a committed unit ends a no-progress issue that was opened in this episode. One recovery id. The final still includes any historical `failedStatements`.

No new detector, no time threshold, and no per-tick notification. The final badge uses the cumulative counters when they are known, and no badge when they are unknown. A transition badge is warning or error. A Monitor recovery is a neutral line that names the class.

### Payload and publication

Episode reports live in `catalog_enrichment_episode_report`, one row per owed id. The row is inserted when the report is owed. `pub_mode` is frozen on that insert, before any put.

- **New mode.** The shared function of [ADR 0230](0230-events-publication-index-in-d1.md) decision 2: payload at `events/pub/<id>.json`, then the index insert, then a read-back. Only the read-back is publication. Payload `at` is the occurrence time. The API `at` is `published_at`. An object already stored at the key is not publication.
- **Legacy mode.** The key uses the occurrence time frozen on the report row. A retry does not read the clock again. Finding the object is delivery only in legacy mode.

A put without the index read-back stays owed. AIR-716 is not extended.

The payload adds `report` (`transition` or `final`), optional `transition` (`sql_warning`, `enrichment_error`, `recovery`) and `counts.filmSteps` (a whole number or `null`). Legacy stored events have no `report` and keep `counts.films`.

### Who still emits a per-tick event

`emission` is frozen on the tick row at insert. Null means code that does not know episodes, including an invocation already running. That identity stays owed. It is not rewritten.

The gate turns on only when no pre-gate invocation is live: no live drainer lease and no workflow instance started by the older build. Until that proof, new code does not open an episode and does not treat a missing note as a complete quiet period. After the gate, every new tick insert sets `emission=member`. A `member` tick is never a user event. The episode note is the only report of a failure on that attempt, and a missing note stays unknown rather than silent success.

### Rollback

After the first `member` tick, the first episode row or the first episode report, a binary that publishes every terminal tick is unsupported. Supported rollback still honours `emission`, closes an open episode that has reached a boundary, and finishes owed reports. Those drains are a precondition. Turning the gate off stops new admissions only.

## Alternatives considered

- **Put the member row in the effect batch.** Rejected in this revision. A reporting defect would roll back the first canonical effect and trip the existing backoff. Unknown coverage is the accepted substitute.
- **Clock aggregate.** Rejected with direction A.
- **Client mute.** Rejected on the card.
- **R-J, one id replaced in place.** Rejected with R-T.
- **Recovery because the run parked or the next tick's counter is zero.** Rejected in this revision. Deferred work is not visible to `hasRunnable`, and a historical SQL count does not clear.

## Consequences

A reporting failure leaves the totals unknown and does not stop the drain. A deferred Film error remains on the final when its note was written, and does not become a recovery. A pause with work still queued closes the episode instead of leaving it open. Until the gate is on, the deployed path is unchanged.

## Recovery and migration boundary

This pull request is documentation. The `attempt_gen` column, the note and report tables, the `emission` value, the reconcile change and the gate are later slices. Each migration apply and the gate are their own authorization. This record authorizes none of them. Code rollback does not delete journal objects.

## Evidence

- **Original decision:** direction A and R-T, links above. Final disposition of this text: not recorded.
- **Implementation:** not started.
- **Dated verification:** not recorded. The later fixture covers a failed note insert that must not roll back an effect, a generation with no note, a `processFilm` error before any canonical write, a partial note after a throw, a reused `leaseId` with a new `attempt_gen`, a deferred Film then a park, a control stop with work still queued, and a Monitor recovery that is the only recovery event.
- **Uncertainty:** the six cards are a journal read, not an outbox census.

## Follow-ups

Implementation, the migration and the admission gate stay separate from [AIR-716](https://trello.com/c/Y5KMzQrh) and [AIR-717](https://trello.com/c/JRtR6S4o). Acceptance of this record does not authorize them.
