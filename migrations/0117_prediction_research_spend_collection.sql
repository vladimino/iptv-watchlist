-- Schema v117: facts extracted for a prediction, spend of the Worker executor, and the TMDB collection of a Film (ADR 0318).
-- The owner assigned number 0117 on 28 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- It follows a complete version 116 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 116, the no-downgrade
-- trigger exists, the table of 0116 exists and no object with a new name exists. The version becomes 117 and never goes back.
-- Compatible additive: three new STRICT tables and one index, all empty. No existing row is read or changed, no trigger.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 116)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_tmdb_detail')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('film_prediction_research', 'prediction_spend',
  'film_tmdb_collection', 'film_tmdb_collection_by_collection'))
);

-- The current extracted facts of a Film: one row, replaced by a newer extraction. Raw source text is never stored.
CREATE TABLE film_prediction_research (
 film_id TEXT PRIMARY KEY REFERENCES film(id) ON DELETE CASCADE,
 input_digest TEXT NOT NULL CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
 model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 100),
 facts_json TEXT NOT NULL CHECK (json_valid(facts_json) AND length(facts_json) <= 24000),
 sources_json TEXT NOT NULL CHECK (json_valid(sources_json) AND json_type(sources_json) = 'array' AND length(sources_json) <= 8000),
 extracted_at TEXT NOT NULL CHECK (length(extracted_at) = 24)
) STRICT, WITHOUT ROWID;

-- What the executor has spent, per UTC month and service, in millionths of a US dollar. The monthly limit reads these rows.
CREATE TABLE prediction_spend (
 month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
 service TEXT NOT NULL CHECK (service IN ('search', 'model')),
 calls INTEGER NOT NULL CHECK (calls >= 0),
 micro_usd INTEGER NOT NULL CHECK (micro_usd >= 0),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 PRIMARY KEY (month, service)
) STRICT, WITHOUT ROWID;

-- What TMDB said about the series of a Film. No row: not observed. collection_id NULL: observed, no collection.
-- A row counts only while tmdb_id is still the TMDB id of the Film, so a changed anchor needs no trigger.
CREATE TABLE film_tmdb_collection (
 film_id TEXT PRIMARY KEY REFERENCES film(id) ON DELETE CASCADE,
 tmdb_id TEXT NOT NULL CHECK (length(tmdb_id) BETWEEN 1 AND 12),
 collection_id INTEGER CHECK (collection_id IS NULL OR collection_id > 0),
 observed_at TEXT NOT NULL CHECK (length(observed_at) = 24)
) STRICT, WITHOUT ROWID;
CREATE INDEX film_tmdb_collection_by_collection ON film_tmdb_collection (collection_id, film_id) WHERE collection_id IS NOT NULL;

UPDATE schema_contract
SET version = 117,
    note = 'Schema v117: film_prediction_research, prediction_spend and film_tmdb_collection. Follows a complete version 116.'
WHERE id = 1 AND version = 116;
