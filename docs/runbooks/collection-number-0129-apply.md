# Collection numbers, migration 0129: apply plan (AIR-1262)

**Status: prepared, not applied.** The owner assigned number 0129 on 2 January 2027. Assignment, merge and deploy are not an apply GO.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, **applied and accepted** version 128 ([0128](film-stale-prediction-input-0128-apply.md)).
- File [`migrations/0129_collection_number.sql`](../../migrations/0129_collection_number.sql): SHA-256 `23a1ebd9dc3760b288675b9a4b8ba86cd996f87f44f2493ad7469cf4e01c7cb1`, git blob `152f5362b40ab47960d0fce77c461b39e66bfc70`.
- Execution actor and accountable Controller: those of the AIR-1262 stream, after the owner GO.
- Risk class: elevated (one column and a trigger on a written table, one fill of at most 500 rows).

## Code order

Deploy first. The code asks `schema_contract.version`: below 129 it names no number and every link keeps the `collection:<uuid>` form; from 129 it switches without another deploy (only a positive answer is cached). Older code keeps working after the apply: the trigger numbers its inserts.

## Preflight (read-only)

Check the SHA-256 of the file in the merged checkout and that the deployed Worker contains this release. Record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

```sql
SELECT version FROM schema_contract WHERE id=1;                                    -- 128
SELECT COUNT(*) FROM sqlite_master WHERE name='collection_number_sequence';        -- 0
SELECT COUNT(*) FROM pragma_table_info('collection') WHERE name='number';          -- 0
SELECT COUNT(*) FROM collection;                                                   -- record as N
```

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0129_collection_number.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the preflight again and report before any retry. No restore and no downgrade.

## Readback

```sql
SELECT version FROM schema_contract WHERE id=1;                                    -- 129
SELECT COUNT(*), COUNT(number), MIN(number), MAX(number) FROM collection;          -- N, N, 1, N
SELECT last FROM collection_number_sequence WHERE id=1;                            -- N
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND instr(name,'collection_number_')=1; -- 3
SELECT number, created_at, id FROM collection ORDER BY number;                     -- creation order
```

A collection created or deleted between preflight and readback changes N or leaves a gap; explain it before accepting. Then update the [migration index](../../migrations/README.md) and add dated evidence.

## Stop and recovery

Stop on a live version other than 128, a failed preflight line or an ambiguous readback. The SQL guard aborts the whole batch. A partly applied file leaves the version at 128, so the code shows no number; the file then refuses to run again if the sequence table exists, and recovery is forward by a new numbered file.

Offline proof: `tests/collection-number.mjs`.
