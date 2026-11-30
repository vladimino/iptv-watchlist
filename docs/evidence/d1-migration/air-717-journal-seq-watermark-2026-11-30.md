# AIR-717 journal order and toast seq watermark

**Date:** 2026-11-30 UTC. Offline only. No migration, flag, production read or production write.

## What was checked

- `tests/events-toast.mjs` on the real `loadEvents` path: an indexed archive does not toast when `head.seq` first appears; a burst larger than one page is read with `?after`; an empty `incomplete` page does not advance the watermark past the last received `seq`; a legacy row still toasts by id; a `400` on a bucket cursor clears that cursor and `toastPending` and reloads `/api/events` once.
- `tests/activity-ui.mjs`: a card whose `at` is 13:00 UTC and whose `occurredAt` is 12:26 UTC titles the publication time and adds «Произошло».
- `tests/catalog-enrichment-events-ui.mjs`: a later `at` still sorts above an earlier one.

## Limit

Natural production acceptance (a delayed event on the live journal, toast catch-up after schema 0057) stays on the rollout card. This run did not apply a migration or open a browser against production.
