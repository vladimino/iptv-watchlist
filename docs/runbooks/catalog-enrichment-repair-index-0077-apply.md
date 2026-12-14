# Catalog Enrichment repair index, migration 0077: apply package (prepared, not applied)

**Status:** applied to production D1 `iptv` on 14 Dec 2026 at 20:13:06 UTC, v76 to v77 ([evidence](../evidence/d1-migration/air-946-0077-apply-2026-12-14.md)). The owner assigned **0077** and later gave the exact apply GO (recorded by the Controller on [AIR-946](https://trello.com/c/HMHo39uc), 14 Dec 2026). **No repeat is authorized.** A deploy applies nothing. Code rollback does not drop the index. The procedure below is the record of the operation that ran.

[`migrations/0077_catalog_enrichment_repair_index.sql`](../../migrations/0077_catalog_enrichment_repair_index.sql) guards a complete version 76, creates `catalog_enrichment_state_repair (part, source, updated_at) WHERE status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL`, and raises the version to 77. It inserts no enrichment row and updates none.

## Package

- **Class:** compatible additive. One partial index. The build reads `catalog_enrichment_state` once. Offline `dbstat` on 45,001 rows was 4 KiB with no deferred rows and 120 KiB with 2,400 deferred rows. Index maintenance is paid when a row enters, leaves or changes a key of that predicate. No quiet window and no enrichment pause: the file does not rewrite enrichment rows, and the operator does not compare the enrichment row count. Re-read the live lease and confirm no other schema writer is in progress. Live cardinality is a status fact, not a stop by itself.
- **Target:** production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, the constant `PRODUCTION_DATABASE_ID` in `scripts/published-epg-production.mjs`. The transport checks account, UUID and name before any statement.
- **Predecessor:** production `schema_contract.version` 76, independently accepted ([AIR-943 evidence](../evidence/d1-migration/air-943-0076-apply-2026-12-14.md)), and the v76 reference catalogue with the repair index absent. The file and the in-batch guard refuse any other version and an index that already exists.
- **Pins:** file SHA-256 `f6d8219db127b93358d407c550dae0d5383fffbab13d8422dc92f388537c406a`, git blob `1a45712b589e9bb0af8baf0227ea5c7f39af6bb3`. Manifest SHA-256 `aed2fd7565f37f3fd03496ed0a42bed5a57e6a8106a386db25f6b4e59618ed0e`. v76 reference SHA-256 `170812e593a3cc38aeb08873258323edbd8ef1fc12d95bcc10bfff628315cba4`. Recompute the operator SHA-256 from `status` on the exact merged tree; a stale digest refuses the apply.
- **Controller / actor:** Optimization Controller accepts the readback. The Executor named on AIR-946 runs the apply only after a separate owner GO. This document does not authorize that run.
- **Path:** `scripts/d1-migration-window-production.mjs`, window `v76`, one file, target 77.

```
node scripts/d1-migration-window-production.mjs --status --target iptv --window v76
node scripts/d1-migration-window-production.mjs --apply --target iptv --window v76 --through 77 --start 76 --confirm apply --manifest-sha256 aed2fd7565f37f3fd03496ed0a42bed5a57e6a8106a386db25f6b4e59618ed0e --operator-sha256 <digest printed by status>
```

`status` is read-only. `apply` sends one atomic batch: the in-batch guard (exactly one contract row at version 76 and the index absent), then the three statements of the numbered file unchanged. There is no parameter binding. There is no blind retry.

- **Landing:** `landed` is version 77, one contract row, the v76 chain verified (the accepted `canonical_producer_chain` alternate included) and `catalog_enrichment_state_repair` present with the reference fingerprint. `not_landed` is version 76, the same verified catalogue and the index absent. Version 76 with the index present, or version 77 without that index or with a different definition, is `unknown`. A rejected batch that stays `not_landed` reports no write. Unknown and a landed invariant failure are stops (`retry: false`).
- **Readback:** version 77 and the 0077 note; the chain matches the v76 reference at 77; the index `sqlite_master.sql` is the statement in the file. Do not require the enrichment row count to match the preflight. `status --window v76` at version 77 reports `already_at_target` and writes nothing. Replaying the original apply command with `--start 76` after the version is already 77 refuses with `start_mismatch` before any write. Both outcomes are a no-write refusal.
- **Recovery:** if the batch fails, read the version and the index. Unchanged 76 with the index absent means nothing landed. Anything else is a stop: do not retry and do not drop the index without a new owner operation. Dropping the index is not a code rollback.

Offline proof: `tests/catalog-enrichment-repair-index-0077.mjs` and `tests/d1-migration-window-v76.mjs`. The serving query change to bounded per-pair seeks is a separate delivery after this apply: before the index, separate seeks scan the table once per pair.
