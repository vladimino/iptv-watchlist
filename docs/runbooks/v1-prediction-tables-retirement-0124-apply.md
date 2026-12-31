# Apply migration 0124 (retire the unread prediction tables)

**Status: applied on 31 December 2026 ([evidence](../evidence/d1-migration/air-893-0124-apply-2026-12-31.md)). Do not run it again.** The steps below are the procedure as reviewed; the evidence records where the execution differed. The Product Owner assigned number 0124 on 31 December 2026. The assignment, a merge and a deploy are not an apply: the apply needed its own owner operation approval. It followed the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, applied and accepted version 123.
- File [`migrations/0124_retire_v1_prediction_tables.sql`](../../migrations/0124_retire_v1_prediction_tables.sql): SHA-256 `252fa76f16dc9aa03a3f10774702fecda700ba928bc4f5f5f5a3829db0a0337d`, git blob `3a3f16a485e282bbde7aab3e16cccf98eadbb833`.
- The guard, three `DROP TABLE` (the three `prediction_serving_closes_prediction_queue_*` triggers of `0109` go with `prediction_queue`) and the version raise. Apply the whole file as one batch; never statement by statement.
- Accountable Controller and execution actor: the Controller of the Predictions stream (the coordinating Claude Code session of AIR-893).
- Expected write set: the three tables with every row they hold at the precheck (the sum of the three counts below), their two primary key indexes, the three triggers, and one updated `schema_contract` row. No other row changes. The cost is that row count; record it before the apply and the rows read and written the API reports after it.
- Risk class: **destructive**. All rows of the three tables are dropped **without an archive**. Only a whole-database Time Travel restore brings them back, and it also reverts every later write. The immutable R2 bodies the rows name are not touched.
- **Order:** the Worker that does not list `prediction_queue` as required (the code delivery of AIR-893 before this file) must be deployed and verified first. An older Worker refuses the whole prediction domain (`prediction_domain_unavailable`) once the table is gone. After the apply do not roll the Worker back past that code.
- The finished cutover operator scripts (discovery, prediction domain, published EPG, ratings domain) still list `prediction_queue` as a prerequisite; after the apply they would report it missing and must not be re-run as they are. Do not apply while a prediction run holds the runner lease (precheck below).
- `scripts/d1-migration-window-production.mjs` still names `prediction_queue` in `PREDICTION_PRESERVED`. It belongs to the earlier migration windows and is not used for this apply; it counts only tables that exist, so after the apply its facts simply have no `prediction_queue` entry.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name, tbl_name FROM sqlite_master WHERE tbl_name IN ('prediction_current','prediction_history','prediction_queue') ORDER BY type, name;
SELECT type, name FROM sqlite_master
WHERE tbl_name NOT IN ('prediction_current','prediction_history','prediction_queue') AND sql IS NOT NULL
  AND (instr(lower(sql),'prediction_current')>0 OR instr(lower(sql),'prediction_history')>0 OR instr(lower(sql),'prediction_queue')>0);
SELECT (SELECT COUNT(*) FROM prediction_current) AS prediction_current, (SELECT COUNT(*) FROM prediction_history) AS prediction_history, (SELECT COUNT(*) FROM prediction_queue) AS prediction_queue;
SELECT name, expires_at, expires_at > CAST(strftime('%s','now') AS INTEGER) * 1000 AS live FROM prediction_lease;
```

Expected: version 123; the three tables, their `sqlite_autoindex_*` entries and the three queue triggers only; the third query returns no row; the last query returns no row with `live` = 1. A live lease (a run in progress) stops the operation: wait for it to end and run the precheck again. Record the row counts. Check the SHA-256 of the file in the merged checkout, the deployed Worker version and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0124_retire_v1_prediction_tables.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE tbl_name IN ('prediction_current','prediction_history','prediction_queue');
SELECT mode, writes FROM prediction_domain_authority WHERE id=1;
```

Expected: `version` 124; the second query returns no row; the marker is unchanged. Check that one Film page still shows its prediction. Record the bookmark, rows and times, then update the [migration index](../../migrations/README.md), the [schema page](../reference/data/d1-schema.md#retired-prediction-tables-migration-0124) and add dated evidence.

## Recovery

A refused or failed batch leaves version 123 and all objects: find the cause first. After a successful apply the tables can be recreated only by a new forward migration, empty. Restoring rows needs a whole-database Time Travel restore under its own owner approval.

Offline proof: `tests/migration-0124-retire-v1-prediction-tables.mjs`.
