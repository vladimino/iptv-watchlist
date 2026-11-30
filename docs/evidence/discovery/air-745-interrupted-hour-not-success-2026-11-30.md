# AIR-745 — an interrupted Discovery hour is not a success

UTC date: 2026-11-30. Offline classification fix. No production rewrite of stored events.

## Observed shape

On 30 November 2026 the published programme run `c9e2365f-0e41-465f-b301-98f41bcbaa77` left Discovery paused on `interrupted` (`remainingChunks` 9, cheap-pass remainder unknown, executor stopped, `recovery` absent). The 22:00 and 23:00 hourly reports were stored as `idle` and presented as a success («запуска не требовалось»). The 22:00 deltas (13 added, 254 checked, 352 TMDB calls) were real; the 23:00 report was zeros. Neither reading proved an empty queue.

## What changed

`discoveryReportQueue` names a paused `interrupted` continuation of the same generation (`reason: interrupted`) without treating the queue as empty and without scanning the ledger. `discoveryReportState` maps a reconcile `stopped` with that reading, a non-terminal executor stop and no `recovery.dueAt` to `status: interrupted`. A scheduled recovery stays `waiting` or `stalled`. A terminal stop and a proven empty queue stay `idle` or `empty`. `remaining: null` stays null.

The Events card, badge, result filter and toast use that stored status. Useful deltas stay on the card. Already stored `idle` events are not rewritten.

## Check

`tests/discovery-events.mjs` reproduces the two consecutive hours. `tests/activity-ui.mjs`, `tests/events-result-status.mjs` and `tests/events-toast.mjs` cover the card, the `interrupted` badge and the toast, including the zero hour.
