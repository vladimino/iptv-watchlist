# Apply the catalogue removal decisions (migration 0113)

**Status: applied 26 Dec 2026; do not re-apply.** Sent through the D1 query API, not with the command below, and read back by the applying session only; a second-session readback is pending ([evidence](../evidence/d1-migration/air-1195-0113-apply-2026-12-26.md)). Design: ADR 0311 ([PR 2372](https://github.com/vladimino/iptv-watchlist/pull/2372)). Merge and deploy change nothing in D1.

Class: compatible additive (one empty table, one index, five triggers, one view; no existing object or row changes). Stream Controller and executor are named with the apply GO.

## Before

1. The pull request with the file is merged and **that merge commit is deployed**: the required post-merge jobs succeeded. Apply only after that.
2. From the merged checkout record the SHA-256 and git blob of [`migrations/0113_film_catalog_removal.sql`](../../migrations/0113_film_catalog_removal.sql) and compare them with the pull request.
3. Predecessor: version 112. Read `SELECT id,version FROM schema_contract`; stop unless it is the one row 1 and 112.
4. No object with the new names: `SELECT name FROM sqlite_master WHERE name='film_removed' OR substr(name,1,29)='film_catalog_removal_decision'` returns no row.
5. The owner's GO for this apply.
6. Record the Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

No quiet window is needed: nothing writes the new objects. A remote `--file` runs through the D1 import path, which does not answer other requests while it runs; the file only creates empty objects and updates one row, so choose a quiet moment all the same.

## Apply

One attempt:

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0113_film_catalog_removal.sql
```

On a failed or unclear answer, read back before anything else. Do not retry blindly.

## Read back

A session other than the applying one reads, and records with the time:

```sql
SELECT version FROM schema_contract WHERE id=1;                      -- 113
SELECT type,name FROM sqlite_master WHERE sql IS NOT NULL
  AND (name='film_removed' OR substr(name,1,29)='film_catalog_removal_decision') ORDER BY type,name;  -- 8 objects
SELECT COUNT(*) FROM film_catalog_removal_decision;                  -- 0
```

The eight objects: the table, the index, the view and five triggers. Then update [the migration registry](../../migrations/README.md) and add the evidence.

## Rollback

Forward only. The version never goes back and a code revert does not remove the objects; empty, they are inert. Removing them is a new migration with its own GO. A Time Travel restore would also undo unrelated later writes and is not the rollback.
