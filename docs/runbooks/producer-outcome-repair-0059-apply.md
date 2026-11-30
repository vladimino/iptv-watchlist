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

Also record, read-only:

- `film_person_authority` (the domain marker this file does not touch). Stop if a writer that is not compatible with a frozen outcome table is in flight: `SELECT COUNT(*) FROM canonical_producer_chain WHERE state IN ('pending','active')` must be 0. An in-flight pass can update a unit result while this file replaces the terminal trigger.
- A D1 Time Travel bookmark taken immediately before the batch. Restoring it is a separate owner GO; this file's apply does not include a restore.
- The complete historical payload, ordered by primary key, not a surrogate `MAX(id)` (`canonical_producer_unit_result` has a composite key and no `id`):
  - `SELECT * FROM canonical_producer_outcome ORDER BY id`
  - `SELECT * FROM canonical_producer_unit_result ORDER BY origin, run_key, pass_no, kind, unit_id`

Keep those two result sets. They are the before pin.

## Apply

AIR-710 sends `migrations/0059_canonical_producer_repair_outcome.sql` unchanged as **one** D1 `/query` request: every statement of the file in order, one HTTP batch, zero retries. That is the same shape as `scripts/producer-outcome-0038-production.mjs`. AIR-709 does not add that operator and does not send the file.

SQLite proves the statement order and that an explicit transaction around the whole file rolls back when a later statement fails. D1 applies one `/query` batch as one unit when the API returns a statement error. A timeout or an unreadable body is not that proof.

## Readback

Read-only. Compare the stored before pin with:

- `schema_contract.version` is 59.
- The same two `SELECT *` result sets. Every historical column matches, including `pub_mode`, `delivered_at`, `attempts` and the other delivery fields. The only allowed differences are the five new outcome counters, all NULL, and `resolved_target` and `repair_outcome_id`, both NULL, on every copied row.
- The pending index, the six 0038 triggers, `pub_mode_frozen_producer_outcome` and `canonical_producer_unit_result_transition` exist.
- The outcome table `sql` contains `repaired` and `n_coverage_open`. The unit-result table `sql` contains `resolved_target` and `repair_outcome_id`.

Do not send the file a second time as a production readback. A second execution is refused once version is 59; proving that refusal belongs in the offline fixture.

## Forward recovery

The version never goes down. Do not drop the rebuilt table to undo the file.

- Proven rollback: the API returns a statement error, and a later read-only readback shows version 58 and the preflight objects. The same file may be sent again after the cause is known.
- Uncertain outcome: the request times out or the body cannot be read. Do not send the file again until a read-only readback shows the before pin (version 58, no `repair_outcome_id` column, the saved `SELECT *` unchanged). If that readback shows version 59, treat the apply as done and do not resend. If it shows a partial object the file should not leave behind, stop; restore is the Time Travel bookmark under its own GO.
- If the batch succeeds and a later check disagrees with this page, stop and write a new numbered migration; do not edit 0059 in place on a database that already ran it.

Offline proof: [evidence](../evidence/d1-migration/air-709-repair-outcome-schema-2026-11-30.md). That proof is scratch SQLite, not a production apply.
