-- Schema v118: the expression index of the original-alphabet name of a Person (PERSON_ORIGINAL_SQL).
-- The owner assigned number 0118 on 28 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- The Controller applies the whole file as one batch (docs/runbooks/person-alias-original-index-apply.md).
-- It follows a complete version 117 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 117, the no-downgrade
-- trigger, the index film_tmdb_collection_by_collection of 0117, the table person_record_alias and its index
-- person_record_alias_by_person exist and no object named person_record_alias_original exists.
-- The version becomes 118 and never goes back.
-- Compatible additive: one index over every person_record_alias row; no table row other than schema_contract changes. The two
-- CASE expressions are those of the ORDER BY of PERSON_ORIGINAL_SQL (src/film-person-authority.js) and of readOriginal
-- (src/canonical-person-reader.js): change them together, or the planner stops using the order of the index.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 117)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'film_tmdb_collection_by_collection')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person_record_alias')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'person_record_alias_by_person')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_record_alias_original')
);

CREATE INDEX person_record_alias_original ON person_record_alias (record_id, kind, (CASE WHEN record_id GLOB 'person:tmdb_*' AND value GLOB '*[А-Яа-яЁё]*' THEN 0 ELSE 1 END), (CASE type WHEN 'original' THEN 0 WHEN 'credit' THEN 1 WHEN 'legacy' THEN 2 ELSE 3 END), value);

UPDATE schema_contract
SET version = 118,
    note = 'Schema v118: person_record_alias_original index. Follows a complete version 117.'
WHERE id = 1 AND version = 117;
