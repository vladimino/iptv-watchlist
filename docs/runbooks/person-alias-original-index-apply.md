# Apply migration 0118 (original-name index of the Person aliases)

**Status: applied 28 December 2026 16:26 UTC, schema 118. Do not re-apply** ([evidence](../evidence/d1-migration/0118-apply-2026-12-28.md)). The Product Owner assigned number 0118 and gave the apply GO on 28 December 2026. Merge and deploy never apply it. The procedure below is kept as the record of the operation; it follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 117 ([0117](../../migrations/0117_prediction_research_spend_collection.sql), applied 28 December 2026 14:01 UTC with an independent readback, [evidence](../evidence/d1-migration/0117-apply-2026-12-28.md)).
- File [`migrations/0118_person_alias_original_index.sql`](../../migrations/0118_person_alias_original_index.sql): SHA-256 `2937d30487cc6517a46055b1282f7aef9c8c2d4ce8e39290b3bb927100fd8925`, git blob `22c39511516518e68fdaf0deb85d27db67e8a305`.
- Three statements: the version guard, one `CREATE INDEX`, the version raise. Apply the whole file as one batch. Never run the statements one by one, because the guard stops the other two only inside the same batch.
- Accountable Controller and execution actor: the Controller of the stream that delivers this file.
- Risk class: **elevated** (large index build). The index covers every `person_record_alias` row. No table row other than `schema_contract` is written. Old and new code work before and after: no SQL changes, only the plan.

## Cost

Measured on the local D1 engine of workerd with synthetic rows. The production size of `person_record_alias` was not read.

| Operation | Without the index | With the index |
| --- | --- | --- |
| Build, 100,000 alias rows | | 203,743 rows read, 100,001 rows written, about 0.1 s locally |
| One alias insert | 3 rows written | 4 rows written |
| Change of `type` of one alias | | 2 rows written (row and index entry) |
| Change of `observed_at` only | | 1 row written |

The build therefore writes about one row per alias and reads about two. The index stores `record_id`, `kind`, the two ranks and the whole `value` (at most 300 characters) again, so the database grows by that much. A build that runs while a Person writer runs makes the writer wait or retry; choose a time without a running Person enrichment or identity operation.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE name IN ('schema_contract_no_downgrade','film_tmdb_collection_by_collection','person_record_alias','person_record_alias_by_person','person_record_alias_original') ORDER BY name;
SELECT COUNT(*) FROM person_record_alias;
```

Expected: one row, `id` 1 and `version` 117; four objects (`index film_tmdb_collection_by_collection`, `table person_record_alias`, `index person_record_alias_by_person`, `trigger schema_contract_no_downgrade`) and no `person_record_alias_original`. Stop on anything else. The count scans the table once; it states the expected write volume. Check the SHA-256 of the file in the merged checkout and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0118_person_alias_original_index.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT sql FROM sqlite_master WHERE type='index' AND name='person_record_alias_original';
EXPLAIN QUERY PLAN SELECT a.value,a.type,a.record_id FROM person_record m INNER JOIN person_record_alias a ON a.record_id=m.record_id WHERE m.person_id='person:tmdb_actor/190' AND a.kind='name' ORDER BY CASE WHEN a.record_id GLOB 'person:tmdb_*' AND a.value GLOB '*[А-Яа-яЁё]*' THEN 0 ELSE 1 END,CASE a.type WHEN 'original' THEN 0 WHEN 'credit' THEN 1 WHEN 'legacy' THEN 2 ELSE 3 END,a.record_id,a.value LIMIT 1;
```

Expected: `version` 118; the index SQL is the `CREATE INDEX` line of the file; the plan searches `a` with `person_record_alias_original (record_id=? AND kind=?)`. A temporary B-tree for the order over several member records is expected. Record the bookmark, the reported rows read and written and the times, then update the [migration index](../../migrations/README.md) and add dated evidence.

## What changes after the apply

No Worker change or deploy is needed. The original-name choice of a Person stays the same and reads fewer alias rows. Because the new index also starts with `record_id, kind`, SQLite uses it for other lookups by record and kind too; those that need an order state it.

## Rollback

A forward migration with `DROP INDEX person_record_alias_original` (a separate owner GO; the version never goes down). No data is lost. A code revert leaves the index in place, which is harmless.

Offline proof: `tests/migration-0118-person-alias-original-index.mjs`.
