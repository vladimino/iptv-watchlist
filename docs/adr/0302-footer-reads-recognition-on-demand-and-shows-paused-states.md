# ADR 0302: The footer reads recognition counts only on demand and names paused and uncovered automations

**Status:** Accepted
**Original decision date:** 2026-12-25
**Recorded at:** 2026-12-25
**Approval source:** [owner decision, recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2291#issuecomment-8076236641)
**Related work:** AIR-1152, [PR 2291](https://github.com/vladimino/iptv-watchlist/pull/2291)
**Supersedes:** None
**Superseded by:** None

## Context

The redesigned footer shows automation cards and the «Фильмы из «Находок»» counts behind «Показать детали». The footer has caused D1 overload before (AIR-993), so a number that only the details show is not read for a closed footer. The mockup also has a «Люди» block; those counts need scans of the whole Person work state.

## Decision

1. **Lazy `recognition` read.** The 60-second refresh reads `state` and `index`. The Discovery ledger (`recognition`) is read when the details open and with each refresh while they stay open. The footer no longer computes the new-films block.
2. **No number, no row.** A block without rows is hidden. No count pass is added for the footer, so the «Люди» block and the «требуют твоего решения» rows are not shown.
3. **States.** Paused or switched off, a stopped run, and a Producer that is lagging or has open coverage are their own visible states. They are not counted as working, the line does not say «Всё работает», and no queue is called empty for them (consistent with ADR 0228 decision 14).
4. **Amendment on acceptance** of [ADR 0182](0182-prediction-progress-policy-shared-by-footer-and-monitor.md) decision 7 and [ADR 0210](0210-prediction-no-progress-verdict-survives-live-runs.md) decision 2: the footer words for `prediction_no_recent_progress` become «нет прогресса больше часа» under the name «Прогнозы», as in the approved mockup. The verdict, its thresholds and the last-success history are unchanged.

## Alternatives considered

- Stored People counts: deferred by owner decision to a later change, as an aggregate maintained by triggers (a per-person state table and a totals row).
- Periodic counting passes over the Person work state: not used, by the same decision.
- Counting per status request: rejected for the read cost.

## Consequences

The footer adds no writer, table or migration. Person counts are absent until the trigger-maintained aggregate exists. «Фильмы из «Находок»» appears after the details are opened.

## Recovery and migration boundary

Reverting the code restores the previous footer. No migration, flag or data write is involved.

## Amendment 1 (2026-12-25, AIR-1152): the Person work-row queue

**Status:** Accepted, 2026-12-26. **Approval source:** [owner decision, recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2318#issuecomment-8080882219).

1. The «Метаданные» card may show the Person **work rows** that are due or deferred, named as tasks («задач по людям»), never as people. This narrows «Person counts are absent» under Consequences: counts of people stay absent until the trigger-maintained aggregate exists, and decision 2 (no count pass for the footer) stands.
2. Below 10,000 the number comes from the capped Person status read the footer already makes. Above it the card shows the drain's existing hourly measurement (`personBacklog` of a `catalog_enrichment_tick` row) with its time, when it is at most 3 hours old, and otherwise «больше 10 000».
3. The measurement is read only with the details open and only while the capped read is at its cap. **Read cost:** at most the newest 500 tick rows per such read, every 60 seconds while the details stay open. A failed read is logged and named in `degraded`.
4. An empty queue is «очередь: по людям пуста», only when the card is working.

## Amendment 2 (2026-12-26, AIR-1152): the «Фильмы из „Находок“» block is never hidden

**Status:** Proposed. **Approval source:** none yet.

1. This narrows decision 2 for one block. «Фильмы из „Находок“» is shown even without rows: «читаю…» until the first `recognition` answer, «не прочитано» when that read failed or the answer carries no counts. It never shows a zero for an unread number.
2. Numbers already on screen stay after a later failed read, with their time and a note that the queue was not read.
3. Rows without a number stay absent. No read is added.

**Reason:** the owner saw the block missing altogether; a hidden block does not tell an unread ledger from a removed feature.

