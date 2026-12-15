-- Schema v79: empty STRICT person_portrait_source (ADR 0236 decision 8; AIR-898).
-- The number 0079 was assigned by the owner (recorded on AIR-898, 15 Dec 2026). This file follows a complete version 78.
-- It refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check rejects,
-- unless the contract is exactly version 78, the no-downgrade trigger, person, person_record and film_person_authority exist, and none of the eight
-- new names exists. The version becomes 79 and never goes back. A deploy does not apply it. Applying it writes no portrait row and does not backfill.
-- Carrier statements below are the staged file migrations/staged/person-portrait-source.sql with comments removed, byte for byte.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 78)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person_record')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_person_authority')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source_by_person')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source_marker_insert')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source_marker_update')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source_marker_delete')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source_membership_insert')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source_membership_update')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'person_portrait_source_immutable')
);
CREATE TABLE person_portrait_source (
 record_id TEXT NOT NULL REFERENCES person_record(record_id),
 person_id TEXT NOT NULL REFERENCES person(id),
 source TEXT NOT NULL CHECK (source IN ('tmdb', 'wikidata')),
 status TEXT NOT NULL CHECK (status IN ('present', 'absent', 'unusable')),
 reference TEXT CHECK (reference IS NULL OR length(reference) BETWEEN 1 AND 500),
 source_file TEXT CHECK (source_file IS NULL OR length(source_file) BETWEEN 1 AND 300),
 license TEXT CHECK (license IS NULL OR length(license) BETWEEN 1 AND 120),
 license_url TEXT CHECK (license_url IS NULL OR length(license_url) BETWEEN 1 AND 300),
 attribution TEXT CHECK (attribution IS NULL OR length(attribution) BETWEEN 1 AND 500),
 source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 200),
 provenance_json TEXT CHECK (provenance_json IS NULL OR json_valid(provenance_json)),
 request_id TEXT CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 200),
 observed_at TEXT NOT NULL CHECK (length(observed_at) = 24),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 PRIMARY KEY (record_id, source),
 CHECK ((status = 'present') = (reference IS NOT NULL)),
 CHECK (status <> 'absent' OR (license IS NULL AND license_url IS NULL AND attribution IS NULL))
) STRICT;
CREATE INDEX person_portrait_source_by_person ON person_portrait_source (person_id, source);
CREATE TRIGGER person_portrait_source_marker_insert BEFORE INSERT ON person_portrait_source FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_portrait_source_marker_update BEFORE UPDATE ON person_portrait_source FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_portrait_source_marker_delete BEFORE DELETE ON person_portrait_source FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_portrait_source_membership_insert BEFORE INSERT ON person_portrait_source FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_portrait_source_membership_update BEFORE UPDATE ON person_portrait_source FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_portrait_source_immutable BEFORE UPDATE ON person_portrait_source FOR EACH ROW
WHEN NEW.record_id IS NOT OLD.record_id OR NEW.source IS NOT OLD.source
BEGIN SELECT RAISE(ABORT, 'person_portrait_source_immutable'); END;
UPDATE schema_contract
SET version = 79,
    note = 'Schema v79: empty STRICT person_portrait_source, person_portrait_source_by_person and six triggers. No existing row rewritten. Follows a complete version 78.'
WHERE id = 1 AND version = 78;
