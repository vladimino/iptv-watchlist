# AIR-714: offline proof of migration 0057

29 Nov 2026. Scratch SQLite only. No production read, no production write, no apply to D1 `iptv`.

## What was run

`node tests/migration-0057-event-publication.mjs` on the repository chain through `0056`, then `migrations/0057_event_publication.sql`.

## What it shows

- Version 56 accepts the file and becomes 57. Version 55, a missing contract row, a missing 0056 witness, a missing carrier, a `pub_mode` column already present, a taken name, a version already at 57, and a second apply all abort and leave the database byte-for-byte unchanged (dump compare). The version cannot move back to 56.
- A `letterboxd_slot` row, a `catalog_enrichment_tick` row and a `canonical_producer_outcome` row inserted before the file keep every previous column. `pub_mode` is NULL. Updating that NULL to `2` is refused.
- `readPublicationSchema` answers `absent` at version 56 only when the three carriers are tables, no `sqlite_master` row uses a reserved name (any type or target) and no `pub_mode` column is present. A view named `event_publication`, an index of the reserved name on another table, a missing carrier, a pre-57 partial table, a missing trigger, a same-named trigger on the wrong table, an index on the wrong keys, a length-only table, a `pub_mode` of type TEXT, a `pub_mode` with `DEFAULT 2` (an insert that omits the column stores 2) and a missing `schema_contract` row are `event_publication_schema_invalid`. The active verdict requires the normalised full table DDL, the index DDL, each trigger DDL and a nullable INTEGER `pub_mode` with no default. A throwing binding is `event_publication_schema_unreadable`.
- `recordPublication` takes no caller clock. `published_at` is the database `strftime` of the statement, and not below the current head: a head of `2099-01-01T00:00:00.000Z` is kept by the next two ids, which tie on that time and differ by `seq`. A seconds-only `occurred_at` is stored with `.000`. A repeat reads the first row. A lost reply is a committed insert whose read-back throws, then a retry; one row remains. `INSERT OR REPLACE` by `id` or by `seq`, with `recursive_triggers` off, leaves the original row. `UPDATE` and `DELETE` are refused. A batch whose second insert fails leaves no row from the first insert.
- This is SQLite on the repository chain. It is not a scratch D1 run and not a production apply.
- `EXPLAIN QUERY PLAN` of the recent-by-type read uses `event_publication_by_type`.
- `build.mjs` does not include `src/event-publication.js`.

## Not shown

Production schema version, a production apply, writer admission, the merged feed, or the activation flag. Those are later cards. A deploy of this change does not apply the file.
