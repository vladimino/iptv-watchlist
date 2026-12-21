-- Schema v89: nullable personal_sync_run.working_json (AIR-913; ADR 0246 Accepted).
-- Number 0089 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO.
-- Predecessor 0088 is already applied to production D1 and independently Controller-accepted (20 Dec 2026 20:58:34 UTC).
-- It follows a complete version 88 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 88, the no-downgrade
-- trigger and personal_sync_run exist, and working_json is absent. The version becomes 89 and never goes back.
-- The statement below is migrations/staged/personal-sync-run-working.sql with comments removed, byte for byte.
-- Compatible additive: one nullable column. Writes no row. No quiet window. The live table held one row at the 21 Dec 2026 L0.
-- A C-open run write that finds the column absent still fails closed and does not write the fenced run.json document.
-- A code rollback does not drop the column. Identifiers and the short LIKE pattern of this guard only (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 88)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_sync_run')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_sync_run' AND sql LIKE '%working_json%')
);

ALTER TABLE personal_sync_run ADD COLUMN working_json TEXT CHECK (working_json IS NULL OR (length(working_json) BETWEEN 1 AND 1500000));

UPDATE schema_contract
SET version = 89,
    note = 'Schema v89: nullable personal_sync_run.working_json for the live Letterboxd Sync run payload. Follows a complete version 88.'
WHERE id = 1 AND version = 88;
