# Apply migration 0111 (Catalog Enrichment attention index, AIR-1181)

**Status: applied 26 December 2026 08:26 UTC, schema accepted the same day ([evidence](../evidence/d1-migration/air-1182-0111-apply-acceptance-2026-12-26.md)); do not re-apply.** The `?view=attention` answer is not yet checked. The apply used the D1 query API instead of the command below; the text below is the plan as approved. The Product Owner assigned number 0111 and gave GO for this production apply on 26 December 2026 ([record](https://github.com/vladimino/iptv-watchlist/pull/2332#issuecomment-8080861018)). The Controller applies it; merge and deploy never do. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 110 ([0110](background-pause-0110-apply.md); [acceptance of 26 Dec 2026](../evidence/d1-migration/schema-0108-0110-acceptance-2026-12-26.md)).
- File [`migrations/0111_catalog_enrichment_attention_index.sql`](../../migrations/0111_catalog_enrichment_attention_index.sql): SHA-256 `3e81a94747c4097ab6a5e726725a5769133a0f272fc4e391f283275979922ac2`, git blob `24c786c78fa639ec0260b4f9a8b91066863b2c90`.
- Three statements: the version guard, one `CREATE INDEX`, the version raise. No operator window: as for 0110, the whole file is applied as one batch. Never run the statements one by one, because the guard stops the other two only inside the same batch.
- Accountable Controller and execution actor: the AIR-1181 stream Controller.
- Risk class: compatible additive. One partial index; no table row other than `schema_contract` is written. Old and new code work before and after.
- Expected cost: the build reads `catalog_enrichment_state` once (local measurement: 82,301 rows read, 2,253 rows written for 80,000 state rows). The production size was not read. No pause or quiet window: a writer that runs at the same time waits or retries.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE name IN ('schema_contract_no_downgrade','background_pause','catalog_enrichment_state','catalog_enrichment_state_runnable','catalog_enrichment_state_attention') ORDER BY name;
```

Expected: one row, `id` 1 and `version` 110; four objects (`table background_pause`, `table catalog_enrichment_state`, `index catalog_enrichment_state_runnable`, `trigger schema_contract_no_downgrade`) and no `catalog_enrichment_state_attention`. Stop on anything else. Check the SHA-256 of the file in the merged checkout and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0111_catalog_enrichment_attention_index.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT sql FROM sqlite_master WHERE type='index' AND name='catalog_enrichment_state_attention';
EXPLAIN QUERY PLAN SELECT film_id,part,source,slot,status,reason,failure_class,failure_signature,failures,transport_streak,pending_since,retry_at,updated_at,film_json FROM catalog_enrichment_state INDEXED BY catalog_enrichment_state_attention WHERE status IN ('identity_disagreement','needs_attention','deferred_repair') ORDER BY updated_at DESC,film_id LIMIT 51;
```

Expected: `version` 111; the index SQL is the `CREATE INDEX` line of the file; the plan names `catalog_enrichment_state_attention` and has no `USE TEMP B-TREE`. Then `GET /api/admin/settings?view=attention` answers `available: true`. Record the bookmark, the reported rows read and written and the times, then update the [migration index](../../migrations/README.md) and add dated evidence.

## What changes after the apply

No Worker change or deploy is needed.

- The `attention` list of `/api/admin/settings` is read from the index, and `?view=attention` returns Films instead of `index_missing`.
- **The `due` count changes meaning, also below the cap.** The Worker switches to the bounded read of `catalog_enrichment_state_runnable` with `held=0`, so held rows are no longer counted in `due.films` or `due.oldestDueSince`. The number can drop right after the apply although no work was done.
- Above 5,000 rows the answer is marked `capped: true`, `films` is a lower bound and `oldestDueSince` is `null`.

## Rollback

A forward migration with `DROP INDEX catalog_enrichment_state_attention` (a separate owner GO; the version never goes down). The Worker then falls back by itself to the earlier read and the earlier `due` count, and `?view=attention` answers `index_missing`. No data is lost. A code revert leaves the index in place, which is harmless.

Offline proof: `tests/migration-0111-catalog-enrichment-attention-index.mjs`, `tests/catalog-enrichment-settings.mjs`.
