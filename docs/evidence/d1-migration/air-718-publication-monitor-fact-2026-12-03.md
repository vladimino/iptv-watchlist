# AIR-718 Events publication monitoring fact

**Date:** 2026-12-03 UTC. Offline only. No migration, flag, production read or production write. Code delivery is not production acceptance.

## Tested state

Code, tests and documentation tested at commit `5966a9d` (this evidence file is the only later change). `npm ci` (installs the tracked hooks), `npm run test:all` and `npm run build` on that tree:

- core suite: 687 of 687 files passed (wall 412.5 s, summed 2201.7 s);
- non-functional suite: 39 of 39 files passed (wall 297.2 s);
- `npm run build` passed; the pass was recorded for the pre-push hook (tree `9f81fe45f4c2`).

An earlier run on `05a5dd8` (687 and 39, build) preceded the second review fix described below.

## What was checked

`tests/event-publication-monitor.mjs` on scratch SQLite built through the real migrations (v56, v57 and v61) with an in-memory bucket:

- **Schema absent (v56):** `{active: false, readable: true}`, one statement (the probe).
- **Installed, empty:** head `seq` 0, zero for the three indexed carriers, the tick carrier `unknown` until the catalog pass supplies it, `partial: true`, five uncounted carriers named. Five read-only SELECTs (probe, head, three counts); none reads the tick table or lists R2.
- **Real rows in every carrier, on v57 and v61:** a mode-2 pending, a legacy pending and a delivered row in each of `letterboxd_slot_event`, `canonical_producer_outcome`, `catalog_enrichment_tick` and `prediction_event_outbox` (plus a `started` tick and a `quarantined` prediction row). Counts per carrier 2 / 1 / 2 / 1, total 6, oldest time `2026-12-01T08:00:00.000Z`; legacy, delivered, started and quarantined rows are excluded. The Letterboxd and Producer rows are seeded straight into the real tables under their constraints and triggers (their writers are exercised in `event-publication-s1` and `-s2`).
- **Isolation of the optional subset (second review):** a fault fixture refuses only the enhanced statement (`pub_n`): the original aggregate runs once, `delivery.pending` and `oldestAt` equal the unfaulted values, the existing catalog stream verdict is identical (not the unreadable verdict, no unreadable issue), `publication` is absent and the publication carrier is `unknown`. When the original statement also fails, the read rejects as before. The one fallback is the only exception to a single pass, and only after a failure.
- **No second scan:** `catalog_enrichment_tick` has no pending index (`SCAN catalog_enrichment_tick`), so the fact never queries it. `CatalogEnrichmentStore.readMonitorFacts` already makes one pass for `delivery.pending`; the same statement now also returns the new-mode subset when the `pub_mode` column exists (a metadata lookup), and the fact reuses it. Exactly one statement reads the undelivered terminal runs on v56 and v61. A schema without the column keeps the unchanged statement; a failing column check falls back to it, leaves the subset out and does not change the catalog read.
- **Boundedness:** `EXPLAIN QUERY PLAN` on the real v61 schema with 1500 retained delivered rows: `SEARCH e USING INDEX letterboxd_slot_event_pending (status=?)` plus a primary-key search of the slot, `USING INDEX canonical_producer_outcome_pending` (the partial index of pending rows), `SEARCH prediction_event_outbox USING INDEX prediction_event_outbox_pending (state=?)`; none is an unindexed scan. The answers do not change with the history. This is plan-level evidence of range work, not a measured row-read figure.
- **Malformed receipts:** a count is accepted only as a non-negative integer number or a non-blank digit string; a NULL, missing, negative, fractional, boolean, blank, array, object or non-numeric count is `unknown`, never a known zero (`Number(null)` is not trusted); a malformed head is `event_publication_head_unreadable`.
- **Unavailable and unknown:** a failing probe, a missing database and a failing head read are typed `readable: false`; a failing carrier count is listed in `pending.unknown` and no number is invented; a mis-shaped schema (a dropped trigger) is `event_publication_schema_invalid`, never absent; an invalid `EVENTS_PUBLICATION` value is shown as `admission: 'invalid'`.
- **Monitor contract:** with the real `Monitor.run`, the fact is stored as `eventPublication` beside `streams` and shown by the status; it is never a stream, the overall verdict stays `healthy`, the catalog read's subset is handed to the fact, a failed catalog read leaves the carrier unknown, a throwing reader is typed and the tick completes, and no webhook message is posted.

## Limits

- `pending` is the active pending state of the carriers, not all undelivered debt (a `quarantined` or `superseded` prediction row is excluded). Parked events in run records and R2 checkpoints are deliberately not counted (`uncounted`), so the figure is a lower bound.
- The row-read cost of the three indexed counts is shown by their plans on a retained-history fixture, not by a production measurement. The tick history scan is the existing one and is not added to.
- No production read was made. The first live value appears only after the migration apply (AIR-719, a separate owner GO) and the next hourly Monitor tick.
