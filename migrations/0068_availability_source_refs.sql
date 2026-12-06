-- Schema v68: the typed source references and the canonical Film column of the published show rows (AIR-846, ADR 0248 decisions 2, 9 and 12; E1a).
-- INERT: this file is in the repository and is NOT applied to any database by a deploy. Applying it to production D1 is a separate owner GO. It follows a complete version 67 and refuses
-- anything else before a column or index is created: the first statement inserts a schema_contract row with id 0, which the id check rejects, and so aborts the file. The version becomes 68
-- and never goes down. The number is the next free one on main at the time of writing (0067 was taken by the producer progress ledger, AIR-772, which landed first).
--
-- Additive only: three nullable TEXT columns on `published_epg_show` (`source_lid`, `source_tmdb`, `canonical_film_id`), two on `published_epg_stage_row` (`source_lid`, `source_tmdb`) and four
-- PARTIAL indexes. Every existing row keeps NULL in every new column: nothing is backfilled and nothing is guessed (ADR 0248 decision 12). `film_id`, the primary key, the slot uniqueness,
-- the generation, the lease and every existing query stay as they are; no table, row, marker or trigger is added.
-- Nothing writes the new columns until the owner activates the Worker setting AVAILABILITY_SOURCE_REFS (default off) after this apply; the columns alone never enable a writer.
-- `canonical_film_id` is never written by E1a. ADR 0248 attaches it at the publish commit and at Discovery's insert (both inside the same statement as the row) and later by the binder; all of that is E1b. There is no foreign key: a retired id resolves through film_redirect.
--
-- The four partial indexes (decision 9) cover only unattached or reference-less rows, except the by-film read, which covers attached rows:
--   published_epg_show_by_film          (canonical_film_id, programme_run_id, start_ms) WHERE canonical_film_id IS NOT NULL
--   published_epg_show_unbound_tmdb     (programme_run_id, source_tmdb) WHERE canonical_film_id IS NULL AND source_tmdb IS NOT NULL
--   published_epg_show_unbound_lid      (programme_run_id, source_lid)  WHERE canonical_film_id IS NULL AND source_lid IS NOT NULL
--   published_epg_show_reference_less   (programme_run_id)              WHERE source_lid IS NULL AND source_tmdb IS NULL
-- Identifiers and bounded integers only. No LIKE or GLOB pattern in the migration (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 67)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_show')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_stage_row')
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('published_epg_show') WHERE name IN ('source_lid', 'source_tmdb', 'canonical_film_id'))
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('published_epg_stage_row') WHERE name IN ('source_lid', 'source_tmdb'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('published_epg_show_by_film', 'published_epg_show_unbound_tmdb', 'published_epg_show_unbound_lid', 'published_epg_show_reference_less'))
);

ALTER TABLE published_epg_show ADD COLUMN source_lid TEXT;
ALTER TABLE published_epg_show ADD COLUMN source_tmdb TEXT;
ALTER TABLE published_epg_show ADD COLUMN canonical_film_id TEXT;
ALTER TABLE published_epg_stage_row ADD COLUMN source_lid TEXT;
ALTER TABLE published_epg_stage_row ADD COLUMN source_tmdb TEXT;

CREATE INDEX published_epg_show_by_film ON published_epg_show (canonical_film_id, programme_run_id, start_ms) WHERE canonical_film_id IS NOT NULL;
CREATE INDEX published_epg_show_unbound_tmdb ON published_epg_show (programme_run_id, source_tmdb) WHERE canonical_film_id IS NULL AND source_tmdb IS NOT NULL;
CREATE INDEX published_epg_show_unbound_lid ON published_epg_show (programme_run_id, source_lid) WHERE canonical_film_id IS NULL AND source_lid IS NOT NULL;
CREATE INDEX published_epg_show_reference_less ON published_epg_show (programme_run_id) WHERE source_lid IS NULL AND source_tmdb IS NULL;

UPDATE schema_contract
SET version = 68,
    note = 'Schema v68: nullable source_lid, source_tmdb and canonical_film_id on published_epg_show, source_lid and source_tmdb on published_epg_stage_row, four partial indexes; every existing row NULL. Version 68 follows a complete version 67.'
WHERE id = 1 AND version = 67;
