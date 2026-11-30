# AIR-716 — shared Events publication writer (offline)

**Date:** 2026-11-29  
**Scope:** scratch SQLite through migration 0057 and an in-memory bucket. No production database, no flag change, no migration apply.

## What was checked

- `EVENTS_PUBLICATION` absent or `off` does not admit. `on` admits only when the publication schema probe is `active`.
- Discovery hour `2026112902` is new-mode inside `off:2026112900-2026112905,2026112908-` and hour `2026112905` is not. An overlapping or unparseable value throws `event_publication_config_invalid`.
- A payload with `pub: 2` is addressed `events/pub/<id>.json`. The same identity without `pub` stays under `events/items/`.
- `indexPublishedEvent` inserts one row and a repeat reads the same `seq`. A readback that returns nothing is `event_publication_not_read_back`. An event without `pub: 2` does not insert.

## Not claimed

Production still has no publication index applied and the flag is not set. Adapter retries on the real Worker paths are covered by the existing suites plus this unit proof of the shared step; they were not exercised against production.
