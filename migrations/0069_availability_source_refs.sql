-- Schema v69 (provisional): the availability typed source references (ADR 0248 decisions 2, 9 and 12; the E1a schema of AIR-846, prepared as the E2 apply package by AIR-850).
-- PROVISIONAL NUMBER. This file is prepared in the exact operator package for the schema delivery Controller; it enters the active chain (merge) only after Controller admission coordination and the exact owner L3 GO recorded before merge (docs/runbooks/availability-source-refs-apply.md; the global D1 schema delivery gate from migration 0068). If the predecessor has moved when the number is admitted, the guard, bump and pins are recomputed and re-reviewed. A deploy does not apply it; nothing writes the new columns until the separate E3 activation (the temporary Worker setting AVAILABILITY_SOURCE_REFS), and column presence alone never enables a writer.
-- What it adds, additive only: nullable TEXT columns source_lid, source_tmdb and canonical_film_id on published_epg_show, source_lid and source_tmdb on published_epg_stage_row, and four partial indexes (by-film attached rows; unbound by typed reference; reference-less rows). Every existing row keeps NULL in every new column: nothing is backfilled and nothing is guessed (ADR 0248 decision 12). film_id, the primary key, the slot uniqueness, the generation, the lease and every existing query stay as they are; no table, row, marker or trigger on live data is added. There is no foreign key: a retired id resolves through film_redirect. canonical_film_id is never written by E1a (attachment at publish and at Discovery insert, and the binder, is E1b behind the same setting).
-- It follows a complete version 68 and refuses anything else before it changes an object: the first statement inserts a schema_contract row with id 0, which the id check rejects, and so aborts the file. The version becomes 69 and never goes down.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 68)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_show')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_stage_row')
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('published_epg_show') WHERE name IN ('source_lid', 'source_tmdb', 'canonical_film_id'))
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('published_epg_stage_row') WHERE name IN ('source_lid', 'source_tmdb'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('published_epg_show_by_film', 'published_epg_show_unbound_tmdb', 'published_epg_show_unbound_lid', 'published_epg_show_reference_less'))
);

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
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

CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade
BEFORE UPDATE OF version ON schema_contract
FOR EACH ROW
WHEN NEW.id = 1 AND NEW.version < OLD.version
BEGIN
 SELECT RAISE(ABORT, 'schema_contract_downgrade');
END;

UPDATE schema_contract
SET version = 69,
    note = 'Schema v69: the availability typed source references (ADR 0248 decisions 2, 9 and 12; AIR-850 E2). Additive nullable columns and four partial indexes; existing rows stay reference-less. Follows a complete version 68.'
WHERE id = 1 AND version = 68;
