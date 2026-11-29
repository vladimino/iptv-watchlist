# AIR-715 — merged Events reader (offline)

- **capturedAt:** 2026-11-29 UTC
- **source:** repository tests on a scratch SQLite database migrated through 0057 and an in-memory bucket. No production read or write.
- **scope:** `GET /api/events` when `event_publication` is absent, active or unreadable; page boundaries for equal `published_at`; a legacy window whose ids are already indexed; a missing payload; `?after`; a rating written back to `events/pub/<id>.json`.
- **verdict:** Offline pass. The deployed Worker still serves the legacy list until migration 0057 is applied. This does not apply the migration, publish a row or change the toast client.
- **Used by:** [AIR-715](https://trello.com/c/4DSbRLJC), [ADR 0230](../../adr/0230-events-publication-index-in-d1.md)
- **Superseded by:** none
- **Uncertainty:** The sqlite stand-in has no replica. The consistency fixture opens `withSession('first-primary')`, commits a row after `head.seq` is read, and checks that the page and `?after` stay inside that seq. It does not reproduce D1's replica lag.
- **Authority:** none. Production apply remains [AIR-719](https://trello.com/c/ig75hudd).
