# Apply the Catalog Enrichment attention index (AIR-1181)

Status: staged, unnumbered, not applied. This document authorizes no production operation. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Package

- Source: [`migrations/staged/catalog-enrichment-attention-index.sql`](../../migrations/staged/catalog-enrichment-attention-index.sql), one `CREATE INDEX` statement.
- Risk class: compatible additive. No table, row, CHECK or trigger changes. Old and new code work before and after the apply.
- Expected write set: one index entry per attention row, plus the `schema_contract` version of the numbered file.
- Expected cost: the build reads the whole `catalog_enrichment_state` table once (local measurement: 82,301 rows read, 2,253 rows written for 80,000 state rows). The production size was not read.

## Before numbering

1. The owner assigns the next free number. No number is reserved here.
2. The predecessor is applied and independently accepted, and the registry says so.
3. The numbered file is the staged statement unchanged, behind the usual guard: the exact predecessor version, the `schema_contract_no_downgrade` trigger, the table `catalog_enrichment_state` and the index `catalog_enrichment_state_runnable` present, no object named `catalog_enrichment_state_attention`; then the version raise (the shape of `0107_enrichment_signal_pending.sql`). Its operator window and migration test are delivered with that PR.

## Apply (separate owner GO)

1. Read `schema_contract.version` (the predecessor) and confirm the index is absent. Record the D1 bookmark.
2. Apply the numbered file as one batch. No pause or quiet window is expected: the build is one statement over one table. A writer that runs at the same time waits or retries.
3. Read back: the new version, and `SELECT sql FROM sqlite_master WHERE name='catalog_enrichment_state_attention'` equals the staged statement.
4. Read-only acceptance: `EXPLAIN QUERY PLAN` of the attention statement names the index; `GET /api/admin/settings?view=attention` answers `available: true`.

A failed or ambiguous answer stops the operation: read the two facts of step 1 again before any retry.

## Rollback

`DROP INDEX catalog_enrichment_state_attention` (a separate owner GO; after numbering, a forward migration, the version never goes down). The Worker then falls back by itself to the earlier read, and `?view=attention` answers `index_missing`. No data is lost. A code revert leaves the index in place, which is harmless.
