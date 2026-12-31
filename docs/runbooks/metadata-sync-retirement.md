# `metadata_sync` and R2 mirror retirement (AIR-820 and AIR-821, ADR 0244 D8d2 and D8d3)

**State:** the writers were retired by AIR-820 under the owner GO of 29 December 2026 ([evidence](../evidence/catalog-enrichment/air-820-metadata-sync-retirement-2026-12-29.md)); the two-run acceptance passed on 31 December 2026 ([evidence](../evidence/catalog-enrichment/air-820-metadata-sync-retirement-acceptance-2026-12-31.md)). AIR-821 removed the code. The R2 objects `metadata.json`, `titles.json` and `people.json` are **not deleted** by any code change.

## What no longer exists

- The `metadata` sync stage, `POST /api/sync/metadata` and the constant `METADATA_SYNC_RETIRED`. Every run starts at `epg` with members built from canonical D1.
- `src/metadata-cache.js`, the operator `scripts/metadata-cache-production.mjs`, and every read or write of the three objects, including the offline snapshot, reconcile and local-fixture inputs.
- The diagnostics export keeps the record names `metadata.json` and `titles.json`; their values come from canonical D1.

Unchanged: the D1 tables `metadata_cache`, `metadata_cache_authority`, `metadata_cache_cas`, the migrations, stored receipts, and `src/canonical-metadata-sync-producer.js` with its `metadata_sync` registration (Discovery admission uses its projection helpers).

**Accepted loss (census of 27 December 2026):** no facts, credits, original title or Russian title existed only in the cache for current members. 22 cache aliases (21 films) that had matched a programme showing were copied to `film_alias` (kind `title`) that day with owner approval. The other cache-only aliases are deliberately dropped and are no longer EPG search keys; a same-day `SELECT` count found about 12,000 alias strings across 363 current members.

## Rollback boundary

Reverting the constant `METADATA_SYNC_RETIRED` is no longer possible: the constant and the stage are gone. Returning them would mean reverting the AIR-821 change, which is not a supported rollback once an object is deleted. Code rollback does not restore a deleted object.

## Deleting the objects

The owner decided on 31 December 2026 that no copy is kept, so deletion cannot be undone. That decision is not a GO to delete. Each object needs its own owner GO, in the order `people.json`, then `titles.json`, then `metadata.json`, after the AIR-821 code change is merged and deployed. Before each one, confirm the exact key and that no reader or writer remains; after it, read back that the key is absent. Do not delete any other key.
