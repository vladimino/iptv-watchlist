# ADR 0237: Discovery reports a change of state and hourly progress while there is work, not an unchanged proven-empty idle

**Status:** Proposed  
**Original decision date:** 2026-12-05 (product direction); the design below awaits the ADR-specific Product Owner decision  
**Recorded at:** 2026-12-05  
**Approval source:** not documented (the product direction is recorded on [AIR-773](https://trello.com/c/vbxHihFK); the final ADR disposition is pending under the ADR merge gate)  
**Related work:** [AIR-773](https://trello.com/c/vbxHihFK), [AIR-410](https://trello.com/c/M9yidPgX), [AIR-439](https://trello.com/c/8bt41F8s), [AIR-595](https://trello.com/c/dPjrNIbQ), [AIR-598](https://trello.com/c/76LlZPnW), [AIR-745](https://trello.com/c/aFg4PjgT), [ADR 0111](0111-discovery-hourly-reports.md), [ADR 0118](0118-discovery-report-failure-notice.md), [ADR 0209](0209-discovery-report-fault-ledger-in-two-objects.md), [events reference](../reference/domain/events.md#discovery-hourly-report-discovery)  
**Supersedes:** [ADR 0111](0111-discovery-hourly-reports.md), in part: Decision 1 and the consequence "a Discovery line every hour, including quiet hours" (one report per scheduled firing). [ADR 0118](0118-discovery-report-failure-notice.md), in part: Decision 1's "every scheduled hour has a line" for a proven-empty hour that has nothing to report. Everything else in both records stands  
**Superseded by:** None

## Context

ADR 0111 gives every real scheduled hourly firing one `discovery` event, in every state, so that a missing line could never be confused with a failure. That was right while Discovery worked for most of the day. Since the Discovery stabilization work the daily queue drains in about two hours, and for the remaining hours the queue is proven empty. The Events Log then carries about twenty events a day that all say «Очередь Discovery пуста» with zero deltas. They hide the few events that matter (the start of work, its progress, the drain), and each one is a record write (the open accumulator) and a journal object with no information.

The empty report is not wrong, it is repeated. What the owner wants to know is a **change**: the queue became empty, work came back, work is still going on, the work ended. An unchanged proven-empty idle is not news. The Monitor and the health views stay the owners of "is something wrong": a missing event after a confirmed empty is expected, a missing report while work is going on is not.

The executor record already carries what is needed. The open accumulator `report` holds the deltas of the period, `lastClosedHour`, and is written by the same compare-and-swap that moves a report into the durable `outbox` (ADR 0111 Decision 3). It lacks only one fact: what the last published report said.

## Decision

1. **A fact, not a clock.** The accumulator also holds `lastStatus`: the `status` of the last report that was **published** (put in the outbox by the closing compare-and-swap). It is written in that same swap, so the state and the report it describes are one durable fact. Absent, unknown or unrecognized is `null` and is never read as `empty`.
2. **One suppressed case.** The close of a scheduled hour writes **nothing** (no event, no record compare-and-swap) exactly when all of these hold: this firing's state is `empty` (the strict, shared proof of `discoveryQueueProof`, a complete reading, never `incomplete`); `lastStatus` is `empty`; and the accumulator holds no chunk and no counter. Everything else is reported as before: every non-empty status (`running`, `waiting`, `stalled`, `interrupted`, `blocked`, `failed`, `idle`), an unreadable or unproven queue, an `epg_priority` pause, an outbox at its limit, a report that carries deltas, and a `report_failed` notice. A firing that suppresses still delivers any entry pending in the `outbox` and the report-fault ledger, so a delivery retry is never held back by a quiet hour.
3. **What follows from it.**
   - **First proven-empty after activity:** published once, with the accumulated deltas (`lastStatus` was not `empty`, or the accumulator is not zero), then silence.
   - **Initial install or a record without the field:** `lastStatus` is `null`, so the emptiness is confirmed **once**; unknown is never silence.
   - **A new generation** is not work by itself. The accumulator and `lastStatus` are carried across the replacement of the record (ADR 0111/AIR-595), so a proven-empty new generation with nothing to attribute stays silent. A new generation that did work reports it, because the accumulator is not zero.
   - **Work that appears:** the first firing whose period shows a saved chunk or a started or running chain publishes its normal report with `resumed: true` (only when the previous published state was `empty`), and `from` reaches back to the last published report, over the silent hours. Reports then continue every hour, with their deltas, even when an hour brings no new film, until the drain.
   - **Work that appears and ends between two firings:** the report of the firing that sees it is the final `empty` report, with every delta and `resumed: true`. Start and finish are not lost, and no artificial extension of processing is needed.
   - **The drain** is one `empty` report with the deltas of its period; the following proven-empty hours write nothing.
4. **Resumption is reported at the next hourly close, not by a second writer.** The existing hooks (the EPG-publication fast start, the watchlist-admission wake of ADR 0232, the two-minute fast tick of ADR 0174) start or continue the chain but do not close a period, and an event raised there would need a second identity and a second writer outside the one compare-and-swap that attributes deltas exactly once. The first hourly close after the work appears already knows it (a saved chunk or `running`). The worst case latency of the resumption line is therefore one hour; the Monitor, not the Events Log, owns "work did not start".
5. **Nothing else changes.** Identity (`discovery-hour-<generation>-<UTC hour>`), UTC hours and DST, deltas by commit time, exactly-once attribution, the capped durable outbox and create-only idempotent delivery, `report_failed` notices, the provisional empty of a held window, the fault ledgers, `lastClosedHour`, the fast tick, the cron and the reconcile are as before. No migration, flag, Task, schedule, queue, consumer cursor or index change, no second state store and no feed scan. Stored events are not rewritten.

**Not decided here.** An immediate (non-hourly) resumption event; changing the owner-visible volume of any other event type; any production operation.

## Alternatives considered

- **Deduplicate by reading the Events Log (the last event's status) at close time.** Rejected: it scans the feed to decide a publication, adds a read dependency on a store that is not the owner of this state, and breaks when an event is pending in the outbox or a journal read fails.
- **A separate R2 or D1 object for the "last published state".** Rejected: a second writer and compare-and-swap target next to the record that already attributes the deltas, with no gain; the field lives in the accumulator and moves with the report in one swap (the reason ADR 0111 rejected a separate accumulator).
- **Suppress by clock (publish every N hours).** Rejected by the owner's direction: the wanted rule is by state, and a heartbeat is exactly the noise being removed.
- **Raise a resumption event at the wake or the fast start.** Rejected for now (Decision 4): it needs a second event identity and writer outside the exactly-once swap, for a gain of at most one hour. It can be added later without changing this record's invariants.
- **Keep the hourly empty and only collapse it in the UI.** Rejected: the stored events and writes would remain, and the feed would still contain the repeats.

## Consequences

- A quiet day produces a handful of Discovery events (the first empty, the resumption, hourly progress while work lasts, the final empty) instead of 24. The Events Log is quiet exactly when Discovery is idle and healthy.
- A quiet hour performs no record write and no journal put. A held projector window, an EPG pause or a lost swap cannot turn a quiet hour into a notice.
- The absence of an event is meaningful only together with the Monitor: after a published `empty` it is normal; while work is going on, a missing hourly report is not.
- Known bounded exception: if a window outlasts the firing, the proven-empty hour is published provisionally without a record write (ADR 0118 amendment), so `lastStatus` is not updated for it; if the previous published state was not `empty`, the next proven-empty hour can publish one more `empty` report. It repeats at most once per such event.
- After a rollback to the earlier code, hourly reports resume and the field is ignored and dropped; after the roll forward `lastStatus` is `null`, so the emptiness is confirmed once more. No event, delta or outbox entry is lost either way.
- `resumed` is an additive field of the event, present only when `true`; older readers ignore it and older events are unchanged.

## Recovery and migration boundary

Code, tests and documents only. No migration, flag, Task, Access, schedule or data operation, no event deletion or rewrite. Rollback of the code does not remove stored events or the accumulator field; pending outbox entries and ledger tuples keep their shape and are delivered by either version. This ADR authorizes no operation.

## Evidence

- **Original decision:** product direction on [AIR-773](https://trello.com/c/vbxHihFK) (5 December 2026); the ADR disposition is pending.
- **Implementation:** `src/discovery-workflow.js` (`closeHourlyDiscoveryReport`, `normalizeDiscoveryReport`, `discoveryHourEvent`), `public/app.js` (the resumption note).
- **Dated verification:** offline only: `tests/discovery-events.mjs` section 20 (a fresh install, eight quiet hours with no write, the empty → work → hourly → drain → silence story and its delta sums, work started and drained between two firings, a new generation with and without work, every non-empty state and an unproven or unreadable queue never suppressed, an outbox at its limit, a delivery retry after a failed put, legacy and junk state, a held window on a quiet hour) and `tests/activity-ui.mjs`. A mutation that disables the suppression fails the suite.
- **Uncertainty:** no production observation. The volume reduction is reasoned from the owner's report of at least 20 of 24 daily events being the repeated empty, not measured here; natural verification is by the observed Events Log after deploy.

## Follow-ups

Natural verification after deploy is tracked on [AIR-773](https://trello.com/c/vbxHihFK). An immediate resumption event, if the owner wants one, needs its own decision.
