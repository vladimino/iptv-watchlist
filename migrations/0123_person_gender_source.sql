-- Schema v123: the source gender of a Person (AIR-1291), which only words a role label.
-- The owner assigned number 0123 on 30 Dec 2026. Assignment is not an apply. Not applied. NEVER applied by a deploy.
-- The Controller applies the whole file as one batch (docs/runbooks/person-gender-schema-apply.md).
-- It follows a complete version 122 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 122, the no-downgrade
-- trigger exists and the table name is not taken. The version becomes 123 and never goes back.
-- Compatible additive: one new empty STRICT table. No existing object or row is touched and nothing is backfilled here:
-- Person enrichment writes rows as it looks Persons up and rechecks them.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 122)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE lower(name) = 'person_gender_source')
);

CREATE TABLE person_gender_source (
 record_id TEXT NOT NULL REFERENCES person_record(record_id),
 source TEXT NOT NULL CHECK (source IN ('tmdb', 'wikidata')),
 gender TEXT NOT NULL CHECK (gender IN ('female', 'male', 'other', 'unknown')),
 observed_at TEXT NOT NULL CHECK (length(observed_at) = 24),
 PRIMARY KEY (record_id, source)
) STRICT, WITHOUT ROWID;

UPDATE schema_contract
SET version = 123,
    note = 'Schema v123: the source gender of a Person. Follows a complete version 122.'
WHERE id = 1 AND version = 122;
