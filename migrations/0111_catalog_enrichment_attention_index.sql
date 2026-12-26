-- Schema v111: the partial index of the Catalog Enrichment attention rows (AIR-1181).
-- Number 0111 assigned by the Product Owner on 26 Dec 2026 together with the apply GO for this operation. Not applied.
-- NEVER applied by a deploy. The Controller applies the whole file as one batch (docs/runbooks/catalog-enrichment-attention-index-apply.md).
-- It follows a complete version 110 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 110, the no-downgrade
-- trigger, the table background_pause of 0110, the table catalog_enrichment_state and its index
-- catalog_enrichment_state_runnable exist and no object named catalog_enrichment_state_attention exists.
-- The version becomes 111 and never goes back.
-- Compatible additive: one partial index; no table row other than schema_contract changes. The rows are the Films whose
-- automatic retries are used up (`deferred_repair`), those waiting for the owner (`needs_attention`) and
-- `identity_disagreement`. The status list is the query's list (src/admin/settings.js): change both together.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 110)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'background_pause')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_state')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'catalog_enrichment_state_runnable')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'catalog_enrichment_state_attention')
);

CREATE INDEX catalog_enrichment_state_attention ON catalog_enrichment_state (updated_at DESC, film_id) WHERE status IN ('identity_disagreement', 'needs_attention', 'deferred_repair');

UPDATE schema_contract
SET version = 111,
    note = 'Schema v111: catalog_enrichment_state_attention index (AIR-1181). Follows a complete version 110.'
WHERE id = 1 AND version = 110;
