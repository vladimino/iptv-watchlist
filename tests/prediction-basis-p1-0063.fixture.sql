-- Exact DDL of film_prediction_basis and its two unique indexes, copied verbatim from PR vladimino/iptv-watchlist#1286, migrations/0063_film_predictions_relational.sql at commit f0a070b (AIR-832).
-- Pinned so tests/prediction-model-input.mjs proves the AIR-833 persisted basis round-trips through the real contract (every CHECK of the table), not a scratch table. The parent tables are not
-- pinned: the test inserts with foreign keys off, so the version/generation relations are not exercised, only the basis columns. Re-pin deliberately when P1 changes.

CREATE TABLE film_prediction_basis (
 id INTEGER PRIMARY KEY,
 film_id TEXT NOT NULL REFERENCES film(id),
 version_id TEXT,
 generation_event_id TEXT,
 role TEXT NOT NULL CHECK (role IN ('generated_with', 'observed_baseline')),
 basis_status TEXT CHECK (basis_status IS NULL OR basis_status = 'observed_unproven_interval'),
 observed_at TEXT CHECK (observed_at IS NULL OR (length(observed_at) = 24 AND substr(observed_at, -1) = 'Z')),
 basis_version INTEGER NOT NULL DEFAULT 1 CHECK (basis_version >= 1),
 year_state TEXT NOT NULL DEFAULT 'unknown' CHECK (year_state IN ('present', 'missing', 'unknown')),
 year_digest TEXT CHECK (year_digest IS NULL OR (length(year_digest) = 64 AND year_digest NOT GLOB '*[^0-9a-f]*')),
 year_digest_source TEXT CHECK (year_digest_source IS NULL OR year_digest_source IN ('field_row', 'value')),
 runtime_state TEXT NOT NULL DEFAULT 'unknown' CHECK (runtime_state IN ('present', 'missing', 'unknown')),
 runtime_digest TEXT CHECK (runtime_digest IS NULL OR (length(runtime_digest) = 64 AND runtime_digest NOT GLOB '*[^0-9a-f]*')),
 runtime_digest_source TEXT CHECK (runtime_digest_source IS NULL OR runtime_digest_source IN ('field_row', 'value')),
 synopsis_state TEXT NOT NULL DEFAULT 'unknown' CHECK (synopsis_state IN ('present', 'missing', 'unknown')),
 synopsis_digest TEXT CHECK (synopsis_digest IS NULL OR (length(synopsis_digest) = 64 AND synopsis_digest NOT GLOB '*[^0-9a-f]*')),
 synopsis_digest_source TEXT CHECK (synopsis_digest_source IS NULL OR synopsis_digest_source IN ('field_row', 'value')),
 genres_state TEXT NOT NULL DEFAULT 'unknown' CHECK (genres_state IN ('present', 'missing', 'unknown')),
 genres_digest TEXT CHECK (genres_digest IS NULL OR (length(genres_digest) = 64 AND genres_digest NOT GLOB '*[^0-9a-f]*')),
 genres_digest_source TEXT CHECK (genres_digest_source IS NULL OR genres_digest_source IN ('field_row', 'value')),
 original_title_state TEXT NOT NULL DEFAULT 'unknown' CHECK (original_title_state IN ('present', 'missing', 'unknown')),
 original_title TEXT CHECK (original_title IS NULL OR length(original_title) >= 1),
 credits_state TEXT NOT NULL DEFAULT 'unknown' CHECK (credits_state IN ('present', 'missing', 'unknown')),
 credits_signature TEXT CHECK (credits_signature IS NULL OR length(credits_signature) >= 1),
 credits_people_version INTEGER,
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24 AND substr(recorded_at, -1) = 'Z'),
 CHECK ((version_id IS NULL) <> (generation_event_id IS NULL)),
 CHECK ((role = 'generated_with' AND basis_status IS NULL AND observed_at IS NULL) OR (role = 'observed_baseline' AND basis_status IS NOT NULL AND observed_at IS NOT NULL)),
 -- A value exists exactly when its state is 'present'; a digest has its source exactly when it exists.
 CHECK ((year_state = 'present') = (year_digest IS NOT NULL) AND (year_digest IS NULL) = (year_digest_source IS NULL)),
 CHECK ((runtime_state = 'present') = (runtime_digest IS NOT NULL) AND (runtime_digest IS NULL) = (runtime_digest_source IS NULL)),
 CHECK ((synopsis_state = 'present') = (synopsis_digest IS NOT NULL) AND (synopsis_digest IS NULL) = (synopsis_digest_source IS NULL)),
 CHECK ((genres_state = 'present') = (genres_digest IS NOT NULL) AND (genres_digest IS NULL) = (genres_digest_source IS NULL)),
 CHECK ((original_title_state = 'present') = (original_title IS NOT NULL)),
 CHECK ((credits_state = 'present') = (credits_signature IS NOT NULL)),
 FOREIGN KEY (film_id, version_id) REFERENCES film_prediction_version(film_id, version_id),
 FOREIGN KEY (film_id, generation_event_id) REFERENCES film_prediction_fingerprint_generation(film_id, generation_event_id)
) STRICT;

CREATE UNIQUE INDEX film_prediction_basis_by_version ON film_prediction_basis (film_id, version_id, role) WHERE version_id IS NOT NULL;
CREATE UNIQUE INDEX film_prediction_basis_by_generation ON film_prediction_basis (film_id, generation_event_id, role) WHERE generation_event_id IS NOT NULL;
