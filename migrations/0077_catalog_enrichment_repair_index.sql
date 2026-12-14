-- Schema v77: one partial index for Catalog Enrichment deferred-repair selection (AIR-946 O2b).
-- The number 0077 was assigned by the owner (recorded by the Controller on AIR-946, 14 Dec 2026).
-- It follows a complete version 76 and refuses anything else before it creates an object: the first statement
-- inserts a schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 76,
-- the no-downgrade trigger and catalog_enrichment_state exist, and the new index does not. The version becomes 77
-- and never goes back. A deploy does not apply it. Applying it rewrites no catalog_enrichment_state row.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 76)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_state')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'catalog_enrichment_state_repair')
);

CREATE INDEX catalog_enrichment_state_repair
ON catalog_enrichment_state (part, source, updated_at)
WHERE status = 'deferred_repair' AND failure_class = 'repairable' AND retry_at IS NOT NULL;

UPDATE schema_contract
SET version = 77,
    note = 'Schema v77: partial index catalog_enrichment_state_repair (part, source, updated_at) for deferred repairable retries, including held rows. Version 77 follows a complete version 76. No catalog_enrichment_state row is rewritten.'
WHERE id = 1 AND version = 76;
