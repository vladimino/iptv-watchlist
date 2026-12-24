-- Schema v97: the four archive head columns of discovery_authority (AIR-1057; docs/reference/data/discovery-archive-head.md).
-- Number 0097 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 96 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 96, the no-downgrade
-- trigger exists, the column and the index of 0096 and the table of 0095 exist, discovery_authority has its marker row and
-- none of the four columns exists.
-- The version becomes 97 and never goes back.
-- Compatible additive: four columns on one existing row, constant defaults, no backfill; no runtime code reads or writes them.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 96)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_anticipation')
 AND EXISTS (SELECT 1 FROM pragma_table_info('film') WHERE name = 'personal_updated_at')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'film_personal_updated')
 AND (SELECT COUNT(*) FROM discovery_authority WHERE id = 1) = 1
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('discovery_authority') WHERE name IN ('archive_head_state', 'archive_manifest_id', 'archive_manifest_sha256', 'archive_revision'))
);

ALTER TABLE discovery_authority ADD COLUMN archive_head_state TEXT NOT NULL DEFAULT 'r2' CHECK (archive_head_state IN ('r2','held','d1'));
ALTER TABLE discovery_authority ADD COLUMN archive_manifest_id TEXT CHECK (archive_manifest_id IS NULL OR length(archive_manifest_id) BETWEEN 1 AND 80);
ALTER TABLE discovery_authority ADD COLUMN archive_manifest_sha256 TEXT CHECK ((archive_manifest_sha256 IS NULL) = (archive_manifest_id IS NULL) AND (archive_manifest_sha256 IS NULL OR (length(archive_manifest_sha256) = 64 AND archive_manifest_sha256 NOT GLOB '*[^0-9a-f]*')));
ALTER TABLE discovery_authority ADD COLUMN archive_revision INTEGER NOT NULL DEFAULT 0 CHECK (archive_revision >= 0);

UPDATE schema_contract
SET version = 97,
    note = 'Schema v97: discovery_authority archive head columns. Follows a complete version 96.'
WHERE id = 1 AND version = 96;
