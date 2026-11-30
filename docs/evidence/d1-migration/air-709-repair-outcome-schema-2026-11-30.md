# AIR-709: offline proof of migration 0060

30 Nov 2026. Scratch SQLite only. No production D1 access, no apply, no flag, no Producer run.

## Scope

`migrations/0060_canonical_producer_repair_outcome.sql` follows a complete version 59 (`watchlist_discovery_ack` and `watchlist_discovery_watermark` present, plus 0057 `pub_mode` and 0058 `watchlist_discovery_wake`). It rebuilds `canonical_producer_outcome` with outcome `repaired` and five counters that are non-null exactly for `repaired`, copies existing rows with the counters NULL, and adds nullable `resolved_target` and `repair_outcome_id` on `canonical_producer_unit_result`. The terminal trigger still refuses every terminal update, including a no-op, except one write-once mark: settled, origin `epg`, kind `film_identity`, `settled_by` `prerequisite_resolved` (the refusal `code` is not the key), `run_key` equal to `epg:` plus the repaired outcome's `programme_run_id:input_generation`, and a `canonical_producer_run` of that key whose `source_generation` is the label. Insert and a live update refuse a non-null marker. The fixture compares `SELECT *` of both tables before and after, and wraps the migration file in a transaction that a later `schema_contract` insert aborts: version stays 59 and `repair_outcome_id` is absent. That SQLite rollback is the statement-order proof. D1's supported apply is one `/query` batch; a timeout stays `write_uncertain` and is not a reason to resend or restore. AIR-710 is the only authorization for either. The fixture is scratch SQLite. Production was not touched.

## What the fixture showed

`tests/migration-0060-repair-outcome.mjs` on the chain through 0059, naming that predecessor rather than assuming 0060 is the last file:

- Version 57 refuses the file and creates no `canonical_producer_outcome_v60`. The acknowledgement and watermark tables are still present and empty after a successful apply and after the injected migration-file rollback (version stays 59). A separate transaction proves a failed marker update leaves `repair_outcome_id` NULL.
- A pending `passed` row (`pub_mode` NULL) and a delivered `stopped` row (`pub_mode` 2, `delivered_at` set) are unchanged after the file, counters NULL. A settled identity row and a superseded facts row keep their state, with both new columns NULL. Version becomes 60. A second apply is refused.
- An insert of `repaired` without the five counters is refused. An insert of `passed` with one counter is refused. An update of a counter and a delete are refused.
- A terminal no-op, a marker pointing at `passed`, a marker pointing at another programme, and a marker on a superseded row are refused. The matching `repaired` id is accepted once. A second write and a write that also changes `resolved_target` are refused.
- A batch that marks the row and then fails rolls back; the marker stays NULL.
- `outcomeEvent` and `readOutcomeSchema` accept a passed row on schema 57 and a repaired row on schema 60. Both probes read `active`.

## Not shown

No statement was sent to production D1 `iptv`. Feasibility here is the SQLite stand-in (rebuild plus two `ALTER TABLE ADD COLUMN` statements in one file). The live schema pin at apply time is the read-only preflight in the [runbook](../../runbooks/producer-outcome-repair-0060-apply.md), not this file. No writer inserts `repaired`; that is Stage 1 ([AIR-711](https://trello.com/c/f4Q3DTBX)).
