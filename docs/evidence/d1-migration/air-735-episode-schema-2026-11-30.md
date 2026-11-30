# AIR-735: offline proof of migration 0059

30 Nov 2026. Scratch SQLite only. No production read, no production write, no apply to D1 `iptv`.

## What was run

`node tests/migration-0059-catalog-enrichment-episode.mjs` on the repository chain through `0058`, then `migrations/0059_catalog_enrichment_episode.sql`.

## What it shows

- Version 58 accepts the file and becomes 59. Version 57, a missing contract row, a missing 0058 table, an `attempt_gen` column already present, a taken name, a version already at 59, and a second apply all abort and leave the database byte-for-byte unchanged (dump compare). The version cannot move back to 58.
- A `catalog_enrichment_tick` row and a `projection_run` row inserted before the file keep their previous columns. `emission`, `attempt_gen`, `reporting_baseline_gen`, `last_closed_gen` and `boundary_through` are NULL.
- `readEpisodeSchema` answers `absent` at version 58 when none of the new names exist and the new columns are missing. A table already named `catalog_enrichment_episode_note` is `invalid` with `gateActive` false. A throwing binding is `unreadable` with `gateActive` false. A complete schema with a NULL baseline is `ready` and the gate is off. Both integers on the lease row make `gateActive` true. The function does not throw.
- The existing lease acquire and renew still run. They do not allocate `attempt_gen`. An insert that omits `emission` stores NULL. Changing `emission` after insert is refused.
- While the baseline is NULL, the episode acquire changes no row. After the baseline and `last_closed_gen` are set, one free-lease update returns the next generation. The same live lease id returns no row. A jump of more than one is refused. A lost reply is represented by a missing returned integer and writes no note.
- A note is stored once. A second insert for that generation does not replace it. Update and delete are refused. A note at or below `last_closed_gen` is ignored.
- The close and the final report commit in one transaction. A second close inserts no report. A final whose `closed_through` is below its lower bound rolls the cursor back. `pub_mode` cannot change after insert. `boundary_through` moves forward only.
- `src/catalog-enrichment-drain.js` does not reference the module. `build.mjs` includes it. This is SQLite on the repository chain. It is not a scratch D1 run and not a production apply.

## Not shown

Production schema version, a production apply, the renderer, the writer, or turning the gate on. Those are later cards. A deploy of this change does not apply the file.
