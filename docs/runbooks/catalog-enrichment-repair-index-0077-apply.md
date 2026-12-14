# Catalog Enrichment repair index, migration 0077: apply package (prepared, not applied)

**Status:** numbered file prepared on the chain through 0076, **not applied and not an apply GO.** The owner assigned **0077** to this one partial index (recorded by the Controller on [AIR-946](https://trello.com/c/HMHo39uc), 14 Dec 2026). A deploy applies nothing. Code rollback does not drop the index.

[`migrations/0077_catalog_enrichment_repair_index.sql`](../../migrations/0077_catalog_enrichment_repair_index.sql) guards a complete version 76, creates `catalog_enrichment_state_repair (part, source, updated_at) WHERE status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL`, and raises the version to 77. It inserts no enrichment row and updates none.

## Package

- **Class:** compatible additive. One partial index. Build reads `catalog_enrichment_state` once. Offline sizes on 45,001 rows were 4 KiB with no deferred rows and 120 KiB with 2,400 deferred rows (`dbstat`). Writers pay index maintenance only when a row enters, leaves or changes a key of that predicate. No quiet window is required for correctness: the index does not rewrite rows, and the current serving SQL does not require it. Re-read the live lease and the row count immediately before the operation; stop if a rebuild or another schema writer is in progress.
- **Predecessor:** production `schema_contract.version` 76, independently accepted ([AIR-943 evidence](../evidence/d1-migration/air-943-0076-apply-2026-12-14.md)). The file refuses any other version, a missing table or an index that already exists.
- **Pins:** SHA-256 `f6d8219db127b93358d407c550dae0d5383fffbab13d8422dc92f388537c406a`, git blob `1a45712b589e9bb0af8baf0227ea5c7f39af6bb3`. Recompute both from the merged bytes before use.
- **Controller / actor:** Optimization Controller accepts the readback. The Executor named on AIR-946 runs the apply only after a separate owner GO. This document does not name a command to run now.
- **Apply:** one atomic batch of the three statements, through the existing migration-window operator once its manifest includes this exact file, or the same guarded batch shape already used for a one-file additive index. Do not split the statements. Do not use `INDEXED BY` in serving SQL.
- **Readback:** version 77 and the note; one index whose `sqlite_master.sql` is the statement in the file; `catalog_enrichment_state` row count unchanged; no new enrichment row. A second apply and a predecessor other than 76 must refuse.
- **Recovery:** if the batch fails, read the version. Unchanged 76 means nothing landed. Version 77 with the index missing or extra is a stop: do not retry and do not drop objects without a new owner operation. Dropping the index is not a code rollback.

Offline proof: `tests/catalog-enrichment-repair-index-0077.mjs`. The serving query change to bounded per-pair seeks is a separate delivery after this apply: before the index, separate seeks scan the table once per pair.
