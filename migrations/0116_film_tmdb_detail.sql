-- Schema v116: production countries and played or voiced characters of a Film, observed at TMDB (ADR 0244 amendment).
-- The owner assigned number 0116 on 27 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval. It also starts the background fill: the seed below is its queue.
-- It follows a complete version 115 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 115, the no-downgrade
-- trigger exists, the table of 0115 exists and no object with a new name exists. The version becomes 116 and never goes back.
-- Compatible additive: three new STRICT tables, two indexes and two triggers on film_external_id. No existing row is changed.
-- One row per value: a Film has several countries, an actor several characters. Country names are not stored.
-- A film merge deletes the retired film row, so every new table follows its Film by ON DELETE CASCADE.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 115)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'display_count_summary')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('film_tmdb_detail', 'film_production_country', 'film_character',
  'film_tmdb_detail_pending', 'film_production_country_by_code', 'film_character_by_record',
  'film_tmdb_detail_anchor_insert', 'film_tmdb_detail_anchor_update'))
);

-- What was observed per Film, and what is still owed: observed_at NULL is pending.
CREATE TABLE film_tmdb_detail (
 film_id TEXT PRIMARY KEY REFERENCES film(id) ON DELETE CASCADE,
 tmdb_id TEXT NOT NULL CHECK (length(tmdb_id) BETWEEN 1 AND 12),
 observed_at TEXT CHECK (observed_at IS NULL OR length(observed_at) = 24),
 failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
 retry_at TEXT NOT NULL DEFAULT ''
) STRICT, WITHOUT ROWID;
CREATE INDEX film_tmdb_detail_pending ON film_tmdb_detail (retry_at, film_id) WHERE observed_at IS NULL;

CREATE TABLE film_production_country (
 film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
 country_code TEXT NOT NULL CHECK (country_code GLOB '[A-Z][A-Z]'),
 position INTEGER NOT NULL CHECK (position >= 0),
 PRIMARY KEY (film_id, country_code)
) STRICT, WITHOUT ROWID;
CREATE INDEX film_production_country_by_code ON film_production_country (country_code, film_id);

-- record_id is the TMDB actor record (person:tmdb_actor/<id>), so a Person merge or split moves nothing here.
CREATE TABLE film_character (
 film_id TEXT NOT NULL REFERENCES film(id) ON DELETE CASCADE,
 record_id TEXT NOT NULL CHECK (record_id GLOB 'person:tmdb_actor/?*' AND length(record_id) <= 300),
 position INTEGER NOT NULL CHECK (position >= 0),
 character_name TEXT CHECK (character_name IS NULL OR length(character_name) BETWEEN 1 AND 500),
 voice INTEGER NOT NULL CHECK (voice IN (0, 1)),
 PRIMARY KEY (film_id, record_id, position),
 CHECK (character_name IS NOT NULL OR voice = 1)
) STRICT, WITHOUT ROWID;
CREATE INDEX film_character_by_record ON film_character (record_id, film_id);

INSERT INTO film_tmdb_detail (film_id, tmdb_id)
SELECT film_id, MIN(value) FROM film_external_id
WHERE scheme = 'tmdb' AND trusted = 1 AND conflicting = 0 AND length(value) BETWEEN 1 AND 12
GROUP BY film_id HAVING COUNT(*) = 1;

-- A new or changed TMDB id of a Film owes one observation; facts of the previous record are dropped with it.
CREATE TRIGGER film_tmdb_detail_anchor_insert AFTER INSERT ON film_external_id FOR EACH ROW
WHEN NEW.scheme = 'tmdb' AND NEW.trusted = 1 AND NEW.conflicting = 0 AND length(NEW.value) BETWEEN 1 AND 12
BEGIN
 DELETE FROM film_production_country WHERE film_id = NEW.film_id AND EXISTS (SELECT 1 FROM film_tmdb_detail d WHERE d.film_id = NEW.film_id AND d.tmdb_id <> NEW.value);
 DELETE FROM film_character WHERE film_id = NEW.film_id AND EXISTS (SELECT 1 FROM film_tmdb_detail d WHERE d.film_id = NEW.film_id AND d.tmdb_id <> NEW.value);
 INSERT INTO film_tmdb_detail (film_id, tmdb_id) VALUES (NEW.film_id, NEW.value)
 ON CONFLICT (film_id) DO UPDATE SET tmdb_id = excluded.tmdb_id, observed_at = NULL, failures = 0, retry_at = ''
 WHERE film_tmdb_detail.tmdb_id <> excluded.tmdb_id;
END;

CREATE TRIGGER film_tmdb_detail_anchor_update AFTER UPDATE ON film_external_id FOR EACH ROW
WHEN NEW.scheme = 'tmdb' AND NEW.trusted = 1 AND NEW.conflicting = 0 AND length(NEW.value) BETWEEN 1 AND 12
BEGIN
 DELETE FROM film_production_country WHERE film_id = NEW.film_id AND EXISTS (SELECT 1 FROM film_tmdb_detail d WHERE d.film_id = NEW.film_id AND d.tmdb_id <> NEW.value);
 DELETE FROM film_character WHERE film_id = NEW.film_id AND EXISTS (SELECT 1 FROM film_tmdb_detail d WHERE d.film_id = NEW.film_id AND d.tmdb_id <> NEW.value);
 INSERT INTO film_tmdb_detail (film_id, tmdb_id) VALUES (NEW.film_id, NEW.value)
 ON CONFLICT (film_id) DO UPDATE SET tmdb_id = excluded.tmdb_id, observed_at = NULL, failures = 0, retry_at = ''
 WHERE film_tmdb_detail.tmdb_id <> excluded.tmdb_id;
END;

UPDATE schema_contract
SET version = 116,
    note = 'Schema v116: film_tmdb_detail, film_production_country and film_character. Follows a complete version 115.'
WHERE id = 1 AND version = 115;
