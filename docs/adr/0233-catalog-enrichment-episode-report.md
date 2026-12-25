# ADR 0233: A Catalog Enrichment user event is one logical busy episode, not one technical tick

**Status:** Accepted
**Original decision date:** 2026-11-30
**Recorded at:** 2026-11-30
**Approval source:** [Product Owner final disposition recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/1167#issuecomment-7265191361), 2026-11-30, direction A and R-T. Earlier provenance, not this acceptance: direction A on [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3), R-T on [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0cb89e4a17d2c12fb9a268) and [PR #1167](https://github.com/vladimino/iptv-watchlist/pull/1167#issuecomment-7264701762), design PASS on [PR #1167](https://github.com/vladimino/iptv-watchlist/pull/1167#issuecomment-7265132258). Acceptance is of this text. It is not a migration, an activation or a production GO.
**Related work:** [AIR-733](https://trello.com/c/CZIW9tkV). Does not change [AIR-716](https://trello.com/c/Y5KMzQrh) or [AIR-717](https://trello.com/c/JRtR6S4o). Number 0232 is the earlier AIR-697 proposal.
**Amended by:** [ADR 0247](0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md) (Accepted 2026-12-06) replaces the *physical shape* and the *publication path* of this record: the lease interval columns, the note and immutable report tables, the stored cutoff and `emission` are superseded by one `attempt_gen`, the tick row as observation and one episode row, published through the shared D1 publisher. The product semantics of this record are unchanged. **Amended by [ADR 0268](0268-catalog-enrichment-hourly-episode-progress.md)** (Accepted 2026-12-20): a busy episode also publishes one create-only hourly progress Event per completed UTC hour of useful work, computed from ticks; empty hours stay silent; warning, error and residual-final stay one per episode. No new hourly job or scheduler.  
**Amendment (Accepted 2026-12-25; Product Owner; option: Error when the period had failures and nothing was written, Warning when something was still not written after 3 consecutive attempts, otherwise Success):** the badge of a final and of an hourly progress report is no longer decided by the cumulative counters alone. Error: the period had failures and wrote nothing. Warning: some items were still not written after 3 consecutive failures (a count computed from the state rows, not a counter of the episode). Otherwise success when the counters are known, no badge when they are not. This replaces «The final badge uses the cumulative counters when they are known»; transition badges are unchanged. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2274#issuecomment-8065229743).  
**Supersedes:** None. When accepted, qualifies the user-visible half of [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and the `catalog_enrichment` row of [ADR 0230](0230-events-publication-index-in-d1.md) decision 5. Those records stay Accepted.
**Superseded by:** None

## Context

The deployed code publishes one `catalog_enrichment` event per terminal tick. The tick insert and the terminal update are best-effort and are not part of the batch that commits a Film or Person effect. `acquireLease` (`src/catalog-enrichment-store.js`) upserts the one `projection_run` lease row and then reads it back. A matching `lease_id` counts as acquired even when that upsert changed no row, because `leaseId` is `lease-` plus the drain `runId` and is reused. The run record is one JSON object. The workflow writes `parked` or `retired` before it rechecks `hasRunnable`. `yield` and `error_backoff` use that same `parked` phase. A kick to a parked instance sends a workflow event and does not edit the record. `hasRunnable` does not see work that is only deferred. The Monitor's catalog issues are an abandoned run, no progress, an upstream source, owner attention and stuck repair. A SQL counter and a deferred Film error are not those issues.

On 29 Nov 2026, 22:35–22:46 Europe/Madrid, the journal showed six cards, `units` 4, 25, 28, 11, 26 and 10. The 22:35 card had `failedStatements` 352 and `errors` 0. That sum is the sum of the visible cards, not an outbox census.

The owner accepted direction A and Choice R-T on 2026-11-30. R-J is rejected. This record is the accepted contract. It is not deployed and it does not implement itself.

## Decision

A user-visible episode event is one immutable warning transition, one immutable error transition, or one immutable final report. Routine handover, step continuation, `generation_moved`, a resumed hold, and a proven-empty interval publish nothing. Per-tick diagnostics, budgets, fairness, cooldown and the autopilot stay. No new hourly job, no UI mute, and no new scheduler. **Amended by [ADR 0268](0268-catalog-enrichment-hourly-episode-progress.md):** while the episode is busy, one create-only progress Event per completed UTC hour that had useful work is computed from the ticks of that hour on the existing drain and reconcile path; an hour with no useful work publishes nothing; the incomplete hour and the seal’s close hour stay on the final. Reporting never joins the canonical effect batch.

### The generation interval

`attempt_gen` is a monotonic integer on the existing lease row. It advances only in the lease-acquire update that actually takes a free lease (`lease_id` null or expired), in that same statement, and the statement returns the new value. A read-back that merely finds our reused `lease_id`, with no returned increment, is the same incarnation. It does not allocate a generation and it does not fill an earlier gap. Effects still proceed whenever the lease is held. A lost reply is settled by reading the row. If the generation moved and this attempt did not observe the returned value, it does not guess one and does not write a note for it. The next close treats that generation as a missing note.

The gate records `reporting_baseline_gen` on that same row, equal to `attempt_gen` at activation. `last_closed_gen` starts there. Both survive when every note fails. The open interval's lower bound is `last_closed_gen + 1`. That integer does not change while the interval is open, however far `attempt_gen` later moves. The episode id is `ceep-<lower>`. The closing generation is only an attribute, `closed_through`, written when the close succeeds. It is not part of the id. A warning at generation 10 and a close at generation 12 are the same episode. No open row is required beforehand. If every note fails, the close still owes `ceep-<lower>-final`. A retry finds that id. An interval with `closed_through` less than `lower` is empty and is not written.

### Notes

A note is best-effort in the drain's existing `finally`, keyed by the `attempt_gen` this attempt observed. It is not in the effect batch. It may be written before any episode row exists. A complete note has whole-number counters and `partial` false. A throw after a committed effect, or any attempt that cannot claim its counters include every effect it committed, stores `partial` true or stores nothing. Both are gaps for the totals.

A known positive `failedStatements` or `errors` on a partial note is still an observation. It owes that class's one transition. It does not make the cumulative total known.

The note is write-once for that generation, and only while that generation is still above `last_closed_gen`. A note that arrives after the close does not change the final and does not change a transition id. A later incarnation does not update the note. A zero-row update does not abort the drain.

### Close

Close is best-effort at the moment the boundary is confirmed, before the workflow waits or retires, and again on the existing reconcile paths if that attempt did not finish. It does not scan the queue and it does not block the drain.

The confirmed witness stores `boundary_through`, the generation it observed. A later acquire does not change that number and does not fold the new generation into the interval. The close batch advances `last_closed_gen` from `lower - 1` to `boundary_through` and inserts the final for `ceep-<lower>` in the same batch, only when `last_closed_gen` is still `lower - 1` and `boundary_through` is at least `lower`. A zero-row update inserts no final and does not abort the batch. A lost reply is settled by reading `last_closed_gen` and `ceep-<lower>-final`. A second final is not created. Generations above `boundary_through` are the next episode, `ceep-<boundary_through+1>`.

If the witness itself cannot be stored, there is no cutoff to preserve. The generations stay in the open interval until a later witness is stored. That coalesces them into one episode. It does not block effects, and it does not split an interval that was already sealed.

**Quiescence** is not the phase `parked`. The workflow sets `boundary=quiescence` on the run record only after the recheck found nothing runnable, together with the record revision and `boundary_through`. The intent written before that recheck does not set it. A hold (`yield`, `error_backoff`) does not set it. A kick that does not edit the record leaves it unset. Close asserts that witness and that revision. A lease that is already live again does not erase a stored cutoff. The new generation waits in the next episode.

**Control stop** does not use that witness. The control is paused or inactive, and no lease is live. The interval still closes, including when work remains queued. The final says stopped. The remaining work is a later interval, after the control is active again.

`lease_held`, `handover_failed` and `lease_lost` do not close an interval.

The final's totals are known only when every generation in the interval has a complete note. Otherwise `units`, `filmSteps`, `errors`, `failedStatements` and `bySource` are unknown. Unknown is not zero. With every note complete, `units` is the sum of committed units and `filmSteps` is the sum of per-tick `films`. There is no `films` field. `filmSteps` is not a count of distinct Films. The two counters stay separate. Empty means every note is complete, the three sums are zero, and no transition was owed. That interval publishes nothing.

The final id is `<episode id>-final`. The visible 104 is an illustration, not a measured total.

### Transitions, and what recovery is not

R-T's journal events are the warning, the error and the final. Each class opens once per episode, id `ceep-<lower>-sql_warning-1` or `ceep-<lower>-enrichment_error-1`. The lower bound is already known when the first note is written, so the warning is published while later generations are still running. It is not delayed until close and it is not renamed when the upper bound is frozen. The payload and `pub_mode` are frozen on the first insert. If the process stops after the note and before that insert, reconcile inserts the same id and then delivers it, including while later generations are still running. A later note does not write it again.

A park, a later zero counter, and a deferred Film do not emit a recovery. The Monitor already notifies recovery of its own issues (abandoned run, no progress, upstream source, owner attention, stuck repair) on its own path. Those issues are not `sql_warning` or `enrichment_error`, and they can outlive an interval. This record does not mint a journal recovery for them and does not pair a historical counter with an issue key. One path per incident: the journal carries the episode's warning, error and final; the Monitor keeps the notifications it already owns.

The final keeps a known historical sum. A positive observation on a partial note is named as an observation when the total is unknown. The final badge uses the cumulative counters when they are known, and no badge when they are not. A transition badge is warning or error.

Examples:

- Every note insert fails after generation N was taken, then the confirmed boundary is reached. The final for `ceep-<lower>` is still owed, with unknown totals.
- Generation 10 stores a warning. Its id is `ceep-<lower>-sql_warning-1` and it is delivered before generation 12 closes. The close sets `closed_through` to 12 and does not mint a second warning.
- The boundary is confirmed at generation 12, then generation 13 is acquired before reconcile. The close still ends at 12. Generation 13 is the next episode.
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

- **Original decision:** direction A and R-T, accepted 2026-11-30, [Controller comment](https://github.com/vladimino/iptv-watchlist/pull/1167#issuecomment-7265191361).
- **Implementation:** not started.
- **Dated verification:** not recorded. The later fixture covers every note missing, a warning delivered before a later generation, a confirmed boundary followed by a new acquire before reconcile, a park intent that the recheck has not confirmed, a yield that stays parked, a lost acquire reply, a lost close reply, a partial note with a positive `errors`, and no journal event for a Monitor recovery.
- **Uncertainty:** the six cards are a journal read, not an outbox census.

## Follow-ups

Implementation, the migration and the admission gate stay separate from [AIR-716](https://trello.com/c/Y5KMzQrh) and [AIR-717](https://trello.com/c/JRtR6S4o). Acceptance of this record does not authorize them.
