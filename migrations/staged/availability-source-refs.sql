-- STAGED, UNNUMBERED, INERT (AIR-846, ADR 0248 decisions 2, 9 and 12; E1a). The typed source references and the canonical Film column of the published show rows.
-- This file is NOT part of the active chain: every reader of `migrations/NNNN_*.sql` (the migration-window operator, `migrationHead()`, the fixtures that build the full chain, every apply path)
-- reads only the top-level directory and never this one. It reserves NO migration number and carries NO predecessor version and NO `schema_contract` bump: under the global D1 schema delivery gate
-- (docs/process/agent-workflow.md, from migration 0068) a numbered migration may not enter the chain while an earlier one is unapplied. When the gate admits it, the Controller assigns the next free
-- number, writes the predecessor guard for the then-actual schema version, adds the version bump and moves the file into the chain; the byte-for-byte DDL below is what the offline proof covers.
-- Until then the Worker code of E1a is compatible with the current schema: it detects the absent columns and writes nothing (the setting AVAILABILITY_SOURCE_REFS is off by default, and the columns alone never enable a writer).
--
-- Additive only: three nullable TEXT columns on `published_epg_show` (`source_lid`, `source_tmdb`, `canonical_film_id`), two on `published_epg_stage_row` (`source_lid`, `source_tmdb`) and four
-- PARTIAL indexes. Every existing row keeps NULL in every new column: nothing is backfilled and nothing is guessed (ADR 0248 decision 12). `film_id`, the primary key, the slot uniqueness,
-- the generation, the lease and every existing query stay as they are; no table, row, marker or trigger is added.
-- `canonical_film_id` is never written by E1a. ADR 0248 attaches it at the publish commit and at Discovery's insert (both inside the same statement as the row) and later by the binder; all of that is E1b.
-- There is no foreign key: a retired id resolves through film_redirect.
--
-- The four partial indexes (decision 9) cover only unattached or reference-less rows, except the by-film read, which covers attached rows:
--   published_epg_show_by_film          (canonical_film_id, programme_run_id, start_ms) WHERE canonical_film_id IS NOT NULL
--   published_epg_show_unbound_tmdb     (programme_run_id, source_tmdb) WHERE canonical_film_id IS NULL AND source_tmdb IS NOT NULL
--   published_epg_show_unbound_lid      (programme_run_id, source_lid)  WHERE canonical_film_id IS NULL AND source_lid IS NOT NULL
--   published_epg_show_reference_less   (programme_run_id)              WHERE source_lid IS NULL AND source_tmdb IS NULL
-- Identifiers and bounded integers only. No LIKE or GLOB pattern in this file (see 0021).
--
-- The guard below refuses (it inserts a schema_contract row with id 0, which the id check rejects, and so aborts the file) a database that has no single contract row or no downgrade trigger, lacks
-- either table, already holds one of the new columns or already holds an index of those names.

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
