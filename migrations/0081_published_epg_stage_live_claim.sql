-- Schema v81: index published_epg_stage_live_claim (AIR-946 O4c).
-- The number 0081 was assigned by the owner on 15 Dec 2026. This file follows a complete version 80.
-- It refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check rejects,
-- unless the contract is exactly version 80, the no-downgrade trigger and published_epg_stage exist with state and claim_expires_at,
-- and no object is named published_epg_stage_live_claim. The version becomes 81 and never goes back.
-- A deploy does not apply it. Applying it rewrites no published_epg_stage row.
-- The index statement is migrations/staged/published-epg-stage-live-claim.sql with comments removed, byte for byte.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 80)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_stage')
 AND (SELECT COUNT(*) FROM pragma_table_info('published_epg_stage') WHERE name IN ('state', 'claim_expires_at')) = 2
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'published_epg_stage_live_claim')
);

CREATE INDEX published_epg_stage_live_claim ON published_epg_stage (claim_expires_at) WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL;

UPDATE schema_contract
SET version = 81,
    note = 'Schema v81: index published_epg_stage_live_claim. No published_epg_stage row rewritten. Follows a complete version 80.'
WHERE id = 1 AND version = 80;
