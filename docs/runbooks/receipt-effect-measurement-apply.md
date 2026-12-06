# Receipt effect measurement schema, migration 0062: prerequisites, readback, gate order and forward-only rollback (not applied)

**Status:** delivered by [AIR-725](https://trello.com/c/0ifXMIaN) (node D1 of [ADR 0244](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), Accepted 5 Dec 2026). The file is **not applied**. Applying it is node D2 ([AIR-726](https://trello.com/c/vohj09bc)) under a separate owner GO; a deploy applies nothing. Whether it has been applied is read live (`schema_contract`), never from this paragraph. **This runbook authorizes no operation** and ships no operator; the operator is delivered by D2.

## The approved bytes

| Pin | Value |
| --- | --- |
| File | `migrations/0062_receipt_effect_measurement.sql` |
| SHA-256 | `e3ee92fc2891739af9675caab0ec5bd6e9f0d3f52242f999e29e562dd90f1907` |
| Git blob | `ff211d5d651cb33946a2888ecb6bc236338f5a7d` |
| Statements | 36: one guard INSERT, 27 `ALTER TABLE ... ADD COLUMN`, 2 partial indexes, 5 `CREATE TRIGGER` (four new plus the `schema_contract_no_downgrade` re-assertion) and the version UPDATE |

These pins are recomputed from the merged file before the GO. If another migration lands first, the file is renumbered and re-pinned before merge; the GO names the merged number and the predecessor version. Once applied, the bytes and number are immutable.

## What the file is

It follows a complete version 61 and refuses anything else before it changes an object (the guard inserts `id` 0, which `CHECK (id = 1)` forbids). It requires the three tables (`canonical_write_receipt`, `canonical_revision`, `film_metadata_provenance_control`), `operation_key` present, `measure_state` absent, the eight named existing triggers present and none of the new objects. The version becomes 62 and never goes down.

It is **inert**: it creates no table, writes no row and backfills nothing; every historical receipt keeps NULL in all 23 columns (unknown legacy coverage, never zero). The control gate ships `off`, so every existing writer, including the plain BUMP and the unchanged applied UPDATE, keeps working. Column, trigger and rule details: [D1 schema contract](../reference/data/d1-schema.md#receipt-effect-measurement-schema-v62-adr-0244-part-t-accepted-not-applied).

## Prerequisites (checked immediately before the GO is used)

1. Owner GO naming the file pins above, the number and predecessor version 61.
2. Live read: `schema_contract.version = 61`; the three tables exist; `canonical_write_receipt` has `operation_key` and no `measure_state`; `film_metadata_provenance_control` has one row and no `measure_gate` column.
3. No in-flight Worker batch depends on the receipt shape: the applied UPDATE of old code stays valid with the gate `off`, so no quiesce is needed for the apply itself.
4. Repository head on `main` carries the same file bytes (blob and SHA-256 above).

## Readback after an apply

- `schema_contract.version = 62`.
- `pragma_table_info('canonical_write_receipt')` lists exactly the 23 `measure_*` columns, all nullable; `canonical_revision` lists `last_request_id` and `last_request_revision`; the control table lists `measure_gate` (`off`) and `measure_gate_revision` (1, the column default).
- `sqlite_master` holds `canonical_write_receipt_measure_run`, `canonical_write_receipt_measure_gen`, `canonical_write_receipt_measure_insert`, `canonical_write_receipt_measure_shape`, `canonical_write_receipt_measure_witness` and `film_metadata_provenance_measure_gate`, and no new table.
- `SELECT COUNT(*) FROM canonical_write_receipt WHERE measure_state IS NOT NULL` is 0 and no receipt row was rewritten: the readback compares rows by `request_id` for the receipts that existed at the apply observation (the count is compared only within one consistent observation, because ordinary writers may add receipts while the apply runs, which needs no quiesce).
- `rows_written` of the apply is recorded as evidence; it is a measurement, not a threshold.

## Gate order

The gate (`off` / `require`) is changed only by its own owner-approved operation (node D4), never by the apply.

- **Enable:** the measuring Worker (node D3) is deployed and old code is excluded first; then the control row is updated to `require` (a gate flip also raises `revision`, so a plan made under the old control revision cannot commit under the new one).
- **Rollback of the gate:** clear the gate (`off`), then roll the code back, never the other way round. While `require`, an old Worker's applied UPDATE of a scoped receipt without a measurement fails atomically and the receipt stays `pending`.
- Flipping the gate in either direction rewrites no receipt row.

## Rollback of the schema

Forward-only. A deploy rollback reverts no D1 object. Removing or changing a column or trigger needs a new numbered migration with its own owner GO. Because every new column is nullable and the gate is `off`, leaving the schema applied is harmless to all existing code.

## Operator

None here. Node D2 delivers a dormant operator pinned to exactly these bytes, with `--status`, dry-run and a refusal of a second apply; it needs its own L3 GO. The D2 handoff carries: the exact preflight pins above (file name, SHA-256, Git blob, 36 statements, predecessor version 61); a typed refusal of a **partial schema** (some but not all of the 23 columns, the witness columns, the gate columns, the two indexes and four triggers present, or `measure_state` present while the version is below 62) instead of a blind retry; and the readback queries of this runbook.
