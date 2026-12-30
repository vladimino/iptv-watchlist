# Apply migration 0120 (release facts and the release part)

**Status: applied 30 December 2026, do not re-apply** ([evidence](../evidence/d1-migration/0120-apply-2026-12-30.md)). The Product Owner assigned number 0120 on 30 December 2026. Assignment is not an apply GO. Merge and deploy never apply it; the apply needs its own owner operation approval. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). 0119 is applied and accepted ([evidence](../evidence/d1-migration/0119-apply-2026-12-30.md)).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, applied and accepted version 119.
- File [`migrations/0120_film_release.sql`](../../migrations/0120_film_release.sql): SHA-256 `abf85978cdef7672012e8d1c240a358d570e25ff79f254c909eee738e39e3a92`, git blob `fc29088384bac19ab5d065291ca91279a8cd2d03`.
- 14 statements: the version guard, the rebuild of `catalog_enrichment_state` (copy aside, drop, create, copy back, drop the copy, six indexes), `CREATE TABLE film_release`, the version raise. Apply the whole file as one batch. Never run the statements one by one.
- Accountable Controller and execution actor: the Controller of the stream that delivers this file.
- Risk class: **elevated** (rebuild of a live table). Inert: no seed, no backfill, no trigger, no writer. No Worker change is needed before or after.

## Compatibility

| Code | Schema 119 | Schema 120 |
| --- | --- | --- |
| Current code | serving now | same statements, rows and query plans (`tests/migration-0120-film-release.mjs`) |
| The later release writer (not delivered) | must do nothing without the schema | creates `release` rows and `film_release` rows |

The writer's delivery must state what a code rollback does with `release` rows it has already written: today's code would treat a `due` one as part work.

## Cost

Measured on the local D1 engine of workerd with 92,000 synthetic rows (23,000 Films, four parts each, about 53 MB). Production held 91,886 rows on 26 December 2026 ([evidence](../evidence/d1-migration/air-1182-0111-apply-acceptance-2026-12-26.md)); its row width, index membership and timing were not measured.

| Measure | Local value |
| --- | --- |
| Rows read | about 1.13 million |
| Rows written | about 292,000 (copy aside 92,000; copy back 184,000; indexes about 16,000) |
| Duration | about 1.5 s |
| Database size after | unchanged |

On Workers Paid these amounts are far inside the included allowance. During the batch the table exists twice, so allow free space of about one table copy.

## Quiet window

The file is one transaction, so no writer can see the table missing and a write is either before or after it. The database may refuse or queue other requests while the batch runs, so choose a moment with little traffic; pause nothing and change no flag for it.

- The Worker crons are `8 * * * *`, `1-59/2 * * * *`, `30 * * * *` and `11-59/15 * * * *`. Start in an even minute, at least two minutes away from minutes 08, 11, 26, 30, 41 and 56.
- No live Catalog Enrichment lease (precheck), and no owner operation that writes this table running.
- Read the Scheduled Task registry live and keep clear of a running or imminent task.

A tick that hits the batch fails and the next tick does the work again. If the window cannot be met, wait for the next one.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_state');
SELECT type, name FROM sqlite_master WHERE tbl_name='catalog_enrichment_state' ORDER BY type, name;
SELECT name FROM sqlite_master WHERE name IN ('schema_contract_no_downgrade','film_release','catalog_enrichment_state_copy','catalog_enrichment_state_recheck') ORDER BY name;
SELECT type, name, sql FROM sqlite_master WHERE name='catalog_enrichment_state' OR tbl_name='catalog_enrichment_state' OR (type='trigger' AND instr(sql,'catalog_enrichment_state')>0);
SELECT part, status, COUNT(*) FROM catalog_enrichment_state GROUP BY part, status ORDER BY part, status;
SELECT COUNT(*), MIN(rowid), MAX(rowid), SUM(rowid), SUM(held), SUM(length(updated_at)+COALESCE(length(film_json),0)+COALESCE(length(expected_json),0)) FROM catalog_enrichment_state;
SELECT lease_until FROM projection_run WHERE projection='catalog_enrichment';
```

Expected: version 119; 27 columns; the table, `sqlite_autoindex_catalog_enrichment_state_1` and the five indexes `runnable`, `anchor`, `repair`, `occupancy`, `attention`, no trigger on the table; of the four names only `schema_contract_no_downgrade`; no live lease. Stop on anything else. Keep the object SQL and the counts as the before-image. Check the SHA-256 of the file in the merged checkout and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0120_film_release.sql
```

While wrangler imports a file, D1 may not serve other queries: expect site requests to fail for a short time.

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry.

## Readback (read only)

Run the precheck queries again, then:

```sql
SELECT id, version, note FROM schema_contract;
SELECT COUNT(*) FROM catalog_enrichment_state WHERE recheck_at IS NOT NULL OR part='release';
SELECT COUNT(*) FROM film_release;
PRAGMA foreign_key_check(catalog_enrichment_state);
```

Expected: version 120; 28 columns with `recheck_at` last; the five index statements unchanged and `catalog_enrichment_state_recheck` added; the four scope and membership triggers unchanged; the table SQL differs by `'release'` and `recheck_at`; both counts 0; no foreign key violation. The counts of the before-image are equal unless a Worker write ran between the reads; explain any difference by that write or treat it as a failure. After the next natural Catalog Enrichment run, check that it finished as before. Record the bookmark, rows read and written and the times, then update the [migration index](../../migrations/README.md) and add dated evidence.

## Recovery

A failed batch changes nothing. After a committed apply there is no downgrade: a defect is repaired by a forward migration (a separate owner GO). Time Travel restore to the bookmark would discard every later write of the whole database and is the last resort, only with the owner's separate approval. A code revert leaves the schema in place, which current code already tolerates.

Offline proof: `tests/migration-0120-film-release.mjs`.
