-- Schema v115: the one stored summary of display counts (ADR 0315, decision 1).
-- The owner assigned number 0115 on 26 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- It follows a complete version 114 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 114, the no-downgrade
-- trigger exists, the table of 0114 exists and no object with the new name exists. The version becomes 115 and never goes back.
-- Compatible additive: one new empty STRICT table. No existing object or row is touched.
-- One row per group, replaced as a whole. The hourly writer fills it. Nothing reads it to choose, order, admit or write work.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 114)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'owner_setting')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'display_count_summary')
);

CREATE TABLE display_count_summary (
 count_group TEXT PRIMARY KEY CHECK (count_group IN ('catalogue', 'queue')),
 computed_at TEXT NOT NULL CHECK (length(computed_at) = 24),
 profile_version INTEGER,
 counts_json TEXT NOT NULL CHECK (json_valid(counts_json) AND length(counts_json) <= 4000)
) STRICT, WITHOUT ROWID;

UPDATE schema_contract
SET version = 115,
    note = 'Schema v115: display_count_summary, the stored summary of display counts. Follows a complete version 114.'
WHERE id = 1 AND version = 114;
