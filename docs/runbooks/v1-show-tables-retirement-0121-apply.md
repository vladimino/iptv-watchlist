# Apply migration 0121 (retire the unused v1 show tables)

**Status: applied 30 December 2026** ([evidence](../evidence/d1-migration/air-860-0121-apply-2026-12-30.md)); do not run again. The Product Owner assigned number 0121 on 30 December 2026. The assignment, a merge and a deploy are not an apply: the apply needs its own owner operation approval. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, applied and accepted version 120 ([runbook](film-release-apply.md)).
- File [`migrations/0121_retire_v1_show_tables.sql`](../../migrations/0121_retire_v1_show_tables.sql): SHA-256 `0785e3717f2cf36c4ad14e8453fb29b6acd80ad9c082dff88999f97355bac82b`, git blob `e42082e8739753390db82d41862d6b7429e5c03d`.
- The guard, one `DROP VIEW`, three `DROP TABLE` (the index `film_show_by_generation` goes with `film_show`) and the version raise. Apply the whole file as one batch. Never run the statements one by one, because the guard stops the others only inside the same batch.
- Accountable Controller and execution actor: the Controller of the stream that delivers this file.
- Risk class: **destructive**. All rows of the three tables are dropped **without an archive** (owner decision, 30 December 2026). They can be brought back only by a whole-database Time Travel restore, which also reverts every later write.
- Compatibility: the Worker names none of the dropped objects, so it works before and after. Deploy the code of AIR-860 before the apply: the previous Film merge writer reads `film_generation` and `film_epg_last_airing` and would fail without them. Do not roll the Worker back past that code after the apply.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN ('published_film_show','film_show','film_generation','film_epg_last_airing') ORDER BY type, name;
SELECT type, name FROM sqlite_master
WHERE name NOT IN ('published_film_show','film_show','film_generation','film_epg_last_airing','film_show_by_generation') AND sql IS NOT NULL
  AND (instr(replace(replace(replace(lower(sql),'film_show_episode',''),'stage_film_show',''),'film_show_count',''),'film_show')>0
    OR instr(replace(lower(sql),'stage_film_generation',''),'film_generation')>0
    OR instr(lower(sql),'film_epg_last_airing')>0);
SELECT (SELECT COUNT(*) FROM film_show) AS film_show, (SELECT COUNT(*) FROM film_generation) AS film_generation, (SELECT COUNT(*) FROM film_epg_last_airing) AS film_epg_last_airing, (SELECT MAX(airing_ms) FROM film_epg_last_airing) AS latest_airing_ms;
```

Expected: version 120; the view, the three tables, `film_show_by_generation` and `sqlite_autoindex_*` entries only; the third query returns no row. Record the row counts. **Stop and report to the owner** if a count is higher than at the previous observation or the newest airing is newer than the end of October 2026: that would mean a writer still exists. Check the SHA-256 of the file in the merged checkout and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0121_retire_v1_show_tables.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE name IN ('published_film_show','film_show','film_generation','film_epg_last_airing','film_show_by_generation');
SELECT name FROM sqlite_master WHERE name IN ('film_show_episode','stage_film_show','stage_film_generation','programme_generation','published_generation') ORDER BY name;
```

Expected: `version` 121; the second query returns no row; the third returns all five names. Record the bookmark, the reported rows read and written and the times, then update the [migration index](../../migrations/README.md), the [schema page](../reference/data/d1-schema.md#retired-v1-show-tables-migration-0121) and add dated evidence.

## Recovery

A refused or failed batch leaves version 120 and all five objects: find the cause before another attempt. After a successful apply the objects can be recreated only by a new forward migration, empty. Restoring rows needs a whole-database Time Travel restore under its own owner approval.

Offline proof: `tests/migration-0121-retire-v1-show-tables.mjs`.
