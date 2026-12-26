-- Schema v113: the owner decisions that remove a Film from the catalogue and restore it (AIR-1195; ADR 0311, decision 5).
-- The owner assigned number 0113 on 26 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- It follows a complete version 112 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 112, the no-downgrade
-- trigger exists and no object with a new name exists. The version becomes 113 and never goes back.
-- Compatible additive: one new empty STRICT table with one index and five triggers, and one view. No existing object or row
-- is touched. No foreign key to film, because a Film merge deletes film rows and these rows are append only.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 112)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'film_removed' OR substr(name, 1, 29) = 'film_catalog_removal_decision')
);

CREATE TABLE film_catalog_removal_decision (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 200),
 film_id TEXT NOT NULL CHECK (film_id GLOB 'film:?*'),
 kind TEXT NOT NULL CHECK (kind IN ('remove', 'restore')),
 supersedes_seq INTEGER UNIQUE REFERENCES film_catalog_removal_decision (seq),
 origin TEXT NOT NULL CHECK (origin IN ('site', 'mcp')),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24),
 CHECK ((kind = 'remove' AND supersedes_seq IS NULL) OR (kind = 'restore' AND supersedes_seq IS NOT NULL))
) STRICT;

CREATE INDEX film_catalog_removal_decision_by_film ON film_catalog_removal_decision (film_id, seq);

CREATE VIEW film_removed AS
SELECT r.film_id AS film_id, r.seq AS seq, r.recorded_at AS removed_at
FROM film_catalog_removal_decision r
WHERE r.kind = 'remove'
 AND NOT EXISTS (SELECT 1 FROM film_catalog_removal_decision s WHERE s.supersedes_seq = r.seq);

CREATE TRIGGER film_catalog_removal_decision_no_update
BEFORE UPDATE ON film_catalog_removal_decision
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_append_only');
END;

CREATE TRIGGER film_catalog_removal_decision_no_delete
BEFORE DELETE ON film_catalog_removal_decision
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_append_only');
END;

CREATE TRIGGER film_catalog_removal_decision_no_replace
BEFORE INSERT ON film_catalog_removal_decision
WHEN EXISTS (SELECT 1 FROM film_catalog_removal_decision d
 WHERE d.seq = NEW.seq OR d.request_id = NEW.request_id OR d.supersedes_seq = NEW.supersedes_seq)
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_append_only');
END;

CREATE TRIGGER film_catalog_removal_decision_remove
BEFORE INSERT ON film_catalog_removal_decision
WHEN NEW.kind = 'remove' AND EXISTS (SELECT 1 FROM film_removed x WHERE x.film_id = NEW.film_id)
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_active');
END;

CREATE TRIGGER film_catalog_removal_decision_restore
BEFORE INSERT ON film_catalog_removal_decision
WHEN NEW.kind = 'restore' AND NOT EXISTS (SELECT 1 FROM film_removed x WHERE x.film_id = NEW.film_id AND x.seq = NEW.supersedes_seq)
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_not_active');
END;

UPDATE schema_contract
SET version = 113,
    note = 'Schema v113: owner removal of a Film from the catalogue. Follows a complete version 112.'
WHERE id = 1 AND version = 112;
