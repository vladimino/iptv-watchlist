# AIR-718 Events publication monitoring fact

**Date:** 2026-12-03 UTC. Offline only. No migration, flag, production read or production write. Code delivery is not production acceptance.

## What was checked

`tests/event-publication-monitor.mjs` on scratch SQLite built through the real migrations (v56 and v57) with an in-memory bucket:

- **Schema absent (v56):** `{active: false, readable: true}`, one statement (the probe) and nothing else.
- **Installed, empty:** head `seq` 0, zero pending for the four D1 outbox carriers, `partial: true`, the five uncounted carriers named. Six read-only SELECTs in all (probe, head, four counts); none lists or counts R2 objects.
- **Pending from real rows:** new-mode pending rows of `catalog_enrichment_tick` and `prediction_event_outbox` are counted; legacy rows (`pub_mode` NULL, a `events/items/` journal key), delivered rows and a `started` tick are not. The oldest pending time is the oldest across carriers. The head is the highest `seq` with its `published_at`.
- **Unavailable and unknown:** a failing probe, a missing database and a failing head read are typed `readable: false` with a reason; a failing carrier count is listed in `pending.unknown` and no number is invented for it; a mis-shaped schema (a dropped trigger) is `event_publication_schema_invalid`, never absent; an invalid `EVENTS_PUBLICATION` value is shown as `admission: 'invalid'` and does not break the read.
- **Monitor contract:** with the real `Monitor.run`, the fact is stored as `eventPublication` beside `streams` and shown by the status; it is never a stream, the overall verdict stays `healthy`, a throwing reader is typed and the tick still completes, and no webhook message is posted.

## Limits

- The Letterboxd slot and canonical Producer carrier counts run as real SQL only on empty tables here (their strict row constraints were not seeded); their statements are covered for syntax and columns by that run and by the unknown-carrier fault path.
- Parked events in run records and R2 checkpoints are deliberately not counted (`uncounted`), so the pending figure is a lower bound.
- No production read was made. The first live value appears only after the migration apply (AIR-719, a separate owner GO) and the next hourly Monitor tick.
