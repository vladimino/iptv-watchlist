-- STAGED, NUMBERED 0097, NOT IN THE ACTIVE CHAIN, NOT APPLIED (AIR-1057; docs/reference/data/discovery-archive-head.md).
-- Schema v97: the four archive head columns of discovery_authority.
-- Number 0097 assigned by the Product Owner on 23 Dec 2026. 0096 belongs to another stream and is not on main.
-- The file stays here until 0096 is in the active chain: it follows a complete version 96 and the chain is contiguous.
-- At admission add the object checks of 0096 to the guard below, move the file to migrations/ and pin it in the window operator.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- The first statement inserts a schema_contract row with id 0, which the id check rejects, unless the contract is exactly
-- version 96, the no-downgrade trigger exists, the table of 0095 exists, discovery_authority has its marker row and none of
-- the four columns exists. The version becomes 97 and never goes back.
-- Compatible additive: four columns on one existing row, constant defaults, no backfill; no runtime code reads or writes them.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 96)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_anticipation')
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
