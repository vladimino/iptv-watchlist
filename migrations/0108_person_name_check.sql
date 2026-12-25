-- Schema v108: the Person name check storage of ADR 0296 (Accepted), decisions 2 to 5 (AIR-1115).
-- The owner assigns the number; the migration index records it. Assignment is not an apply GO. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (AIR-1116).
-- It follows a complete version 107 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 107, the no-downgrade
-- trigger exists, the index of 0107 exists and no object with a new name exists.
-- The version becomes 108 and never goes back.
-- Compatible additive: two new empty STRICT tables; no existing object or row is touched. No data, no backfill.
-- No foreign key to person: merges are resolved through person_redirect by the readers.
-- One person_name_check row per Person. A row with no verdict holds the progress of an unfinished check: the finished
-- first voice, the counts of omitted and broken answers per voice and the backoff after a thrown call.
-- A row counts only while checked_name is the current name.
-- Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 107)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'enrichment_signal_pending')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('person_name_check', 'person_duplicate_dismissal'))
);

CREATE TABLE person_name_check (
 person_id TEXT PRIMARY KEY CHECK (length(person_id) > 0),
 checked_name TEXT NOT NULL CHECK (length(checked_name) > 0),
 input_name TEXT CHECK (input_name IS NULL OR length(input_name) > 0),
 prompt_version TEXT NOT NULL CHECK (length(prompt_version) > 0),
 verdict TEXT CHECK (verdict IS NULL OR verdict IN ('confirmed', 'doubt')),
 proposal TEXT CHECK (proposal IS NULL OR (verdict IS 'doubt' AND length(proposal) > 0)),
 model TEXT CHECK (model IS NULL OR length(model) > 0),
 first_done INTEGER NOT NULL DEFAULT 0 CHECK (first_done IN (0, 1)),
 first_proposal TEXT CHECK (first_proposal IS NULL OR (first_done = 1 AND length(first_proposal) > 0)),
 first_omitted INTEGER NOT NULL DEFAULT 0 CHECK (first_omitted >= 0),
 first_broken INTEGER NOT NULL DEFAULT 0 CHECK (first_broken >= 0),
 second_omitted INTEGER NOT NULL DEFAULT 0 CHECK (second_omitted >= 0),
 second_broken INTEGER NOT NULL DEFAULT 0 CHECK (second_broken >= 0),
 failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
 retry_at TEXT CHECK (retry_at IS NULL OR length(retry_at) = 24),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;

CREATE TABLE person_duplicate_dismissal (
 person_low TEXT NOT NULL CHECK (length(person_low) > 0),
 person_high TEXT NOT NULL,
 dismissed_at TEXT NOT NULL CHECK (length(dismissed_at) = 24),
 PRIMARY KEY (person_low, person_high),
 CHECK (person_low < person_high)
) STRICT, WITHOUT ROWID;

UPDATE schema_contract
SET version = 108,
    note = 'Schema v108: the Person name check storage of ADR 0296. Follows a complete version 107.'
WHERE id = 1 AND version = 107;
