# Retirement of the legacy projector tables, migration 0104: apply plan (AIR-1065)

**Status: applied; do not re-apply.** There is no dated 0104 apply record in the repository; the [0105 apply evidence](../evidence/d1-migration/air-1134-0105-apply-2026-12-25.md) shows version 104 with a verified chain before that apply. The text below is the plan. Present schema state is read live.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete version 103 ([0103](ratings-tables-retirement-0103-apply.md), AIR-1040), applied on 24 Dec 2026 ([record](../evidence/d1-migration/air-1040-0103-apply-2026-12-24.md)).
- File [`migrations/0104_retire_legacy_projector_tables.sql`](../../migrations/0104_retire_legacy_projector_tables.sql): SHA-256 `cc67d32939b93c7846bf28f217f4026ad33a7ee2119b46859094b3d8cdcbaf01`, git blob `3d1eefc1fbe29ab7939e97269f35f4af474b9208`.
- Removes the tables `projector_window`, `projection_state` (with its implicit primary key index) and `projection_fence`, all their rows, and the row `projection = 'enrichment'` of `projection_run`. **`projection_run` is live and stays** with every other row.
- Operator: the existing window operator, `--window v103`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.
- Accountable Controller: the AIR-1065 stream Controller; the owner gives the GO and accepts the outcome.

## Risk, compatibility and cost

**High impact** by class (destructive). The removed data has no reader: the code names none of the three tables since AIR-1063 and AIR-1064, and every remaining reader of the `enrichment` row treats a missing row as free. The Worker therefore behaves the same at version 103 and 104. No backfill and no pipeline pause.

Code rollback: code from before AIR-1064 treats an absent window table as no window, and code from before AIR-1063 calls none of the dropped-table readers. A migration-window operator from before AIR-1064 stops as `state_unreadable`, which is fail-closed.

Cost: `projection_state` held 67702 rows when read on 24 Dec 2026. The repository has no measurement of what D1 bills for `DROP TABLE`, and the Cloudflare documentation read for this plan does not state it. Treat up to about 140 000 rows written (rows and primary key entries, one time) as the bound; that is below 0.3% of the 50 million included per month. The documented warning about large `UPDATE` or `DELETE` statements concerns hundreds of thousands of rows or more; the offline test drops 70 000 rows, which proves the SQL, not D1 duration. A statement that exceeds a limit fails the whole batch.

## Preflight (read-only)

1. The delivered checkout is the merged `main`; the file digests above match; the deploy of a `main` with AIR-1063 and AIR-1064 succeeded.
2. No Workflow instance started by code older than those two deliveries is still running (Controller check; the operator cannot see Workflow instances).
3. Read-only D1 queries:

```sql
SELECT version FROM schema_contract WHERE id=1;                      -- 103
SELECT id, state, expires_at FROM projector_window;                  -- one row, idle (or expired)
SELECT COUNT(*) FROM projection_state;                               -- record it (67702 on 24 Dec 2026)
SELECT COUNT(*) FROM projection_fence;                               -- 0
SELECT projection, lease_id, lease_until FROM projection_run ORDER BY projection;  -- record the names
SELECT type, name, tbl_name FROM sqlite_master
 WHERE tbl_name IN ('projector_window','projection_state','projection_fence')
    OR instr(lower(sql),'projector_window') > 0 OR instr(lower(sql),'projection_state') > 0
    OR instr(lower(sql),'projection_fence') > 0;
-- exactly: the three tables and sqlite_autoindex_projection_state_1
```

4. Operator status (writes nothing): version 103, `chain.verified` true, `facts.family.tables` 3, `fenceRows` 0, `windowOpen` 0, `enrichmentLeaseLive` 0, `filesPinned` true, decision `apply`.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v103 --status
```

## Apply (only after the owner GO)

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v103 --apply --through 104 --start 103 --confirm apply --manifest-sha256 <v103 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade. Keep the `bookmarkBefore` the operator reports.

## Readback

1. Operator status: version 104, verified chain, `facts.family.tables` 0, `enrichmentRows` 0, `keptProjections` holds every name recorded in the preflight except `enrichment`, decision `already_at_target`.
2. The `sqlite_master` query above returns no row.
3. The next natural enrichment, Discovery and EPG runs finish as before.
4. A lost response or unreadable readback is never read as not landed. If the operator reports `lost_response_not_landed`, read the status again later before treating it as final: it rests on a single readback.
5. The outcome record keeps the bookmark, the batch `rows_written` where reported and the start and end times. Then update the [migration index](../../migrations/README.md) and add dated evidence.

The operator compares the **names** of the other `projection_run` rows before and after, not their content: live writers renew leases and summaries at any moment. That the batch changes no other row is proven offline.

## Stop and recovery

Stop on a live version other than 103, `projector_window_open`, `projection_fence_not_empty`, `enrichment_lease_held`, an unverified chain, an unexpected object naming a dropped table, a digest mismatch or an ambiguous readback. The SQL guard itself aborts the whole batch on a wrong version or predecessor shape, an open window, a non-empty fence, a held lease or an object naming a dropped table; an unverified chain, a digest mismatch and an ambiguous readback are stops for the operator and the Controller, not for the SQL.

The version never goes back. Recreating the tables needs a new numbered file with its own GO (only the `CREATE TABLE` statements of the three dropped tables from `0004` and `0018`, never their `projection_run` or version statements) and gives back **empty** tables (the window would need its one `idle` row). The removed rows are not restored by it. They have no reader, so no export is planned. A Time Travel restore would also revert unrelated later writes and is not part of this plan.

Offline proof: `tests/migration-0104-retire-legacy-projector-tables.mjs`, `tests/d1-migration-window-v103.mjs`.
