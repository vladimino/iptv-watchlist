-- Schema v103: retirement of the empty Ratings tables `ratings_view` and `ratings_document` of 0010 (AIR-1040; ADR 0246 G5).
-- The owner assigned number 0103 on 24 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- No runtime statement names either table (AIR-1039). Both were observed empty in production; the guard below re-checks that at apply time.
-- It follows a complete version 102 and refuses anything else before an object is dropped: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects. The refusal covers: a version other than 102, a missing
-- no-downgrade trigger or channel_favourite (0102), a missing table or the missing index ratings_view_fact_key of 0055
-- (a partial or repeated apply), ANY row in either table, an explicit index or trigger on either table other than that
-- index, and any other object whose SQL names either table in any letter case (a view, a trigger or a foreign key).
-- The version becomes 103 and never goes back.
-- Destructive: two tables, their two implicit primary key indexes and ratings_view_fact_key are removed. No row is deleted
-- (both tables must be empty) and no row outside schema_contract is written. ratings_domain_authority and
-- ratings_domain_cas stay. Recreating the objects (a new numbered file, never a downgrade) gives back empty tables only.
-- No LIKE or GLOB pattern and no pragma table function (see 0054).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 102)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_favourite')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('ratings_view', 'ratings_document')) = 2
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ratings_view_fact_key' AND tbl_name = 'ratings_view')
 AND (SELECT COUNT(*) FROM ratings_view) = 0
 AND (SELECT COUNT(*) FROM ratings_document) = 0
 AND NOT EXISTS (
  SELECT 1 FROM sqlite_master
  WHERE (
    (tbl_name IN ('ratings_view', 'ratings_document') AND type <> 'table' AND sql IS NOT NULL AND name <> 'ratings_view_fact_key')
    OR (tbl_name NOT IN ('ratings_view', 'ratings_document')
        AND (instr(lower(sql), 'ratings_view') > 0 OR instr(lower(sql), 'ratings_document') > 0))
  )
 )
);

DROP TABLE ratings_view;
DROP TABLE ratings_document;

UPDATE schema_contract
SET version = 103,
    note = 'Schema v103: the empty ratings_view and ratings_document tables are retired. Follows a complete version 102.'
WHERE id = 1 AND version = 102;
