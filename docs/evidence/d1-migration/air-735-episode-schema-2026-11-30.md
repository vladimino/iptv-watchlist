# AIR-735: offline proof of migration 0060

30 Nov 2026. Scratch SQLite only. No production read, no production write, no apply to D1 `iptv`.

## What was run

`node tests/migration-0060-catalog-enrichment-episode.mjs` on the repository chain through `0059` (the Discovery acknowledgement), then `migrations/0060_catalog_enrichment_episode.sql`.

## What it shows

- Version 59, with the Discovery acknowledgement in place, accepts the file and becomes 60. Version 58, a missing contract row, a missing acknowledgement table, an `attempt_gen` column already present, a taken name, a version already at 60, and a second apply all abort and leave the database byte-for-byte unchanged (dump compare). The version cannot move back to 59.
- A `catalog_enrichment_tick` row and a `projection_run` row inserted before the file keep their previous columns. `emission`, `attempt_gen`, `reporting_baseline_gen`, `last_closed_gen` and `boundary_through` are NULL.
- `readEpisodeSchema` answers `absent` at version 59 when the Discovery acknowledgement is present and none of the episode objects exist. Version 58, which has no acknowledgement tables, is `invalid`, not `absent`. A table already named `catalog_enrichment_episode_note` is `invalid` with `gateActive` false. A throwing binding is `unreadable` with `gateActive` false. A complete schema with a NULL baseline is `ready` and the gate is off. Both integers on the lease row make `gateActive` true. The function does not throw.
- The existing lease acquire and renew still run. They do not allocate `attempt_gen`. An insert that omits `emission` stores NULL. Changing `emission` after insert is refused.
- While the baseline is NULL, the episode acquire changes no row. After the baseline and `last_closed_gen` are set, the exported acquire batch is run through the D1 stand-in. An expired lease reacquired with the same id returns `changes() = 1` and the next generation, including the first generation. The same id before expiry returns `changes() = 0`. A released lease allocates the next generation. A live competing lease allocates nothing. A direct increment while the lease is still live is refused. A lost reply is a missing returned integer and writes no note.
- A note is stored once. A second insert for that generation does not replace it. Update and delete are refused. A note at or below `last_closed_gen`, and a note above the taken `attempt_gen`, are ignored. A transition with no class and a final with no cutoff are refused. A version below 59 with no `projection_run` text is `invalid`, not `absent`. A zero baseline before any generation is an active gate. A close ahead of the taken generations is not.
- The quiescence batch closes only to the stored cutoff of the expected revision, and only through a generation already taken. No cutoff, a cutoff past `attempt_gen`, and a stale revision close nothing. A cutoff of 2 while generation 3 is already taken seals `ceep-1-final` and leaves generation 3 open for a note. A replay inserts no second final. A final insert that fails its check rolls the close back. The stopped batch does nothing while a lease is live. It closes only when `attempt_gen` is still the expected cutoff, the control is paused and the lease is free. Totals prepared through generation 2 do not seal after a later free generation 3; a fresh batch for 3 does. `pub_mode` cannot change after insert. `boundary_through` moves forward only.
- `src/catalog-enrichment-drain.js` does not reference the module. `build.mjs` includes it. This is SQLite on the repository chain. It is not a scratch D1 run and not a production apply.

## Not shown

Production schema version, a production apply, the renderer, the writer, or turning the gate on. Those are later cards. A deploy of this change does not apply the file.
