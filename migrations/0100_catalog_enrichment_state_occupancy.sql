-- Schema v100: the partial index of the occupancy queue stream of catalog_enrichment_state (AIR-946).
-- Number 0100 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 99 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 99, the no-downgrade
-- trigger exists, the five tables and two indexes of 0099 and the index of 0098 exist, catalog_enrichment_state exists and
-- no object named catalog_enrichment_state_occupancy exists.
-- The version becomes 100 and never goes back.
-- Compatible additive: one partial index over the rows of the drain's occupancy pick; no table row is changed. The runtime SQL is unchanged.
-- The WHERE clause is the text of OCCUPANCY_PART_WHERE in src/catalog-enrichment-store.js; the planner uses the index only while the two match.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 99)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('film_show_episode', 'notification', 'notification_reason', 'notification_setting', 'notification_pass')) = 5
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('notification_feed', 'notification_unread')) = 2
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'person_key_claim_by_person')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_state')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'catalog_enrichment_state_occupancy')
);

CREATE INDEX catalog_enrichment_state_occupancy ON catalog_enrichment_state (cohort, COALESCE(retry_at, ''), due_since, film_id, part, source, slot) WHERE part = 'credits' AND status = 'complete_with_gaps' AND reason = 'credits_other_namespace' AND held = 0;

UPDATE schema_contract
SET version = 100,
    note = 'Schema v100: catalog_enrichment_state_occupancy index. Follows a complete version 99.'
WHERE id = 1 AND version = 99;
