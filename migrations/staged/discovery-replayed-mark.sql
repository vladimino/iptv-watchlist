-- STAGED, UNNUMBERED, NOT APPLIED (AIR-976, ADR 0267 decision 2, 20 Dec 2026).
-- The owner has not assigned a migration number and has not authorized an apply. A deploy does not apply this file. Assigning the number, admitting it into the chain and the exact apply are separate owner decisions.
--
-- Additive only: one nullable column. No row is written, no index, CHECK or trigger changes, and nothing is backfilled. A run that was pinned before the column exists stays unmarked.
-- `discovery_replayed_at` is the durable, write-once fact that the pinned run completed its own first actual Discovery replay lap. Discovery writes it once under its lease and fences
-- (`UPDATE ... WHERE programme_run_id=? AND discovery_replayed_at IS NULL AND programme_run_id=(pinned, d1, open)`); nothing clears it. Readers use the newest strictly older marked run as the Finds carry-over
-- only while the pinned run is unmarked. The writer and the readers probe `pragma_table_info('published_epg_generation')` and behave as before while the column is absent.
-- Offline proof: tests/finds-carry-over.mjs applies this file to a copy of the real migration chain.

ALTER TABLE published_epg_generation ADD COLUMN discovery_replayed_at TEXT;
