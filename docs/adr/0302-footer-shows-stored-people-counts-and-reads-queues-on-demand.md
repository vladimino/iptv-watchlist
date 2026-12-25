# ADR 0302: The footer shows stored People counts, reads queue numbers only on demand, and names paused and uncovered automations

**Status:** Proposed
**Original decision date:** unknown (not decided yet)
**Recorded at:** 2026-12-25
**Approval source:** not documented (the owner accepted the footer mockup and asked for heavy numbers to be aggregated; acceptance of this record is pending)
**Related work:** AIR-1152, [PR 2291](https://github.com/vladimino/iptv-watchlist/pull/2291)
**Supersedes:** None
**Superseded by:** None

## Context

The redesigned footer shows, behind «Показать детали», automation cards and two queue blocks. The People numbers need a scan of the whole Person work state (about 1.2 million rows), too heavy for a status GET; the footer has caused D1 overload before (AIR-993).

## Decision

1. **Stored People counts.** The hourly cron is the only writer of one `projection_run` row (`footer_people_snapshot`, no migration). It starts after the same head start as the other hourly steps, not together with the Discovery reconcile. The status GET only reads the row.
2. **Cadence and cost.** Queue numbers (name and portrait queued, deferred after an error) are counted hourly over the runnable partial index (about 0.94 million rows read per count on the volume of 25 December 2026, shrinking with the queue). Totals, Russian names, portraits, «нет в источниках», «требуют твоего решения» (People and catalogue Films) are counted every 6 hours (about 2.6 million rows). Together about 1 billion rows read a month at that volume.
3. **Failure and age.** A group is written whole or not at all. A failed statement keeps the previous numbers with their own time, stamps the attempt and waits for the next turn. Every shown number carries its counting time (with the date when older than today). Queue numbers older than 3 hours and other numbers older than 24 hours are not shown. Each number has one source; live work-row backlogs are not mixed with Person counts.
4. **New reader of the Person search index.** The count reads `person_search_sort` for the total and the Russian names, two `COUNT` numbers, only while `person_search_state` is `open`.
5. **Lazy `recognition` read.** The 60-second refresh reads `state` and `index`. The Discovery ledger and the stored counts (`recognition`) are read when the details open and with each refresh while they stay open. The footer no longer computes the new-films block.
6. **States.** Paused or switched off, a stopped run, and a Producer that is lagging or has open coverage are their own visible states. They are not counted as working, the line does not say «Всё работает», and no queue is called empty for them (consistent with ADR 0228 decision 14).
7. **Amendment on acceptance** of [ADR 0182](0182-prediction-progress-policy-shared-by-footer-and-monitor.md) decision 7 and [ADR 0210](0210-prediction-no-progress-verdict-survives-live-runs.md) decision 2: the footer words for `prediction_no_recent_progress` become «нет прогресса больше часа» under the name «Прогнозы», as in the approved mockup. The verdict, its thresholds and the last-success history are unchanged.

## Alternatives considered

- Counting per request: rejected for the read cost.
- Per-row triggers: not used, at the coordinator's relay of the owner's request to aggregate with a small lag; they would add writes to every Person work change.
- Computing the `index` part (collection, coverage) in the same cron: not chosen here. It loads the catalogue and the view index, and coverage would lag behind prediction progress.

## Consequences

One new derived value and writer. People numbers lag by up to about an hour (queue) or six hours (the rest). A count costs D1 reads even when nobody opens the details.

## Recovery and migration boundary

Reverting the code stops the writer; the `projection_run` row is inert. No migration, flag or data write by an owner is needed.
