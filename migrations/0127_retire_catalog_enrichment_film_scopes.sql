-- Schema v127: retirement of the Catalog Enrichment Film membership and Film emitters (AIR-822 part 3; ADR 0244 decision 9, ADR 0237 decision 8).
-- The owner assigned number 0127 on 31 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (docs/runbooks/catalog-enrichment-film-scope-retirement-0127-apply.md).
-- Drops catalog_enrichment_member (with its index and release trigger), the three scope-enable triggers that rewrite
-- catalog_enrichment_state from it, the rated `admitted` emitter (0047) and the four Discovery emitter and staging
-- triggers (0050), and deletes the `staged` admitted signals only the dropped settlement could ever release.
-- Kept: catalog_enrichment_scope with every row and its fences (the `person` scope and its triggers), catalog_enrichment_state
-- with `held`, catalog_enrichment_control with `universal_enabled`, discovery_transfer.origin and origin_batches.
-- It follows a complete version 126 and refuses anything else before anything changes: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects. The refusal covers: a version other than 126, a missing
-- no-downgrade trigger, a missing object of the predecessor shape, a control that is not inactive and has the universal
-- flag off, any held Film state row, and any other object whose SQL names the member table in any letter case.
-- The version becomes 127 and never goes back.
-- Destructive: one table with all its rows. Recreating the objects (a new numbered file, never a downgrade) gives back
-- an empty table; its rows come back only from the before-image of the runbook.
-- No LIKE or GLOB pattern and no pragma table function (see 0054).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 126)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('catalog_enrichment_member', 'catalog_enrichment_scope', 'catalog_enrichment_state', 'catalog_enrichment_control', 'enrichment_signal')) = 5
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (
  'catalog_enrichment_member_released', 'catalog_enrichment_scope_enabled', 'catalog_enrichment_scope_inserted_enabled', 'catalog_enrichment_scope_disabled',
  'catalog_enrichment_rated_admitted', 'discovery_enrichment_staged', 'discovery_enrichment_admitted', 'discovery_enrichment_loading', 'discovery_enrichment_settle')) = 9
 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE state <> 'inactive' AND universal_enabled = 0)
 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state WHERE held = 1)
 AND NOT EXISTS (
  SELECT 1 FROM sqlite_master
  WHERE instr(lower(sql), 'catalog_enrichment_member') > 0
   AND name NOT IN ('catalog_enrichment_member', 'catalog_enrichment_member_by_scope', 'catalog_enrichment_member_released',
    'catalog_enrichment_scope_enabled', 'catalog_enrichment_scope_inserted_enabled', 'catalog_enrichment_scope_disabled')
 )
);

DROP TRIGGER catalog_enrichment_scope_enabled;
DROP TRIGGER catalog_enrichment_scope_inserted_enabled;
DROP TRIGGER catalog_enrichment_scope_disabled;
DROP TRIGGER catalog_enrichment_rated_admitted;
DROP TRIGGER discovery_enrichment_staged;
DROP TRIGGER discovery_enrichment_admitted;
DROP TRIGGER discovery_enrichment_loading;
DROP TRIGGER discovery_enrichment_settle;
DELETE FROM enrichment_signal WHERE kind = 'admitted' AND state = 'staged';
DROP TABLE catalog_enrichment_member;

UPDATE schema_contract
SET version = 127,
    note = 'Schema v127: the Catalog Enrichment Film membership and Film admitted emitters are retired. Follows a complete version 126.'
WHERE id = 1 AND version = 126;
