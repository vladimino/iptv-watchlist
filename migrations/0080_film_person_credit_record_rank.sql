-- Schema v80: index film_person_credit_record_by_rank (ADR 0236 decisions 1 and 4; AIR-764).
-- The number 0080 was assigned by the owner (recorded on AIR-764, 15 Dec 2026). This file follows a complete version 79.
-- It refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check rejects,
-- unless the contract is exactly version 79, the no-downgrade trigger and film_person_credit_record exist with film_id, role, source,
-- source_ordinal and record_id, and no object is named film_person_credit_record_by_rank. The version becomes 80 and never goes back.
-- A deploy does not apply it. Applying it rewrites no credit row.
-- The index statement is migrations/staged/film-person-credit-record-rank.sql with comments removed, byte for byte.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 79)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_person_credit_record')
 AND (SELECT COUNT(*) FROM pragma_table_info('film_person_credit_record') WHERE name IN ('film_id', 'role', 'source', 'source_ordinal', 'record_id')) = 5
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'film_person_credit_record_by_rank')
);

CREATE INDEX film_person_credit_record_by_rank ON film_person_credit_record (film_id, role, (CASE WHEN source='legacy' THEN 0 ELSE 1 END), source_ordinal, record_id, source);

UPDATE schema_contract
SET version = 80,
    note = 'Schema v80: index film_person_credit_record_by_rank. No film_person_credit_record row rewritten. Follows a complete version 79.'
WHERE id = 1 AND version = 79;
