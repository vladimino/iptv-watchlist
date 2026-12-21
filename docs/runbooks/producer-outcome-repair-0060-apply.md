# Canonical Producer repair outcome, migration 0060 (prepared, not applied)

**Status:** prepared under [AIR-709](https://trello.com/c/do8DZG1O) for [ADR 0228](../adr/0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) decision 17. **This page authorizes no production operation.** Applying the file is [AIR-710](https://trello.com/c/EUgZ2PX0) and needs its own owner GO. A deploy does not apply it and does not start the Producer. No retry and no Time Travel restore are authorized here.

**On hold (AIR-770, 4 Dec 2026).** The file is not part of the active migration chain: it moved byte-for-byte to [`migrations/on-hold/`](../../migrations/on-hold/README.md) and reserves no number. The owner cancelled the schema-only apply, so **this procedure is historical and not executable**. Returning the file needs a new disposition, the next free number and the then-actual predecessor.

## Expected pin before the apply

Read-only, one statement each, `rows_written = 0`:

1. `SELECT id, version, typeof(version) FROM schema_contract` returns one row, `id = 1`, `version = 59`, type integer.
2. `canonical_producer_outcome` exists, its `sql` contains `pub_mode` and does not contain `repaired`.
3. Index `canonical_producer_outcome_pending` exists. Trigger `canonical_producer_outcome_immutable` exists and its `sql` does not contain `n_recovered_sources`. Trigger `pub_mode_frozen_producer_outcome` exists.
4. `canonical_producer_unit_result` exists and its `sql` does not contain `resolved_target`. Trigger `canonical_producer_unit_result_transition` exists and its `sql` does not contain `repair_outcome_id`.
5. Tables `watchlist_discovery_wake`, `watchlist_discovery_ack` and `watchlist_discovery_watermark` exist. Triggers `schema_contract_no_downgrade`, `watchlist_discovery_ack_no_delete` and `watchlist_discovery_watermark_no_delete` exist.
6. No object is named `canonical_producer_outcome_v60`.

Anything else is a stop. Do not edit the file to match a different pin.

The quiet window is the one the [0038 operator](producer-outcome-0038-apply.md) already uses (`scripts/producer-outcome-0038-production.mjs`). The chain column is `owner_state`, not `state`. Stop unless all of these hold, and read them again at the write boundary, immediately before the batch:

- No chain is `pending`. A pending chain is busy whatever its lease says.
- No chain is `active` whose `lease_expires_at` plus `CHAIN_BOUNDARY_MARGIN_MS` (15 seconds, the margin that reconcile uses before a takeover) is still in the future.
- No chain is `released`. The 0038 status read includes `released` with `pending` and `active`; a released chain can be claimed again.
- The clock, read after those rows and again at the write boundary, is outside :55:00.000–:05:00.000 UTC inclusive (the hourly reconcile).
- `film_person_authority` is recorded and unchanged by this file. A D1 Time Travel bookmark is taken immediately before the batch. Restoring it is not part of this apply and is not authorized by AIR-709.

Also keep the complete historical payload, ordered by primary key. `canonical_producer_unit_result` has a composite key and no `id`:

- `SELECT * FROM canonical_producer_outcome ORDER BY id`
- `SELECT * FROM canonical_producer_unit_result ORDER BY origin, run_key, pass_no, kind, unit_id`

## Apply

AIR-710 sends `migrations/0060_canonical_producer_repair_outcome.sql` unchanged as **one** D1 `/query` request: every statement of the file in order, one HTTP batch, zero retries. That is the same shape as `scripts/producer-outcome-0038-production.mjs`. AIR-709 does not add that operator and does not send the file.

SQLite proves the statement order and that an explicit transaction around the whole file rolls back when a later statement fails. D1 applies one `/query` batch as one unit when the API returns a statement error. A timeout or an unreadable body is not that proof.

## Readback

Read-only. Compare the stored before pin with:

- `schema_contract.version` is 60.
- The same two `SELECT *` result sets. Every historical column matches, including `pub_mode`, `delivered_at`, `attempts` and the other delivery fields. The only allowed differences are the five new outcome counters, all NULL, and `resolved_target` and `repair_outcome_id`, both NULL, on every copied row.
- `watchlist_discovery_ack` and `watchlist_discovery_watermark` match the before-image taken in the same quiet window: the same row count and the same rows. Emptiness is not a precondition. The offline fixture starts empty and only proves the file does not write those tables. If capture is already on when the owner gives GO, the rows that existed before the batch are still there and unchanged.
- The pending index, the six 0038 triggers and `pub_mode_frozen_producer_outcome` exist.
- `canonical_producer_unit_result_transition`, `canonical_producer_unit_result_repair_insert` and `canonical_producer_unit_result_repair_live` exist.
- The outcome table `sql` contains `repaired` and `n_coverage_open`. The unit-result table `sql` contains `resolved_target` and `repair_outcome_id`.

Do not send the file a second time as a production readback. A second execution is refused once version is 60; proving that refusal belongs in the offline fixture.

## Forward recovery

The version never goes down. Do not drop the rebuilt table to undo the file. AIR-709 authorizes no retry and no restore.

- Proven rollback: the API returns a statement error, and a later read-only readback shows version 59, the preflight objects and the saved `SELECT *` unchanged. Whether the same file may be sent again is an AIR-710 decision, not this page.
- Uncertain outcome: the request times out or the body cannot be read. The outcome stays `write_uncertain`. Seeing version 59 on a later read does not prove the original request has finished. Do not send the file again and do not restore the Time Travel bookmark until AIR-710 resolves that uncertainty under its own owner GO. If a later read shows version 60 and the readback above, record the apply as done and do not resend.
- If the batch succeeds and a later check disagrees with this page, stop and write a new numbered migration; do not edit 0060 in place on a database that already ran it.

Offline proof: [evidence](../evidence/d1-migration/air-709-repair-outcome-schema-2026-11-30.md). That proof is scratch SQLite, not a production apply.
