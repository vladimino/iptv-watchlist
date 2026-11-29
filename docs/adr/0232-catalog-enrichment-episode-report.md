# ADR 0232: A Catalog Enrichment user event is one logical busy episode, not one technical tick

**Status:** Proposed
**Original decision date:** not yet accepted (direction only)
**Recorded at:** 2026-11-29
**Approval source:** direction A recorded by the Coordinator on [AIR-733](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3) («утверждаю A», 2026-11-29). That comment is not acceptance of this record. Final disposition is a later Controller PR comment naming this ADR and the selected design.
**Related work:** [AIR-733](https://trello.com/c/CZIW9tkV); concept brief [comment](https://trello.com/c/CZIW9tkV#comment-6b0ca47ff55fbd539b6a08b1); independent concept review [comment](https://trello.com/c/CZIW9tkV#comment-6b0ca4ef60881c0414fdad72). Does not change [AIR-716](https://trello.com/c/Y5KMzQrh) or [AIR-717](https://trello.com/c/JRtR6S4o).
**Supersedes:** None. When accepted, qualifies the user-visible half of [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 (one Events Log item per terminal tick) and the `catalog_enrichment` row of [ADR 0230](0230-events-publication-index-in-d1.md) decision 5. Those records stay Accepted.
**Superseded by:** None

## Context

The owner is notified once per terminal `catalog_enrichment_tick`. `tickEvent` / `deliverTicks` (`src/catalog-enrichment-store.js`) build one `catalog_enrichment` event for every `finished` or `stopped` row. The journal and the toast use that event. A handover, a yield, a retry and an empty idle are the same kind of notification as a real stop.

On 29 Nov 2026, 22:35–22:46 Europe/Madrid, one L0 read of the journal showed six such cards: five `handover` and one `idle`, with `units` 4, 25, 28, 11, 26 and 10. Their sum is 104. The 22:35 card was a warning, `failedStatements` 352 and `errors` 0. That sum is the sum of the six visible cards. It is not proof that every tick in the window was captured. The same shape was seen on 28 Nov.

The drain (`src/catalog-enrichment-drain.js`) ends a run for `idle`, `parked`, `handover`, `paused`, `generation_moved`, `lease_held`, `lease_lost`, `yield` or `error_backoff`. The workflow (`src/catalog-enrichment-workflow.js`) does not treat those words as the end of the work:

- A step that stops at its own slice continues in the next step.
- `handover` records a newer successor and creates it. A lost create is `handover_failed` and the instance retires.
- `parked` and `idle` write the intent first, then `hasRunnable`. Runnable work cancels the park or the retire.
- `yield` and `error_backoff` park and resume. They are holds, not an empty queue.
- `generation_moved` continues in the same instance.
- The tick insert and the terminal update are best-effort (`catch`). A lost terminal report leaves a `started` row or no row. Summing the rows that happen to exist is not a complete total.
- `films` on a tick is the number of film steps in that run, not the number of distinct Films (`docs/reference/domain/events.md`).

[ADR 0208](0208-producer-outcome-events-delivery-store.md) already separates a logical Producer outcome from a technical handover, for a different producer. [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) makes this producer event-driven: a handover is a budget boundary, not an hour. The Monitor already treats a parked or handed-over run as healthy and judges no-progress from durable facts. Per-tick diagnostics, budgets, fairness and the upstream cooldown stay on the tick and the state rows.

The owner accepted direction A on 29 Nov 2026 and rejected a clock bucket (direction B). During a long continuous drain the journal stays quiet; liveness stays on the Monitor. This record is that contract. It does not implement it.

## Decision

One user-visible `catalog_enrichment` event is one logical busy episode. The same id is the journal card and the toast. Historical events and tick rows already pending delivery stay as they are. Nothing in this decision deletes or rewrites them.

### When an episode is open

An episode opens when no episode is open and a tick's terminal counts show at least one of: a known `units` greater than 0, a known `errors` greater than 0, a known `failedStatements` greater than 0, or a meaningful stop (below). A tick that only hands over, yields, retries, moves generation, or finishes idle or parked with no committed work and no warning or error class does not open an episode and publishes nothing.

The episode stays open, and publishes nothing new, across all of the following:

- a step continuation or an instance `handover`, including a successor that is recorded but not yet writing;
- `generation_moved`;
- `yield` and `error_backoff` while the workflow parks and resumes;
- a park or retire intent that `hasRunnable` cancels;
- a crash, a lost create reply or a lost terminal tick write, while the run record still names an owner or a successor, or the drainer lease is still live, or `reconcile` can still resume the work.

### When it closes

The episode closes only on a confirmed boundary:

1. **Quiescence.** The workflow has made a park or retire intent durable, the following `hasRunnable` is false, the run record names no successor, and the drainer lease is not live. The drain stop that led here is `idle` (nothing deferred) or `parked` (the remaining work is only deferred to a due time). A later wake that commits more work opens a new episode.
2. **Control stop.** The workflow returns `paused` or `not_active` and retires the instance. One transition. While the control stays in that state, later empty reads do not open another episode.
3. **Instance-ending failure.** The workflow returns a stop it does not resume: `handover_failed`, `lease_lost`, `lease_held`, or `error`. `yield` and `error_backoff` are not in this set.

An empty episode (no committed units and no warning or error class) is discarded and publishes nothing.

### Warning, error and recovery

`failedStatements` and `errors` are different counters. A positive `failedStatements` with `errors` 0 is a SQL warning, not a count of failed films and not an enrichment error.

Classes on the frozen report are `sql_warning` (known `failedStatements` > 0), `enrichment_error` (known `errors` > 0) and `meaningful_stop` (a close under 2 or 3). The first time a class becomes true, the episode is frozen and published under its one id. A later tick that only repeats a class already published does not publish again. A confirmed close that no longer carries a class already published replaces the payload of the same id (recovery). The toast dedup is by id, so the replacement updates the journal and does not raise a second toast. An unknown counter is not a class and is not treated as zero, so it neither raises nor clears a class.

There is no second detector and no timer. The facts are the tick counts, the run record, `hasRunnable` and the drainer lease, which the producer and the Monitor already use.

### Counts and completeness

The episode names the tick ids stamped onto it. A member whose terminal `counts_json` is missing or is not an object of known whole-number counters is a gap.

- If any member is a gap, `units`, `filmSteps`, `errors`, `failedStatements` and `bySource` are unknown. A partial sum is not shown as the total.
- If every member is known, `units` is the sum of committed units and `filmSteps` is the sum of per-tick `films`. `filmSteps` is not a count of distinct Films. The episode event has no `films` field.
- The 104 above is an illustration of six visible cards. It becomes the episode's `units` only when those six ticks are all known members and no other member is a gap.

### Identity, freeze and publication

The episode id is assigned when the episode opens and does not change. Before the first delivery attempt the episode row stores that id, the occurrence time, the frozen counts, the class set and `pub_mode`. Delivery reads only that frozen object. A retry of the same id is the same R2 key (`events/items/`, the existing create-only layout of `tickEventKey`). A put that finds the key is delivery. A replacement uses the same id and the same occurrence time (the first publication time, [ADR 0230](0230-events-publication-index-in-d1.md) decision 6) and compare-and-swaps the payload. The publication index row is inserted once, for this id, not for each tick.

### Carrier

The live run record is one row and cannot be the delivery outbox. A tick row cannot be the user-event identity: that is the behaviour this decision removes, and [ADR 0230](0230-events-publication-index-in-d1.md) currently attaches `pub_mode` to the tick.

The carrier is one new row per episode, table `catalog_enrichment_episode` (`id`, `opened_at`, `state`, `occurred_at`, frozen payload, `pub_mode`, `delivered_at`, `delivery_attempts`), plus a nullable `episode_id` on `catalog_enrichment_tick`. Tick rows with `episode_id` NULL keep today's per-tick delivery, including rows already pending. New ticks that belong to an episode are not delivered as their own user events. `pub_mode` for the user event sits on the episode row, written before delivery, and is not recomputed later.

This schema is specified and not applied. Writing the migration file and applying it are later slices. This decision authorizes neither.

[AIR-716](https://trello.com/c/Y5KMzQrh) keeps its current scope: the shared publication mechanism and the existing tick `pub_mode` column. It does not grow a rule that every physical tick is a user event. The implementation slice of this ADR is what stops new ticks from being publication identities.

### What stays

Per-tick outbox rows, Monitor facts, statement and request budgets, fairness, the upstream cooldown and the workflow's wake, handover and autopilot are unchanged. Delivery stays best-effort and never blocks a run. No hourly job, no numeric silence threshold, no UI mute.

## Alternatives considered

- **B, a clock aggregate.** Rejected by the owner on 29 Nov 2026. The producer has no hour. A clock boundary delays a short episode and slices a long one for a reason that is not the work.
- **Keep one event per tick and hide it in the client.** Rejected on the card. The journal and the toast must share one result. [AIR-717](https://trello.com/c/JRtR6S4o) does not filter these toasts.
- **Sum whatever tick rows exist and call it the total.** Rejected by the concept review. The terminal write is best-effort, so a missing row would become a silent under-count. Unknown stays unknown.
- **Put the episode only in the run-record JSON.** Rejected here. That row is overwritten as the phase changes and cannot retry a lost journal put.

## Consequences

A busy stretch that is one handover chain becomes one card. The 29 Nov series is the illustration: one episode, not six cards, and the SQL warning is a line of that episode. A drain that does not quiesce stays out of the journal until a class changes or the boundary confirms; the Monitor remains the liveness surface. A gap in the outbox makes the totals unknown rather than small. The implementation needs one new table and one nullable column. Until that slice is deployed, production behaviour stays one event per terminal tick.

## Recovery and migration boundary

This pull request is documentation. It does not migrate, flag, run, or write D1 or R2.

A later implementation slice adds the table and the column and changes emission. Applying the migration is its own owner gate. Code rollback restores per-tick emission for ticks that have no episode. Episode events already delivered stay. Undelivered episode rows stay undelivered. Rollback does not delete journal objects and does not rewrite historical ticks.

## Evidence

- **Original decision:** direction A, [AIR-733 comment](https://trello.com/c/CZIW9tkV#comment-6b0ca64b447c109b95713fa3). Final ADR disposition: not yet recorded.
- **Implementation:** not started.
- **Dated verification:** not recorded. The offline fixture for the later slice is the six-card series (one episode; `units` 104 only when all six ticks are known members), plus: yield does not close, a park cancelled by `hasRunnable` does not close, an empty idle publishes nothing, `failedStatements` stays distinct from `errors`, a replay hits the same key, and a pending legacy tick still delivers as itself.
- **Uncertainty:** the six cards are a journal read, not a proof that the outbox held exactly those rows and no others.

## Follow-ups

Implementation, the migration, and the offline fixture are separate from this record and from [AIR-716](https://trello.com/c/Y5KMzQrh) and [AIR-717](https://trello.com/c/JRtR6S4o). Acceptance of this ADR does not authorize them.
