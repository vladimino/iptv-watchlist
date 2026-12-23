-- Schema v96: film.personal_updated_at, the time of the owner's last real change of a Film (AIR-1035; ADR 0243 amendment).
-- Number 0096 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 95 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 95, the no-downgrade
-- trigger exists, the table of 0095 exists and neither the column nor the index exists.
-- The version becomes 96 and never goes back.
-- Compatible additive: one nullable column and one partial index on film; no row is written. The backfill is a separate script.
-- Runtime writers and the reader behave as before until it exists. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 95)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_anticipation')
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('film') WHERE name = 'personal_updated_at')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'film_personal_updated')
);

ALTER TABLE film ADD COLUMN personal_updated_at TEXT;

CREATE INDEX film_personal_updated ON film (personal_updated_at, id) WHERE personal_updated_at IS NOT NULL;

UPDATE schema_contract
SET version = 96,
    note = 'Schema v96: film.personal_updated_at, ADR 0243 amendment. Follows a complete version 95.'
WHERE id = 1 AND version = 95;
