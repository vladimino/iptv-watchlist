-- Schema v125: the press record, the press intent and the airing context of the owner's correction of one airing's title match (AIR-1318; ADR 0333).
-- The owner assigned number 0125 on 31 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (docs/runbooks/airing-correction-0125-apply.md).
-- It follows a complete version 124 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 124, the no-downgrade
-- trigger exists and no object with a new name exists. The version becomes 125 and never goes back.
-- Compatible additive: three new empty STRICT tables, two indexes and six triggers. No existing object or row is touched.
-- airing_press is evidence, kept indefinitely: it refuses UPDATE, DELETE and a replacing INSERT, so a writer adds a row only
-- when its request_id (and undoes_seq) is new. No foreign key to film, because a Film merge deletes film rows.
-- airing_press_intent records, before a Film is added, whether the press adds it (ADR 0333 decision 10 and Amendment 1); it is
-- append-only in the same way. A press shares its request_id, so an intent without a press is an unfinished one.
-- airing_context is rewritten by the EPG scan and loses a row 72 hours after its airing ended.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 124)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE substr(lower(name), 1, 12) = 'airing_press' OR lower(name) = 'airing_context')
);

CREATE TABLE airing_press (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 200),
 kind TEXT NOT NULL CHECK (kind IN ('choose', 'detach', 'undo')),
 undoes_seq INTEGER UNIQUE REFERENCES airing_press (seq),
 pressed_at TEXT NOT NULL CHECK (length(pressed_at) = 24),
 channel_id TEXT NOT NULL,
 channel TEXT,
 start_ms INTEGER NOT NULL,
 end_ms INTEGER NOT NULL,
 anchor_start_ms INTEGER NOT NULL,
 epg_title TEXT NOT NULL,
 basis TEXT NOT NULL,
 match_reason TEXT,
 refused_film_key TEXT NOT NULL,
 refused_film_id TEXT CHECK (refused_film_id IS NULL OR refused_film_id GLOB 'film:?*'),
 chosen_film_id TEXT CHECK (chosen_film_id IS NULL OR chosen_film_id GLOB 'film:?*'),
 film_added INTEGER NOT NULL DEFAULT 0 CHECK (film_added IN (0, 1)),
 context_json TEXT CHECK (context_json IS NULL OR json_valid(context_json)),
 removed_shows_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(removed_shows_json)),
 removed_history_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(removed_history_json)),
 CHECK ((kind = 'choose') = (chosen_film_id IS NOT NULL)),
 CHECK ((kind = 'undo') = (undoes_seq IS NOT NULL)),
 CHECK (film_added = 0 OR kind = 'choose')
) STRICT;

CREATE INDEX airing_press_by_end ON airing_press (end_ms);

CREATE TRIGGER airing_press_no_update
BEFORE UPDATE ON airing_press
BEGIN
 SELECT RAISE(ABORT, 'airing_press_append_only');
END;

CREATE TRIGGER airing_press_no_delete
BEFORE DELETE ON airing_press
BEGIN
 SELECT RAISE(ABORT, 'airing_press_append_only');
END;

CREATE TRIGGER airing_press_no_replace
BEFORE INSERT ON airing_press
WHEN EXISTS (SELECT 1 FROM airing_press p
 WHERE p.seq = NEW.seq OR p.request_id = NEW.request_id OR p.undoes_seq = NEW.undoes_seq)
BEGIN
 SELECT RAISE(ABORT, 'airing_press_append_only');
END;

CREATE TABLE airing_press_intent (
 request_id TEXT NOT NULL PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 200),
 channel_id TEXT NOT NULL,
 anchor_start_ms INTEGER NOT NULL,
 tmdb_id TEXT NOT NULL CHECK (length(tmdb_id) > 0),
 film_added INTEGER NOT NULL CHECK (film_added IN (0, 1)),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24)
) STRICT, WITHOUT ROWID;

CREATE INDEX airing_press_intent_by_airing ON airing_press_intent (channel_id, tmdb_id, anchor_start_ms);

CREATE TRIGGER airing_press_intent_no_update
BEFORE UPDATE ON airing_press_intent
BEGIN
 SELECT RAISE(ABORT, 'airing_press_intent_append_only');
END;

CREATE TRIGGER airing_press_intent_no_delete
BEFORE DELETE ON airing_press_intent
BEGIN
 SELECT RAISE(ABORT, 'airing_press_intent_append_only');
END;

CREATE TRIGGER airing_press_intent_no_replace
BEFORE INSERT ON airing_press_intent
WHEN EXISTS (SELECT 1 FROM airing_press_intent i WHERE i.request_id = NEW.request_id)
BEGIN
 SELECT RAISE(ABORT, 'airing_press_intent_append_only');
END;

CREATE TABLE airing_context (
 channel_id TEXT NOT NULL,
 start_ms INTEGER NOT NULL,
 end_ms INTEGER NOT NULL,
 context_json TEXT NOT NULL CHECK (json_valid(context_json) AND length(CAST(context_json AS BLOB)) <= 2048),
 PRIMARY KEY (channel_id, start_ms)
) STRICT, WITHOUT ROWID;

UPDATE schema_contract
SET version = 125,
    note = 'Schema v125: the press record, the press intent and the airing context of ADR 0333. Follows a complete version 124.'
WHERE id = 1 AND version = 124;
