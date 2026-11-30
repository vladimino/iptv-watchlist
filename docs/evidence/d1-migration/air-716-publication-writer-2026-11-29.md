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
- `tests/event-publication-adapters.mjs` loads the ratings module and calls `reconcileEvent`. A corrupt existing payload stays in place, no index row is inserted, and the pending event remains owed with its attempt count increased. A Discovery hour replacement of `report_failed` or a provisional report keeps the first `occurred_at`. Repeating that report, and a later notice for the same id, acknowledge the stored report. A replacement whose readback fails is repaired by the next call without a new `seq`. The same file loads the Worker. `writeDiscoveryEvent` with `off:20261129T16-20261129T17` writes `events/pub/`. After that interval no longer contains the hour, the same id is written on the legacy key and the pub object stays. Putting the hour back into an open interval acknowledges the stored publication and its original time. An explicit-reference watchlist write with a conflicting index row does not replace the payload. A compare-and-swap that loses its etag reads the next object and refuses a different type before writing it.
- Not exercised here: the Discovery workflow's own ledger drain functions, and a production database. Slot, canonical-producer, catalog-tick, poster and taste-profile new-mode puts call `commitPublishedPayload`; their existing suites still run with the flag off.

## Not claimed

Production still has no publication index applied and the flag is not set. This note does not claim a production cutover.
