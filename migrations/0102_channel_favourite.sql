-- Schema v102: the storage of the owner's favourite channels on «Программа» (AIR-1096; ADR 0294 Accepted, decision 1).
-- The owner assigned number 0102 on 24 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- It follows a complete version 101 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 101, the no-downgrade
-- trigger exists, the seven objects of 0101 exist and no object with the new name exists.
-- The version becomes 102 and never goes back.
-- Compatible additive: one new empty STRICT table; no existing object or row is touched.
-- Presence of a row is membership. No foreign key, so every channel the guide shows can be a favourite. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 101)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE name IN ('letterboxd_import_job', 'letterboxd_import_film', 'letterboxd_import_unrecognised', 'letterboxd_film_code', 'letterboxd_import_watermark', 'letterboxd_import_job_active', 'letterboxd_import_film_pending')) = 7
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'channel_favourite')
);

CREATE TABLE channel_favourite (
 channel_id TEXT PRIMARY KEY CHECK (length(channel_id) BETWEEN 1 AND 100),
 added_at TEXT NOT NULL CHECK (length(added_at) = 24)
) STRICT;

UPDATE schema_contract
SET version = 102,
    note = 'Schema v102: the owner favourite channels relation. Follows a complete version 101.'
WHERE id = 1 AND version = 101;
