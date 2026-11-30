# Canonical Producer repair outcome, migration 0059 (prepared, not applied)

**Status:** prepared under [AIR-709](https://trello.com/c/do8DZG1O) for [ADR 0228](../adr/0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) decision 17. **This page authorizes no production operation.** Applying the file is [AIR-710](https://trello.com/c/EUgZ2PX0) and needs its own owner GO. A deploy does not apply it and does not start the Producer.

## Expected pin before the apply

Read-only, one statement each, `rows_written = 0`:

1. `SELECT id, version, typeof(version) FROM schema_contract` returns one row, `id = 1`, `version = 58`, type integer.
2. `canonical_producer_outcome` exists, its `sql` contains `pub_mode` and does not contain `repaired`.
3. Index `canonical_producer_outcome_pending` exists. Trigger `canonical_producer_outcome_immutable` exists and its `sql` does not contain `n_recovered_sources`. Trigger `pub_mode_frozen_producer_outcome` exists.
4. `canonical_producer_unit_result` exists and its `sql` does not contain `resolved_target`. Trigger `canonical_producer_unit_result_transition` exists and its `sql` does not contain `repair_outcome_id`.
5. Table `watchlist_discovery_wake` exists (0058) and trigger `schema_contract_no_downgrade` exists.
6. No object is named `canonical_producer_outcome_v59`.

Anything else is a stop. Do not edit the file to match a different pin. If another migration has taken 59, renumber this file on `main` first.

Record the outcome row count, the unit-result row count and `MAX(id)` of each table. The apply must leave those counts unchanged.

## Apply

Send `migrations/0059_canonical_producer_repair_outcome.sql` as **one** D1 batch, in file order, with no retry. The batch rebuilds the outcome table, copies every row, recreates the pending index and the outbox triggers, adds the two unit-result columns and replaces the terminal trigger, then sets `schema_contract.version` to 59. A failed statement rolls the batch back; the version stays 58 and no column is added.

## Readback

- `schema_contract.version` is 59.
- Outcome and unit-result counts equal the preflight counts. Every copied outcome has the five counters NULL. Every copied unit result has `resolved_target` and `repair_outcome_id` NULL.
- The pending index, the six 0038 triggers, `pub_mode_frozen_producer_outcome` and `canonical_producer_unit_result_transition` exist.
- The outcome table `sql` contains `repaired` and `n_coverage_open`. The unit-result table `sql` contains `resolved_target` and `repair_outcome_id`.
- A second execution of the file is refused and leaves version 59.

## Forward recovery

The version never goes down. Do not drop the rebuilt table to undo the file. If the batch fails, the preflight pin is unchanged and the same file may be sent again after the cause is known. If the batch succeeds and a later check disagrees with this page, stop and write a new numbered migration; do not edit 0059 in place on a database that already ran it.

Offline proof: [evidence](../evidence/d1-migration/air-709-repair-outcome-schema-2026-11-30.md). That proof is scratch SQLite, not a production apply.
