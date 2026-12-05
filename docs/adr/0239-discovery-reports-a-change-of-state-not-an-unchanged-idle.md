# ADR 0239: Discovery reports a change of state, the start of work and hourly progress while there is work, not an unchanged proven-empty idle

**Status:** Proposed  
**Original decision date:** 2026-12-05 (product direction); the design below awaits the ADR-specific Product Owner decision  
**Recorded at:** 2026-12-05  
**Approval source:** not documented (the product direction is recorded on [AIR-773](https://trello.com/c/vbxHihFK); the final ADR disposition is pending under the ADR merge gate)  
**Related work:** [AIR-773](https://trello.com/c/vbxHihFK), [AIR-410](https://trello.com/c/M9yidPgX), [AIR-439](https://trello.com/c/8bt41F8s), [AIR-595](https://trello.com/c/dPjrNIbQ), [AIR-598](https://trello.com/c/76LlZPnW), [AIR-745](https://trello.com/c/aFg4PjgT), [ADR 0111](0111-discovery-hourly-reports.md), [ADR 0118](0118-discovery-report-failure-notice.md), [ADR 0209](0209-discovery-report-fault-ledger-in-two-objects.md), [events reference](../reference/domain/events.md#discovery-hourly-report-discovery)  
**Supersedes:** [ADR 0111](0111-discovery-hourly-reports.md), in part: Decision 1 and the consequence "a Discovery line every hour, including quiet hours" (one report per scheduled firing). [ADR 0118](0118-discovery-report-failure-notice.md), in part: Decision 1's "every scheduled hour has a line" for a proven-empty hour that has nothing to report, and the provisional-empty amendment of a held window (removed here, see Decision 6). Everything else in both records stands  
**Superseded by:** None

## Context

ADR 0111 gives every real scheduled hourly firing one `discovery` event, in every state, so that a missing line could never be confused with a failure. Since the Discovery stabilization work the daily queue drains in about two hours, and for the remaining hours the queue is proven empty. The Events Log then carries about twenty events a day that all say «Очередь Discovery пуста» with zero deltas. They hide the few events that matter (the start of work, its progress, the drain).

The empty report is not wrong, it is repeated. What the owner wants to know is a **change**: the queue became empty, work came back, work is still going on, the work ended. The Monitor and the health views, which read the executor state and not the Events Log, stay the owners of "is something wrong".

Two facts are needed that the accumulator does not yet hold: what the last **published** report said, and whether a **work episode** is open. They are different facts. A report status is a reporting fact (a blocked or waiting hour is a status, not work); work is real queue movement.

## Decision

1. **Two facts in the accumulator.** `lastStatus` is the `status` of the last report put in the outbox by the closing compare-and-swap. `episodeOpen` (`true`, `false` or `null`) says whether confirmed work is in progress: it becomes `true` in the checkpoint swap of the first chunk that counted real queue movement (`usefulProgress`) while it was not `true`, and `false` in the swap that publishes a proven-empty report. Absent, unknown or unrecognized values are `null` and are never read as `empty` or as closed. A new generation, a started chain, a blocked, waiting or failed status, or a chunk without queue movement is not work.
2. **A quiet hour is handled, not skipped.** The close of a scheduled hour publishes **no event** exactly when the state is the strict, complete proof `empty` (`discoveryQueueProof`, never `incomplete`), `lastStatus` is `empty`, `episodeOpen` is not `true` and the accumulator holds no counter. It still performs one compare-and-swap that advances **only** `lastClosedHour`, on the same record and etag that attributes deltas. The period start, the counters, `lastStatus` and `episodeOpen` are untouched. A replay of a handled hour is `already_closed` or `stale_hour`; a swap lost to a concurrent checkpoint re-reads and, finding work, publishes the report with its deltas under the hour's identity. A refusal (held window, EPG pause, uncertain or lost commit) handles nothing, waits for nothing and writes **no notice**: nothing was reported and the next firing decides again. Everything else is reported as before: every non-empty status, an unreadable or unproven queue, an outbox at its limit, any deltas.
3. **The start of work is a real event.** The same checkpoint swap that attributes the first useful chunk sets `episodeOpen` and appends one `kind:'resumed'` event to the durable outbox (identity `discovery-work-<generation>-<UTC second>`, fields `at`, `generation`, `status:'running'` and an integer `remaining`). It is delivered right after the checkpoint by the existing create-only outbox delivery, and by any later firing if that put fails. One identity per episode: chunks while the episode is open open no second one; a reawakening after a published empty is a new episode. Generation creation or an unconfirmed start never creates it. A full outbox opens no episode (the hourly close then reports the delivery trouble).
4. **While there is work, one report per hour with its own deltas,** even when an hour brings no new film. The first report of an episode reaches back (`from`) to the last published one over the silent hours. **The drain** is one `empty` report with the deltas of its period that closes the episode, published at the next hourly close; the following proven-empty hours are quiet. Work that begins and ends between two firings gives the start event at once and the final report with all deltas at the next close.
5. **Both Events publication modes.** `discoveryHourKey` maps a `discovery-work-…` identity to the hour containing its UTC second, so the interval admission (`discoveryNewMode`) treats it exactly like the reports of that hour: the legacy R2 `events/items/` family or the `pub:2` D1 index with `events/pub/<id>.json`, create-only, never replaced. Notice and report precedence for an hour is unchanged.
6. **No provisional empty.** The ADR 0118 amendment that published a provisional proven-empty hour without a record write is removed. It could repeat first-empty events and claimed a deduplication that no committed observation backed. A held window now refuses the close like any other write: a reportable hour becomes the truthful `report_failed` notice, replaced by its report once the write can be made; a quiet hour says nothing. Stored provisional events are still replaced by the report of their hour.
7. **Nothing else changes.** Identity of the hourly report (`discovery-hour-<generation>-<UTC hour>`), UTC hours and DST, deltas by commit time, exactly-once attribution, the capped outbox, `report_failed` notices, the fault ledgers, the fast tick, the cron and the reconcile are as before. No migration, flag, Task, schedule, queue, consumer cursor or index change, no second state store and no feed scan.

**Not decided here.** A resumption event faster than the checkpoint, a terminal event faster than the next hourly close, changing the volume of any other event type; any production operation.

## Alternatives considered

- **Deduplicate by reading the Events Log.** Rejected: it scans the feed to decide a publication and breaks when an event is pending in the outbox or a read fails.
- **A separate store for the last state.** Rejected: a second writer next to the record that already attributes deltas; the fields move with the report in one swap.
- **Suppress by clock.** Rejected by the owner: the rule is by state, and a heartbeat is the noise being removed.
- **Mark the resumption on the next hourly report (the first draft).** Rejected after review: it was neither a real event nor tied to confirmed work, and a quiet hour that wrote nothing could be replayed over new work.
- **Keep the provisional empty.** Rejected (Decision 6): it can repeat first-empty events and needs a dedup claim that nothing committed.
- **Emit the terminal empty at the last chunk.** Deferred: the chunk cannot yet prove the strict empty state that the hourly close proves; one hour of latency is accepted.

## Consequences

- A quiet day produces a handful of Discovery events (the first empty, the start, hourly progress while work lasts, the final empty) instead of 24.
- A quiet hour performs one fenced record write (no journal object). In D1 authority that write advances the Discovery generation like the published close it replaces, so there is no write saving on the record, only on events.
- The absence of an event is meaningful together with the Monitor: after a published `empty` it is normal; while work is going on, a missing hourly report is not.
- The terminal empty can appear up to one hour after the last chunk, while the start is immediate.
- After a rollback to the earlier code, hourly reports resume and the fields are ignored and dropped; after the roll forward they are `null`, so the emptiness is confirmed once more and an episode opens at the next useful chunk. An older Worker's checkpoint opens no episode, so its chunk is reported by the hourly close, never silenced.
- `kind:'resumed'` is an additive event kind; older readers show the generic Discovery card or ignore it, and older events are unchanged.

## Recovery and migration boundary

Code, tests and documents only. No migration, flag, Task, Access, schedule or data operation, no event deletion or rewrite. Rollback of the code does not remove stored events or the accumulator fields; pending outbox entries keep their shape and are delivered by either version. This ADR authorizes no operation.

## Evidence

- **Original decision:** product direction on [AIR-773](https://trello.com/c/vbxHihFK) (5 December 2026); the ADR disposition is pending.
- **Implementation:** `src/discovery-workflow.js` (`closeHourlyDiscoveryReport`, `discoveryEpisodePatch`, `normalizeDiscoveryReport`, the checkpoint in the Workflow), `src/event-publication.js` (`discoveryHourKey`), `public/app.js` (the start card).
- **Dated verification:** offline only: `tests/discovery-events.mjs` section 20 (quiet hours with durable fence and replays, the start event, the empty → work → hourly → drain → silence story and delta sums, concurrent suppression against a checkpoint, uncertain commit, window and EPG refusals, delivery retry including a legacy tick, legacy and junk state, a real Workflow run), `tests/discovery-events-d1.mjs` (the real D1 workflow authority in both publication modes), `tests/event-publication-writer.mjs`, `tests/activity-ui.mjs`. A mutation that disables the suppression fails the suite.
- **Uncertainty:** no production observation. The volume reduction is reasoned from the owner's report of at least 20 of 24 daily events being the repeated empty; natural verification is by the observed Events Log after deploy.

## Follow-ups

Natural verification after deploy is tracked on [AIR-773](https://trello.com/c/vbxHihFK). A faster terminal event, if wanted, needs its own decision.
