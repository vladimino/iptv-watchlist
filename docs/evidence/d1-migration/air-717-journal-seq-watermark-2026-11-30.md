# AIR-717 journal order and toast seq watermark

**Date:** 2026-11-30 UTC. Offline only. No migration, flag, production read or production write.

## What was checked

- `tests/events-toast.mjs` on the real `loadEvents` path: an indexed archive does not toast when `head.seq` first appears; a burst larger than one page is read with `?after`; an empty `incomplete` page does not advance the watermark past the last received `seq`; a legacy row still toasts by id; a `400` on a bucket cursor clears that cursor and `toastPending` and reloads `/api/events` once.
- `tests/activity-ui.mjs`: a card whose `at` is 13:00 UTC and whose `occurredAt` is 12:26 UTC titles the publication time and adds «Произошло».
- `tests/catalog-enrichment-events-ui.mjs`: a later `at` still sorts above an earlier one.

## Limit

Natural production acceptance stays on the rollout card. No migration was applied. A local Chromium (desktop 1280×800 and mobile 390×844, headless) rendered the real `app.js` against a fixture GET: the compact list showed the 13:00 publication title and «Произошло: 29 нояб. 2026 г., 12:26»; the `/events` list with the type filter hid the watchlist row. The dump was taken while a following `400` recovery request was still in flight (`aria-busy`), so that browser pass does not by itself prove the recovered cursor. That path is covered by `tests/events-cursor-reset.mjs`.
