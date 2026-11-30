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
- `tests/event-publication-adapters.mjs` loads the ratings module and calls `reconcileEvent`. A corrupt existing payload stays in place, no index row is inserted, and the pending event remains owed with its attempt count increased. A Discovery hour replacement of `report_failed` or a provisional report keeps the first `occurred_at`. Repeating that report, and a later notice for the same id, acknowledge the stored report. A replacement whose readback fails is repaired by the next call without a new `seq`. The same file loads the Worker. An open interval from `20261129T01` publishes hour `T02` at `events/pub/`. Closing at `T05` and appending `T08-` leaves `T02` on that key only; hours `T05`, `T06` and `T07` are legacy and have no pub twin. `deliverDiscoveryReportFaults` keeps both ledger objects when the event-object put throws, then removes the v4 hour `T04` and v5 hour `T03` tuples after the put succeeds. `enrichRecentRemovalRatings` leaves a pub-key payload with no `pub: 2` unchanged and still rates the next valid row. A pub-key object with `pub: 2` and a conflicting index type is not overwritten. A compare-and-swap that loses its etag reads the next object and refuses a different type before writing it.
- `deliverDiscoveryReportFaults` is exercised. An event-object put failure and a later `event_publication` insert failure each leave both ledger tuples in place and insert no index row. The following call stores `pub: 2` at `events/pub/` for the v4 hour `T04` and the v5 hour `T03` and reads both rows back. An already rated watchlist pub payload whose index insert fails stays unresolved and is not rewritten; the next call inserts the matching row and resolves the reference. A pub payload that is already rated but has no `pub: 2` is refused without a write. A legacy key whose stored object has `pub: 2` is refused before the compare-and-swap.
- Not exercised here: mode-2 fault, acknowledgement and retry for EPG, Started, Letterboxd slot, canonical producer, catalog tick, prediction batch_v2, posters and taste profile. Those writers call `commitPublishedPayload` on the pub path. A production database is not used.

## S1

`tests/event-publication-s1.mjs` calls `writeEvent` for an EPG event, a Watchlist event and a Started event, `LetterboxdRatings.reconcileEvent`, and `deliverEvents` for one pending slot ratings row. Each is `pub: 2`. The first `event_publication` insert throws. No index row is stored, the ratings pending list and the slot row stay owed, and the payload is not treated as delivered. The next call inserts one row at `events/pub/<id>.json` and a repeat keeps the same `seq`. A second type for the EPG id is refused and the stored payload stays `epg`. With the flag `off`, an EPG event stays off the pub key and inserts no row.

## Not claimed

Production still has no publication index applied and the flag is not set. This note does not claim a production cutover. The writer stays inert: absent, empty and `off` do not admit, and this checkout does not set the flag or apply migration 0057. `npm ci` on the executor machine needs `--ignore-scripts` because `core.hooksPath` is already set, so the repository hooks were not installed there. The suite and the build were run on that checkout anyway.
