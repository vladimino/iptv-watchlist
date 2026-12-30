# Apply migration 0119 (Collections schema)

**Status: applied 30 December 2026 01:21 UTC ([evidence](../evidence/d1-migration/0119-apply-2026-12-30.md)); do not re-apply.** The Product Owner assigned number 0119 on 30 December 2026 (Madrid). The assignment, a merge and a deploy are not an apply: the apply needs its own owner approval. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 118 ([0118](../../migrations/0118_person_alias_original_index.sql), [evidence](../evidence/d1-migration/0118-apply-2026-12-28.md)).
- File [`migrations/0119_collections.sql`](../../migrations/0119_collections.sql): SHA-256 `f3be97b5f0f61ae42cc1de7de880d049aa703547456d26943f3e779a3d846f1b`, git blob `3b9151d405aeefabe596da5d0fc62b74b8135439`.
- The guard, eleven `CREATE TABLE`, seven `CREATE INDEX`, four `CREATE TRIGGER` and the version raise. Apply the whole file as one batch. Never run the statements one by one, because the guard stops the others only inside the same batch.
- Accountable Controller and execution actor: the Controller of the stream that delivers this file.
- Risk class: **compatible additive**. Every object is new and empty; no existing table, index, trigger or row changes except `schema_contract`. The triggers are on the new tables only. Serving code neither reads nor writes the new tables, so old code works before and after. No quiet window is needed. The cost is schema writes only; the production rows read and written are unknown until the apply reports them.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE name IN ('schema_contract_no_downgrade','person_record_alias_original','film') OR substr(name,1,10)='collection' ORDER BY name;
```

Expected: one row, `id` 1 and `version` 118; exactly `table film`, `index person_record_alias_original` and `trigger schema_contract_no_downgrade`, and no name that starts with `collection`. Stop on anything else. Check the SHA-256 of the file in the merged checkout and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0119_collections.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT type, name, sql FROM sqlite_master WHERE substr(name,1,10)='collection' ORDER BY type, name;
SELECT (SELECT COUNT(*) FROM collection)+(SELECT COUNT(*) FROM collection_source)+(SELECT COUNT(*) FROM collection_recommendation)+(SELECT COUNT(*) FROM collection_import) AS rows_present;
PRAGMA foreign_key_check('collection_recommendation');
```

Expected: `version` 119; 11 tables, 7 indexes and 4 triggers (`sqlite_autoindex_*` entries do not start with `collection`), each SQL equal to the file; `rows_present` 0; no foreign key violation. Record the bookmark, the reported rows read and written and the times, then update the [migration index](../../migrations/README.md), the [schema page](../reference/data/d1-schema.md#collections-migration-0119-applied-30-dec-2026) and add dated evidence.

## Recovery

A refused or failed batch leaves version 118 and no new object: find the cause before another attempt. After a successful apply nothing needs to be undone, because no code depends on the tables; removing them would be a forward migration with its own owner approval (the version never goes down). A code revert leaves the tables in place.

Offline proof: `tests/migration-0119-collections.mjs`.
