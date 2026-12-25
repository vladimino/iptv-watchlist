-- Schema v105: the stage 2 subscription storage of the Notification Center (AIR-1134; ADR 0291 Accepted, section 7 and
-- implementation step 7).
-- The owner assigned number 0105 on 24 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- It follows a complete version 104 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 104, the no-downgrade
-- trigger exists, the three tables dropped by 0104 are gone, the table notification_setting of 0099 exists and no object
-- with the new name exists.
-- The version becomes 105 and never goes back.
-- Compatible additive: one new empty STRICT table; no existing object or row is touched. No backfill.
-- Presence of a row is a subscription. No foreign key to person (ADR 0291: merges are resolved through person_redirect).
-- Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 104)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notification_setting')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('projector_window', 'projection_state', 'projection_fence'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_subscription')
);

CREATE TABLE person_subscription (
 person_id TEXT PRIMARY KEY CHECK (length(person_id) > 0),
 subscribed_at TEXT NOT NULL CHECK (length(subscribed_at) = 24)
) STRICT;

UPDATE schema_contract
SET version = 105,
    note = 'Schema v105: the person subscription relation of ADR 0291 stage 2. Follows a complete version 104.'
WHERE id = 1 AND version = 104;
