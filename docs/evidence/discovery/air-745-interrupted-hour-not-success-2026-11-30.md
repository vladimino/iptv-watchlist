# AIR-745 — an interrupted Discovery hour is not a success

UTC date: 2026-11-30. Offline classification fix. No production rewrite of stored events.

## Observed shape

On 30 November 2026 the published programme run `c9e2365f-0e41-465f-b301-98f41bcbaa77` left Discovery paused on `interrupted` (`remainingChunks` 9, cheap-pass remainder unknown, executor stopped, `recovery` absent). The 22:00 and 23:00 hourly reports were stored as `idle` and presented as a success («запуска не требовалось»). The 22:00 deltas (13 added, 254 checked, 352 TMDB calls) were real; the 23:00 report was zeros. Neither reading proved an empty queue.

## What changed

`discoveryReportQueue` names a paused `interrupted` continuation of the same generation (`reason: interrupted`) without treating the queue as empty and without scanning the ledger. `discoveryReportState` maps a reconcile `stopped` with that reading, or an executor stop whose own reason is `interrupted`, when the stop is not terminal and no `recovery.dueAt` is scheduled, to `status: interrupted`. A scheduled recovery stays `waiting` or `stalled`. A same-generation terminal stop and a proven empty queue stay `idle` or `empty`. A non-terminal stopped executor with no due recovery is `blocked` / `unknown` when the queue is not proven empty, including a present same-generation continuation whose shared empty proof fails. A terminal or `interrupted` reason from another `programmeRunId` does not decide the new generation's hour. `remaining: null` stays null.

A close that read the queue and then failed to persist the report keeps that confirmed status on the `report_failed` notice. A close that never read the queue does not invent an interruption. When the journal also refuses the notice, `interrupted` is stored as a six-element tuple in `events/discovery-report-faults-v3.json`. The Worker before this change decodes only four- and five-element tuples and rewrites the two older ledger objects without tuples it cannot decode, so this status does not share those objects. A rollback leaves the third object in place.

The Events card, badge, result filter and toast use that stored status. Useful deltas stay on the card. Already stored `idle` events are not rewritten.

## Check

`tests/discovery-events.mjs` reproduces the two consecutive hours. `tests/activity-ui.mjs`, `tests/events-result-status.mjs` and `tests/events-toast.mjs` cover the card, the `interrupted` badge and the toast, including the zero hour.
