# AIR-709: offline proof of migration 0059

30 Nov 2026. Scratch SQLite only. No production D1 access, no apply, no flag, no Producer run.

## Scope

`migrations/0059_canonical_producer_repair_outcome.sql` follows a complete version 58 (0057 `pub_mode` and 0058 `watchlist_discovery_wake` present). It rebuilds `canonical_producer_outcome` with outcome `repaired` and five counters that are non-null exactly for `repaired`, copies existing rows with the counters NULL, and adds nullable `resolved_target` and `repair_outcome_id` on `canonical_producer_unit_result`. The terminal trigger still refuses every terminal update, including a no-op, except one write-once mark: settled, origin `epg`, kind `film_identity`, code `prerequisite_resolved`, `repair_outcome_id` from NULL to a `repaired` outcome of the same `programme_run_id:input_generation`.

## What the fixture showed

`tests/migration-0059-repair-outcome.mjs` on the chain through 0058:

- Version 57 refuses the file and creates no `canonical_producer_outcome_v59`.
- A pending `passed` row and a delivered `stopped` row are unchanged after the file, counters NULL, `pub_mode` NULL. A settled identity row and a superseded facts row keep their state, with both new columns NULL. Version becomes 59. A second apply is refused.
- An insert of `repaired` without the five counters is refused. An insert of `passed` with one counter is refused. An update of a counter and a delete are refused.
- A terminal no-op, a marker pointing at `passed`, a marker pointing at another programme, and a marker on a superseded row are refused. The matching `repaired` id is accepted once. A second write and a write that also changes `resolved_target` are refused.
- A batch that marks the row and then fails rolls back; the marker stays NULL.
- `outcomeEvent` and `readOutcomeSchema` accept a passed row on schema 57 and a repaired row on schema 59. Both probes read `active`.

## Not shown

No statement was sent to production D1 `iptv`. Feasibility here is the SQLite stand-in (rebuild plus two `ALTER TABLE ADD COLUMN` statements in one file). The live schema pin at apply time is the read-only preflight in the [runbook](../../runbooks/producer-outcome-repair-0059-apply.md), not this file. No writer inserts `repaired`; that is Stage 1 ([AIR-711](https://trello.com/c/f4Q3DTBX)).
