-- Schema v110: the owner's pause of background work (ADR 0303, AIR-1157).
-- The owner assigned the number; assignment is not an apply GO. NEVER applied by a deploy: applying it is a separate owner operation approval.
-- It follows a complete version 109 and refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0,
-- which the id check rejects, unless the contract is exactly version 109, the no-downgrade trigger and the Predictions serving marker (0109) exist and
-- no object with a new name exists. The version becomes 110 and never goes down.
-- Inert on apply: the table starts empty, and an absent row means «not paused». While the table is absent the Worker treats nothing as paused.
-- One row per paused or once paused process, plus `all` for «stop everything». Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 109)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prediction_serving')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name LIKE 'background_pause%')
);

CREATE TABLE background_pause (
 process TEXT PRIMARY KEY CHECK (process IN ('all', 'epg', 'discovery', 'letterboxd', 'people', 'producer', 'posters', 'predictions', 'notifications')),
 paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
 revision INTEGER NOT NULL CHECK (revision >= 1),
 changed_at TEXT NOT NULL CHECK (length(changed_at) = 24),
 changed_by TEXT NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 200)
) STRICT;

UPDATE schema_contract
SET version = 110,
    note = 'Schema v110: the owner pause of background work (ADR 0303). Follows a complete version 109.'
WHERE id = 1 AND version = 109;
