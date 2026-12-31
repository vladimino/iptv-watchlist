-- Schema v126: the stored derived Person name (AIR-1319; ADR 0334).
-- The owner assigned number 0126 on 31 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (docs/runbooks/person-display-name.md).
-- It follows a complete version 125 (0125 of AIR-1318) and refuses anything else before it creates an object: the first
-- statement inserts a schema_contract row with id 0, which the id check
-- rejects, unless the contract is at such a version, the no-downgrade trigger exists and no object has a new name.
-- The version becomes 126 and never goes back.
-- One new empty STRICT table, a projection and never an authority, and triggers that delete the row of every holder of a
-- name input that changed, for any writer. No existing object or row is touched and nothing is backfilled.
-- A migration that rebuilds person_record, person_dimension, person_localization_source or person_record_alias drops these
-- triggers: it recreates them and empties person_display_name.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 125)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE substr(lower(name), 1, 19) = 'person_display_name')
);

CREATE TABLE person_display_name (
 person_id TEXT NOT NULL PRIMARY KEY,
 preferred_name TEXT,
 original_name TEXT,
 name_status TEXT NOT NULL CHECK (name_status IN ('owner', 'external', 'provisional', 'missing')),
 conflicts_json TEXT NOT NULL CHECK (json_valid(conflicts_json) AND json_type(conflicts_json) = 'array'),
 rules_version INTEGER NOT NULL CHECK (rules_version >= 1)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER person_display_name_member_insert
AFTER INSERT ON person_record
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (NEW.person_id);
END;

CREATE TRIGGER person_display_name_member_delete
AFTER DELETE ON person_record
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (OLD.person_id);
END;

CREATE TRIGGER person_display_name_member_update
AFTER UPDATE OF record_id, person_id ON person_record
WHEN OLD.record_id IS NOT NEW.record_id OR OLD.person_id IS NOT NEW.person_id
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (OLD.person_id, NEW.person_id);
END;

CREATE TRIGGER person_display_name_dimension_insert
AFTER INSERT ON person_dimension
WHEN NEW.dimension = 'localization'
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (NEW.person_id));
END;

CREATE TRIGGER person_display_name_dimension_delete
AFTER DELETE ON person_dimension
WHEN OLD.dimension = 'localization'
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (OLD.person_id));
END;

CREATE TRIGGER person_display_name_dimension_update
AFTER UPDATE OF person_id, dimension, status, source, authority, value, provenance_json, updated_at ON person_dimension
WHEN (OLD.dimension = 'localization' OR NEW.dimension = 'localization')
 AND (OLD.person_id IS NOT NEW.person_id OR OLD.dimension IS NOT NEW.dimension OR OLD.status IS NOT NEW.status OR OLD.source IS NOT NEW.source OR OLD.authority IS NOT NEW.authority OR OLD.value IS NOT NEW.value OR OLD.provenance_json IS NOT NEW.provenance_json OR OLD.updated_at IS NOT NEW.updated_at)
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (OLD.person_id, NEW.person_id));
END;

CREATE TRIGGER person_display_name_source_insert
AFTER INSERT ON person_localization_source
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (NEW.person_id));
END;

CREATE TRIGGER person_display_name_source_delete
AFTER DELETE ON person_localization_source
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (OLD.person_id));
END;

CREATE TRIGGER person_display_name_source_update
AFTER UPDATE OF person_id, source, value, source_version, provenance_json, observed_at ON person_localization_source
WHEN OLD.person_id IS NOT NEW.person_id OR OLD.source IS NOT NEW.source OR OLD.value IS NOT NEW.value OR OLD.source_version IS NOT NEW.source_version OR OLD.provenance_json IS NOT NEW.provenance_json OR OLD.observed_at IS NOT NEW.observed_at
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (OLD.person_id, NEW.person_id));
END;

CREATE TRIGGER person_display_name_alias_insert
AFTER INSERT ON person_record_alias
WHEN NEW.kind = 'name'
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (NEW.record_id));
END;

CREATE TRIGGER person_display_name_alias_delete
AFTER DELETE ON person_record_alias
WHEN OLD.kind = 'name'
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (OLD.record_id));
END;

CREATE TRIGGER person_display_name_alias_update
AFTER UPDATE OF record_id, kind, value, source, type ON person_record_alias
WHEN (OLD.kind = 'name' OR NEW.kind = 'name')
 AND (OLD.record_id IS NOT NEW.record_id OR OLD.kind IS NOT NEW.kind OR OLD.value IS NOT NEW.value OR OLD.source IS NOT NEW.source OR OLD.type IS NOT NEW.type)
BEGIN
 DELETE FROM person_display_name WHERE person_id IN (SELECT person_id FROM person_record WHERE record_id IN (OLD.record_id, NEW.record_id));
END;

UPDATE schema_contract
SET version = 126,
    note = 'Schema v126: the stored derived Person name of ADR 0334. Follows a complete version 125.'
WHERE id = 1 AND version = 125;
