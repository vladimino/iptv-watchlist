# AIR-717 journal order and toast seq watermark

**Date:** 2026-11-30 to 2026-12-02 UTC. Offline only. No migration, flag, production read or production write.

## What was checked

- `tests/events-toast.mjs` on the real `loadEvents` path: an indexed archive does not toast when `head.seq` first appears; a burst larger than one page is read with `?after`; an empty `incomplete` page does not advance the watermark past the last received `seq`; a legacy row still toasts by id.
- `tests/events-cursor-reset.mjs`: a `400` on a bucket cursor does not abort the filter search and a failed replacement keeps the old state; an owed legacy gap whose cursor is rejected is rebased on its own floor (legacy burst over five pages, seen prefix, v56 to v57 with `head.seq` null, bounded continuation to the baseline, each id once, no archive); a seen indexed-only first page does not hide new legacy rows; a stable feed with more than 100 indexed rows above a new legacy row and a head above the watermark finishes both the legacy continuation and the seq catch-up over several refreshes inside five requests per refresh, with no skipped seq and no duplicate or archive toast (red before the budget change: the watermark stayed at 1)); after both streams settle, a late legacy row inserted below the unchanged indexed first page (same first cursor and `head.seq`) and above the baseline is announced exactly once, nothing is replayed and every refresh stays within five requests (red before the head re-probe: the row was lost).
- `tests/activity-ui.mjs`: a card whose `at` is 13:00 UTC and whose `occurredAt` is 12:26 UTC titles the publication time and adds «Произошло».
- `tests/catalog-enrichment-events-ui.mjs`: a later `at` still sorts above an earlier one.

## Browser pass

Headless Chromium, desktop 1280x800 and mobile 390x844, `public/` served from the checkout with `GET /api/events` scripted and the scroll prefetch stubbed. At head `f63d51c`: journal order by publication time; the rebased-gap scenario above (13 ids once, at most four toasts, region inside the viewport); the indexed-only page; an active type filter with a rejected cursor (replacement page rendered, search exhausted, only the already answered `400` request cut off). Not covered in the browser: the original-time details view, seq catch-up pages, interaction with AIR-741 beyond the four-toast cap, a live Worker. The shared request budget (`b519990`) is covered by the Node test above, not re-run in Chromium.

## Limit

Natural production acceptance stays on the rollout card. No migration was applied.
