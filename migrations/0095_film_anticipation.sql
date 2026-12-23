-- Schema v95: the owner preference «Особо жду», film_anticipation (AIR-1047; ADR 0285 Accepted).
-- Number 0095 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 94 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 94, the no-downgrade
-- trigger exists, the two tables of 0094 exist and no object named film_anticipation exists.
-- The version becomes 95 and never goes back.
-- Compatible additive: one new empty STRICT table; no existing table, row, index or trigger is touched. No backfill.
-- Runtime reads of the table answer unavailable until it exists. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 94)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('monitor_control', 'monitor_incident')) = 2
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'film_anticipation')
);

CREATE TABLE film_anticipation (
 film_id TEXT PRIMARY KEY REFERENCES film(id),
 subscribed_at TEXT NOT NULL CHECK (length(subscribed_at) = 24),
 subscribed_on TEXT NOT NULL CHECK (length(subscribed_on) = 10)
) STRICT;

UPDATE schema_contract
SET version = 95,
    note = 'Schema v95: film_anticipation, the owner preference of ADR 0285. Follows a complete version 94.'
WHERE id = 1 AND version = 94;
