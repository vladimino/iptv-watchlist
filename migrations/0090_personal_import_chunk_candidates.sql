-- Schema v90: empty personal_import_chunk_candidates (AIR-913; ADR 0246 Accepted).
-- Number 0090 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO.
-- Predecessor 0089 must already be applied. This file follows a complete version 89 and refuses anything else
-- before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check
-- rejects, unless the contract is exactly version 89, the no-downgrade trigger exists, personal_sync_run.working_json
-- is present, and personal_import_chunk_candidates is absent. The version becomes 90 and never goes back.
-- The statement below is migrations/staged/personal-import-chunk-candidates.sql with comments removed, byte for byte.
-- Compatible additive: one empty STRICT table. Writes no row. No quiet window.
-- A C-open candidates write that finds the table absent still fails closed and does not write the fenced document.
-- A code rollback does not drop the table. Identifiers of this guard only (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 89)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_sync_run' AND sql LIKE '%working_json%')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'personal_import_chunk_candidates')
);

CREATE TABLE personal_import_chunk_candidates (
 archive_sha256 TEXT NOT NULL CHECK (length(archive_sha256)=64 AND archive_sha256 NOT GLOB '*[^0-9a-f]*'),
 chunk_no INTEGER NOT NULL CHECK (chunk_no BETWEEN 0 AND 10000),
 items_hash TEXT NOT NULL CHECK (length(items_hash)=64 AND items_hash NOT GLOB '*[^0-9a-f]*'),
 body_json TEXT NOT NULL CHECK (length(body_json) BETWEEN 1 AND 1500000),
 committed_at TEXT NOT NULL CHECK (length(committed_at) BETWEEN 20 AND 32),
 PRIMARY KEY (archive_sha256, chunk_no)
) STRICT;

UPDATE schema_contract
SET version = 90,
    note = 'Schema v90: empty personal_import_chunk_candidates for archive-apply chunks/*.candidates.json. Follows a complete version 89.'
WHERE id = 1 AND version = 89;
