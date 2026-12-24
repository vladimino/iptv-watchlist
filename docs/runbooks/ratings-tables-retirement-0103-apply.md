# Retirement of `ratings_view` and `ratings_document`, migration 0103: apply plan (AIR-1040)

**Status: not applied.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete version 102 ([0102](channel-favourite-0102-apply.md)).
- File [`migrations/0103_retire_ratings_document_view.sql`](../../migrations/0103_retire_ratings_document_view.sql): SHA-256 `68f0a19a1947fc4cd12ada8c8328a469eb5cf497cc12462196e9dec29f4ee856`, git blob `3ad26a134a4c4555f09fef79613880a5a165ffb7`.
- Removes the tables `ratings_view` and `ratings_document`, their two implicit primary key indexes and the index `ratings_view_fact_key`. `ratings_domain_authority` and `ratings_domain_cas` stay: they are the serving marker and fence.
- Operator: the existing window operator, `--window v102`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.
- Accountable Controller: the AIR-1040 stream Controller; the owner gives the GO and accepts the outcome.

## Risk and compatibility

High impact by class (a `DROP TABLE`), with a bounded blast radius: both tables are empty and no runtime statement names either of them since AIR-1039. The serving check needs only the marker and CAS tables, so the deployed Worker behaves the same at version 102 and at version 103. The deployed Worker must contain AIR-1039 before the apply. No backfill, pipeline pause or quiet window.

The one-time operators of `0010`, `0011` and `0056` describe the schema of their own time; they are applied and are not to be run again.

## Preflight (read-only)

1. The delivered checkout is the merged `main`; the file digests above match; the deploy of a `main` with AIR-1039 succeeded.
2. Read-only D1 queries:

```sql
SELECT version FROM schema_contract WHERE id=1;                      -- 102
SELECT COUNT(*) FROM ratings_view;                                   -- 0
SELECT COUNT(*) FROM ratings_document;                               -- 0
SELECT type, name, tbl_name FROM sqlite_master
 WHERE tbl_name IN ('ratings_view','ratings_document')
    OR instr(lower(sql),'ratings_view') > 0 OR instr(lower(sql),'ratings_document') > 0;
-- exactly: the two tables, their two sqlite_autoindex rows and ratings_view_fact_key
```

3. Operator status (writes nothing): version 102, `chain.verified` true, `facts.family` = `{objects: 3, rows: 0}`, `filesPinned` true, decision `apply`.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v102 --status
```

## Apply (only after the owner GO)

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v102 --apply --through 103 --start 102 --confirm apply --manifest-sha256 <v102 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade. Keep the `bookmarkBefore` the operator reports.

## Readback

1. Operator status: version 103, verified chain, `facts.family` = `{objects: 0, rows: null}`, decision `already_at_target`.
2. The `sqlite_master` query above returns no row; `ratings_domain_authority` still holds its one row, `mode` `d1`, `cutover` `open`.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the bookmark, the batch `rows_written` where reported and the start and end times. Then update the [migration index](../../migrations/README.md) and add dated evidence.

## Stop and recovery

Stop on a live version other than 102, a row in either table (`tables_not_empty`), an unverified chain, an unexpected object naming either table, a digest mismatch or an ambiguous readback. The SQL guard itself aborts the whole batch in these schema and row cases.

Code rollback does not recreate the tables, and code older than AIR-1039 expects them: do not roll the Worker back past AIR-1039 after the apply. The version never goes back. Recreating the objects needs a new numbered file with its own GO (the `CREATE TABLE` statements of `0010` and the index of `0055`); it gives back **empty** tables only. No data is lost by the apply because none is there. A Time Travel restore would also revert unrelated later writes and is not part of this plan.

Offline proof: `tests/migration-0103-retire-ratings-document-view.mjs`, `tests/d1-migration-window-v102.mjs`.
