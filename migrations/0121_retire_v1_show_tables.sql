-- Schema v121: retirement of the unused v1 show tables of 0001 (AIR-860, Availability E6c; ADR 0248 decision 14).
-- Drops the view published_film_show and the tables film_show (with its index film_show_by_generation), film_generation
-- and film_epg_last_airing.
-- The owner assigned number 0121 on 30 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (docs/runbooks/v1-show-tables-retirement-0121-apply.md).
-- It follows a complete version 120 and refuses anything else before an object is dropped: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects. The refusal covers: a version other than 120, a missing
-- no-downgrade trigger, a missing view, table or index of the five (a partial or repeated apply), another index or trigger
-- on the dropped tables, and any other object whose SQL names one of them in any letter case (a view, a trigger or a
-- foreign key). The live names film_show_episode, stage_film_show, stage_film_generation and the column
-- generation_stage.film_show_count are not such a reference.
-- Rows do NOT refuse the apply: the tables hold rows in production. The owner accepted that they are dropped without an
-- archive; only a whole-database Time Travel restore brings them back.
-- No runtime statement names a dropped object, so the code works before and after the apply.
-- The version becomes 121 and never goes back. The other tables of 0001 and the stage_* tables of 0002 stay.
-- No LIKE or GLOB pattern and no pragma table function (see 0054).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 120)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'published_film_show')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('film_show', 'film_generation', 'film_epg_last_airing')) = 3
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'film_show_by_generation' AND tbl_name = 'film_show')
 AND NOT EXISTS (
  SELECT 1 FROM sqlite_master
  WHERE name NOT IN ('published_film_show', 'film_show', 'film_generation', 'film_epg_last_airing', 'film_show_by_generation')
  AND sql IS NOT NULL
  AND (
   tbl_name IN ('published_film_show', 'film_show', 'film_generation', 'film_epg_last_airing')
   OR instr(replace(replace(replace(lower(sql), 'film_show_episode', ''), 'stage_film_show', ''), 'film_show_count', ''), 'film_show') > 0
   OR instr(replace(lower(sql), 'stage_film_generation', ''), 'film_generation') > 0
   OR instr(lower(sql), 'film_epg_last_airing') > 0
  )
 )
);

DROP VIEW published_film_show;
DROP TABLE film_show;
DROP TABLE film_generation;
DROP TABLE film_epg_last_airing;

UPDATE schema_contract
SET version = 121,
    note = 'Schema v121: the unused v1 show tables and the view published_film_show are retired. Follows a complete version 120.'
WHERE id = 1 AND version = 120;
