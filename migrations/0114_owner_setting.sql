-- Schema v114: the owner-edited settings and their history (ADR 0291 amendment 5).
-- The owner assigned number 0114 on 26 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- It follows a complete version 113 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 113, the no-downgrade
-- trigger exists, the table of 0113 exists and no object with a new name exists. The version becomes 114 and never goes back.
-- Compatible additive: two new empty STRICT tables and eight triggers. No existing object or row is touched.
-- Generic on purpose: a later setting is a new key in the code registry (src/owner-settings.js), not a migration.
-- No row, or a NULL value, means the built-in default (a Worker variable or a code constant).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 113)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_catalog_removal_decision')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE substr(name, 1, 13) = 'owner_setting')
);

CREATE TABLE owner_setting (
 key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_.]*'),
 value TEXT CHECK (value IS NULL OR (length(value) <= 4000 AND json_valid(value))),
 revision INTEGER NOT NULL CHECK (revision >= 1),
 changed_at TEXT NOT NULL CHECK (length(changed_at) = 24),
 changed_by TEXT NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 200)
) STRICT;

CREATE TABLE owner_setting_history (
 key TEXT NOT NULL,
 revision INTEGER NOT NULL,
 value TEXT,
 changed_at TEXT NOT NULL,
 changed_by TEXT NOT NULL,
 PRIMARY KEY (key, revision)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER owner_setting_first_revision
BEFORE INSERT ON owner_setting
WHEN NEW.revision <> 1 OR EXISTS (SELECT 1 FROM owner_setting s WHERE s.key = NEW.key)
BEGIN
 SELECT RAISE(ABORT, 'owner_setting_revision');
END;

CREATE TRIGGER owner_setting_next_revision
BEFORE UPDATE ON owner_setting
WHEN NEW.key <> OLD.key OR NEW.revision <> OLD.revision + 1
BEGIN
 SELECT RAISE(ABORT, 'owner_setting_revision');
END;

CREATE TRIGGER owner_setting_no_delete
BEFORE DELETE ON owner_setting
BEGIN
 SELECT RAISE(ABORT, 'owner_setting_no_delete');
END;

CREATE TRIGGER owner_setting_record_insert
AFTER INSERT ON owner_setting
BEGIN
 INSERT INTO owner_setting_history (key, revision, value, changed_at, changed_by) VALUES (NEW.key, NEW.revision, NEW.value, NEW.changed_at, NEW.changed_by);
END;

CREATE TRIGGER owner_setting_record_update
AFTER UPDATE ON owner_setting
BEGIN
 INSERT INTO owner_setting_history (key, revision, value, changed_at, changed_by) VALUES (NEW.key, NEW.revision, NEW.value, NEW.changed_at, NEW.changed_by);
END;

CREATE TRIGGER owner_setting_history_no_replace
BEFORE INSERT ON owner_setting_history
WHEN EXISTS (SELECT 1 FROM owner_setting_history h WHERE h.key = NEW.key AND h.revision = NEW.revision)
BEGIN
 SELECT RAISE(ABORT, 'owner_setting_history_append_only');
END;

CREATE TRIGGER owner_setting_history_append_only
BEFORE UPDATE ON owner_setting_history
BEGIN
 SELECT RAISE(ABORT, 'owner_setting_history_append_only');
END;

CREATE TRIGGER owner_setting_history_no_delete
BEFORE DELETE ON owner_setting_history
BEGIN
 SELECT RAISE(ABORT, 'owner_setting_history_append_only');
END;

UPDATE schema_contract
SET version = 114,
    note = 'Schema v114: owner_setting and its history, the owner-edited settings. Follows a complete version 113.'
WHERE id = 1 AND version = 113;
