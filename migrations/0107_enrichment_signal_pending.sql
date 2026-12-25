-- Schema v107: the partial index of pending enrichment signals (AIR-946).
-- Number 0107 assigned by the Product Owner on 25 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 106 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 106, the no-downgrade
-- trigger exists, the table airing_history of 0106 and the table enrichment_signal exist and no object named
-- enrichment_signal_pending exists.
-- The version becomes 107 and never goes back.
-- Compatible additive: one partial index over the pending rows; no table row is changed. The runtime SQL is unchanged here:
-- the reads name their index, so they use this one only after a later code change that follows the apply.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 106)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'airing_history')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'enrichment_signal')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'enrichment_signal_pending')
);

CREATE INDEX enrichment_signal_pending ON enrichment_signal (kind, subject, source, part) WHERE state = 'pending';

UPDATE schema_contract
SET version = 107,
    note = 'Schema v107: enrichment_signal_pending index. Follows a complete version 106.'
WHERE id = 1 AND version = 106;
