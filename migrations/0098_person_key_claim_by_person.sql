-- Schema v98: the person_id index of person_key_claim (AIR-946).
-- Number 0098 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 97 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 97, the no-downgrade
-- trigger exists, the four columns of 0097 and the index of 0096 exist, person_key_claim exists and no object named
-- person_key_claim_by_person exists.
-- The version becomes 98 and never goes back.
-- Compatible additive: one index built over the existing claim rows; no table row is changed. The runtime SQL is unchanged.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 97)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM pragma_table_info('discovery_authority') WHERE name IN ('archive_head_state', 'archive_manifest_id', 'archive_manifest_sha256', 'archive_revision')) = 4
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'film_personal_updated')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person_key_claim')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_key_claim_by_person')
);

CREATE INDEX person_key_claim_by_person ON person_key_claim (person_id);

UPDATE schema_contract
SET version = 98,
    note = 'Schema v98: person_key_claim_by_person index. Follows a complete version 97.'
WHERE id = 1 AND version = 97;
