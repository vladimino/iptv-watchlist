# AIR-716 — shared Events publication writer (offline)

**Date:** 2026-11-29  
**Scope:** scratch SQLite through migration 0057 and an in-memory bucket. No production database, no flag change, no migration apply.

## What was checked

- `EVENTS_PUBLICATION` absent or `off` does not admit. `on` admits only when the publication schema probe is `active`.
- Discovery hour `2026112902` is new-mode inside `off:2026112900-2026112905,2026112908-` and hour `2026112905` is not. An overlapping or unparseable value throws `event_publication_config_invalid`.
- A payload with `pub: 2` is addressed `events/pub/<id>.json`. The same identity without `pub` stays under `events/items/`.
- `indexPublishedEvent` inserts one row only after the stored object matches id, type and `pub: 2`, and a repeat reads the same `seq`.
- A committed insert whose first readback throws `event_publication_unavailable` leaves that row. The retry reads the same `seq` and the same `occurred_at`.
- An existing row with the same id and a different type is `event_publication_identity`. Its `seq` does not move, and `publicationReady` stays false. An event without `pub: 2` does not insert and is ready without an index row.
- `tests/event-publication-adapters.mjs` loads the ratings module and calls `reconcileEvent`. A corrupt existing payload stays in place, no index row is inserted, and the pending event remains owed with its attempt count increased. A Discovery hour replacement of `report_failed` keeps the first `occurred_at` and the same `seq`. A conflicting index row refuses the put.

## Not claimed

Production still has no publication index applied and the flag is not set. This note does not claim a production cutover.
