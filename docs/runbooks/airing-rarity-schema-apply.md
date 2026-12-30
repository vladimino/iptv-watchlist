# Apply migration 0122 (Airing Rarity schema)

**Status: applied 30 December 2026** ([evidence](../evidence/d1-migration/air-1269-0122-apply-2026-12-30.md)); do not run again. The Product Owner assigned number 0122 on 30 December 2026 and approved applying it to production after the merge and the deploy. A merge and a deploy are not an apply. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, applied and accepted version 121 ([runbook](v1-show-tables-retirement-0121-apply.md), [evidence](../evidence/d1-migration/air-860-0121-apply-2026-12-30.md)).
- File [`migrations/0122_airing_rarity.sql`](../../migrations/0122_airing_rarity.sql): SHA-256 `a368c3b38d9eb1face9f11a0e3d941f50cbf1cff0f98eda20721447ce90d2503`, git blob `ba7752cc35f991de16dfc0fe378b96aaee4ab87c`.
- The guard, two `CREATE TABLE`, one `CREATE INDEX` and the version raise. Apply the whole file as one batch. Never run the statements one by one, because the guard stops the others only inside the same batch.
- Accountable Controller and execution actor: the Controller of the stream that delivers this file.
- Risk class: **compatible additive**. Both tables and the index are new and empty; no existing table, index, trigger or row changes except `schema_contract`. No quiet window is needed. The cost is schema writes only; the production rows read and written are unknown until the apply reports them.
- Compatibility: the delivered Worker works before and after. With the tables present and empty, the hourly maintenance step returns `not_filled` and writes nothing, the notification step writes no rare reason, and a rarity filter stays unavailable (the reason changes from `schema_absent` to `not_filled`). An operator history repair ([attach](airing-history-attach.md), [backfill](airing-history-backfill.md)) starts to hold the state: it creates the state row and may add `stale` rows. Do not run one during the apply.

Applying the schema does not fill or activate the projection: the [fill](airing-rarity-backfill.md) and the [activation](airing-rarity-activation.md) need their own approvals.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE name IN ('schema_contract_no_downgrade','published_film_show') OR lower(name) IN ('film_airing_rarity','film_airing_rarity_state','film_airing_rarity_by_latest_day') ORDER BY name;
```

Expected: one row, `id` 1 and `version` 121; exactly `trigger schema_contract_no_downgrade`. Stop on anything else. Check the SHA-256 of the file in the merged checkout and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0122_airing_rarity.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT type, name, sql FROM sqlite_master WHERE name IN ('film_airing_rarity','film_airing_rarity_state','film_airing_rarity_by_latest_day') ORDER BY name;
SELECT (SELECT COUNT(*) FROM film_airing_rarity) AS rarity_rows, (SELECT COUNT(*) FROM film_airing_rarity_state) AS state_rows;
```

Expected: `version` 122; table `film_airing_rarity`, index `film_airing_rarity_by_latest_day` and table `film_airing_rarity_state`, each SQL equal to the file; `rarity_rows` 0 and `state_rows` 0. Record the bookmark, the reported rows read and written and the times, then update the [migration index](../../migrations/README.md), the [schema page](../reference/data/d1-schema.md#airing-rarity-projection-migration-0122) and add dated evidence.

## Recovery

A refused or failed batch leaves version 121 and no new object: find the cause before another attempt. After a successful apply nothing needs to be undone, because the empty tables are inert. A code rollback leaves them; removing them would be a forward migration with its own owner approval (the version never goes down).

Offline proof: `tests/migration-0122-airing-rarity.mjs`; the column constraints and query plans of the same text are in `tests/staged-film-airing-rarity.mjs`.
