# AIR-714: offline proof of migration 0057

29 Nov 2026. Scratch SQLite only. No production read, no production write, no apply to D1 `iptv`.

## What was run

`node tests/migration-0057-event-publication.mjs` on the repository chain through `0056`, then `migrations/0057_event_publication.sql`.

## What it shows

- Version 56 accepts the file and becomes 57. Version 55, a missing contract row, a missing 0056 witness, a missing carrier, a `pub_mode` column already present, a taken name, a version already at 57, and a second apply all abort and leave the database byte-for-byte unchanged (dump compare). The version cannot move back to 56.
- A `letterboxd_slot` row, a `catalog_enrichment_tick` row and a `canonical_producer_outcome` row inserted before the file keep every previous column. `pub_mode` is NULL. Updating that NULL to `2` is refused.
- `readPublicationSchema` answers `absent` at version 56, `active` after 0057, `event_publication_schema_invalid` when a trigger is missing, and `event_publication_schema_unreadable` when the binding throws.
- `recordPublication` inserts once. A second call with the same id (a repeat or a lost reply) reads the same `seq` and the same `published_at`. A later id whose statement time is earlier keeps the first row's `published_at` and a higher `seq`. `UPDATE` and `DELETE` on `event_publication` are refused. A batch whose second insert fails leaves no row from the first insert.
- `EXPLAIN QUERY PLAN` of the recent-by-type read uses `event_publication_by_type`.
- `build.mjs` does not include `src/event-publication.js`.

## Not shown

Production schema version, a production apply, writer admission, the merged feed, or the activation flag. Those are later cards. A deploy of this change does not apply the file.
