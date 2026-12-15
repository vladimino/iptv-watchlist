-- Schema v78: nullable discovery-order columns on film and the expression index film_discovery_order (ADR 0257; AIR-944).
-- The number 0078 was assigned by the owner (recorded by the Controller on AIR-944, 14 Dec 2026). This file follows a complete version 77.
-- It refuses anything else before it changes film: the first statement inserts a schema_contract row with id 0, which the id check rejects,
-- unless the contract is exactly version 77, the no-downgrade trigger and film exist, none of the five columns exists and the index does not.
-- The version becomes 78 and never goes back. A deploy does not apply it. Applying it rewrites no film row and does not backfill.
-- Carrier statements below are FILM_DISCOVERY_ORDER_DDL, byte for byte: migrations/staged/film-discovery-order.sql.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 77)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film')
 AND (SELECT COUNT(*) FROM pragma_table_info('film') WHERE name IN ('discovered_at_ms', 'discovery_source', 'discovery_generation', 'discovery_programme_run_id', 'discovery_proof_digest')) = 0
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'film_discovery_order')
);

ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER CHECK (discovered_at_ms IS NULL OR discovered_at_ms > 0);
ALTER TABLE film ADD COLUMN discovery_source TEXT CHECK (discovery_source IS NULL OR discovery_source IN ('discovery','historical'));
ALTER TABLE film ADD COLUMN discovery_generation INTEGER CHECK (discovery_generation IS NULL OR discovery_generation >= 0);
ALTER TABLE film ADD COLUMN discovery_programme_run_id TEXT;
ALTER TABLE film ADD COLUMN discovery_proof_digest TEXT CHECK (discovery_proof_digest IS NULL OR (length(discovery_proof_digest) = 64 AND discovery_proof_digest NOT GLOB '*[^0-9a-f]*'));
CREATE INDEX film_discovery_order ON film ((CASE WHEN COALESCE((discovered_at_ms > 0 AND discovery_proof_digest IS NOT NULL AND ((discovery_source='discovery' AND discovery_generation>=0 AND discovery_programme_run_id IS NOT NULL) OR (discovery_source='historical' AND discovery_generation IS NULL AND discovery_programme_run_id IS NULL))),0) THEN discovered_at_ms ELSE 0 END) DESC, id);

UPDATE schema_contract
SET version = 78,
    note = 'Schema v78: nullable film discovery-order columns and film_discovery_order. No film row rewritten. Version 78 follows a complete version 77.'
WHERE id = 1 AND version = 77;
