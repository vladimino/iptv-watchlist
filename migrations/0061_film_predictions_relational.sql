-- Schema v61: the inert relational Predictions model keyed by film.id (ADR 0245 decisions 2, 3, 7, 9, 10, 11 and 16 node P1, Accepted; AIR-832).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO (P7). It writes no prediction row, no basis, no retry row and no profile chunk: the only
-- row it writes is the schema_contract version. No reader, writer or repository uses the new objects yet (P2 adds the dormant repository). The legacy authority
-- (prediction_pointer, prediction_fingerprint, prediction_lineage, prediction_queue, prediction_profile and the R2 bodies) keeps running unchanged whether or not this
-- file is applied, and nothing in it changes a legacy table.
-- Every Film relation is one foreign key to the canonical film.id (INV-4, INV-6). A historical storage key is never a key here; it exists only as the evidence column
-- historical_key of film_prediction_reconciliation.
-- Entities (all STRICT):
--   film_prediction_fingerprint             fingerprint CONTENT, (film_id, fingerprint_hash). Immutable. Content identity is not generation identity.
--   film_prediction_fingerprint_generation  one row per actual generation OCCURRENCE, (film_id, generation_event_id). Immutable except the one-way invalidated_at.
--   film_prediction_version                 one prediction version, (film_id, version_id = canonical content hash), with its EXACT binding to a generation (id, hash and
--                                           schema version, one composite foreign key). Immutable. The single payload_json replaces the pointer display copy.
--   film_prediction_assessment              the optional assessment, child of one version, at most 3,000 bytes (ADR 0132). Immutable.
--   film_prediction_basis                   input basis, child of exactly one version OR one generation, role generated_with or observed_baseline. Immutable. It stores the
--                                           per-field values the Film domain already holds (film_metadata_field.value_digest, film_metadata.people_version, film.original_title)
--                                           so a material change is an indexed comparison with no hashing in SQL; no metadata projection is created.
--   film_prediction_pointer                 the current pointer, one row per Film: the current version and, independently, the current usable fingerprint generation.
--   film_prediction_lineage                 append-only, a version that is no longer current, with the reason.
--   film_prediction_reconciliation          append-only, one row per attributed historical holder version (evidence and parity).
--   film_prediction_retry                   the per-Film retry or hold control state of ADR 0152 (success deletes the row).
--   prediction_profile_chunk                the body of a profile version as bounded rows, hanging off the EXISTING prediction_profile header (no second profile authority).
-- Deliberately NOT created: a verdict memo (ADR 0245 section 3: only if proven needed offline; P1 did not prove it, a later additive migration may add it with that evidence),
-- a metadata material-version projection (reusable per-field digests and people_version exist), a derived queue, lane, count or signature, and any table for runners,
-- leases, runs, stages, outbox or recovery intents (existing families, unchanged contract).
-- It follows a complete version 60 and refuses anything else before it creates an object, and a partial presence of any new object fails closed. The version becomes 61
-- and never goes down. If another change takes 61 first, this file is renumbered at merge (the on-hold files reserve no number).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 60)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (
  'film', 'film_redirect', 'film_metadata', 'film_metadata_field', 'film_search_term', 'film_search_sort', 'prediction_profile', 'prediction_pointer', 'prediction_fingerprint', 'prediction_lineage'
 )) = 10
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name LIKE 'film_prediction\_%' ESCAPE '\' OR name = 'prediction_profile_chunk' OR name LIKE 'prediction_profile_chunk\_%' ESCAPE '\')
);

CREATE TABLE film_prediction_fingerprint (
 film_id TEXT NOT NULL REFERENCES film(id),
 fingerprint_hash TEXT NOT NULL CHECK (length(fingerprint_hash) = 64 AND fingerprint_hash NOT GLOB '*[^0-9a-f]*'),
 features_json TEXT NOT NULL CHECK (json_valid(features_json) AND length(features_json) BETWEEN 2 AND 12000),
 content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24 AND substr(created_at, -1) = 'Z'),
 PRIMARY KEY (film_id, fingerprint_hash)
) STRICT, WITHOUT ROWID;

CREATE TABLE film_prediction_fingerprint_generation (
 film_id TEXT NOT NULL REFERENCES film(id),
 generation_event_id TEXT NOT NULL CHECK (length(generation_event_id) BETWEEN 1 AND 300),
 fingerprint_hash TEXT NOT NULL,
 schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
 prompt_version INTEGER NOT NULL CHECK (prompt_version >= 1),
 origin TEXT NOT NULL CHECK (origin IN ('generated', 'legacy_import')),
 run_id TEXT CHECK (run_id IS NULL OR length(run_id) BETWEEN 1 AND 100),
 input_digest TEXT CHECK (input_digest IS NULL OR length(input_digest) BETWEEN 1 AND 128),
 discriminator INTEGER NOT NULL DEFAULT 0 CHECK (discriminator >= 0),
 produced TEXT NOT NULL CHECK (produced IN ('generated', 'partial', 'unknown')),
 produced_fields_json TEXT CHECK (produced_fields_json IS NULL OR (json_valid(produced_fields_json) AND json_type(produced_fields_json) = 'array')),
 generated_at TEXT CHECK (generated_at IS NULL OR (length(generated_at) = 24 AND substr(generated_at, -1) = 'Z')),
 evidence_json TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json)),
 invalidated_at TEXT CHECK (invalidated_at IS NULL OR (length(invalidated_at) = 24 AND substr(invalidated_at, -1) = 'Z')),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24 AND substr(created_at, -1) = 'Z'),
 PRIMARY KEY (film_id, generation_event_id),
 UNIQUE (film_id, generation_event_id, fingerprint_hash, schema_version),
 FOREIGN KEY (film_id, fingerprint_hash) REFERENCES film_prediction_fingerprint(film_id, fingerprint_hash),
 CHECK ((produced = 'partial') = (produced_fields_json IS NOT NULL)),
 CHECK (origin <> 'legacy_import' OR (produced = 'unknown' AND prompt_version = 1 AND run_id IS NULL AND input_digest IS NULL)),
 CHECK (origin <> 'generated' OR (produced IN ('generated', 'partial') AND run_id IS NOT NULL AND input_digest IS NOT NULL AND generated_at IS NOT NULL))
) STRICT, WITHOUT ROWID;

-- An exact submit replay reuses the occurrence: the submit idempotency identity (run, Film, input digest) plus the explicit discriminator is unique. An independent
-- regeneration with identical content is a NEW occurrence (a new discriminator or run), never a content-equality collapse.
CREATE UNIQUE INDEX film_prediction_generation_replay ON film_prediction_fingerprint_generation (film_id, run_id, input_digest, discriminator) WHERE run_id IS NOT NULL;
CREATE INDEX film_prediction_generation_by_content ON film_prediction_fingerprint_generation (film_id, fingerprint_hash, generated_at);

CREATE TABLE film_prediction_version (
 film_id TEXT NOT NULL REFERENCES film(id),
 version_id TEXT NOT NULL CHECK (length(version_id) = 64 AND version_id NOT GLOB '*[^0-9a-f]*'),
 predicted_rating REAL NOT NULL CHECK (predicted_rating BETWEEN 0.5 AND 5 AND predicted_rating * 2 = round(predicted_rating * 2)),
 probability_4plus REAL NOT NULL CHECK (probability_4plus BETWEEN 0 AND 1),
 confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
 profile_version INTEGER NOT NULL CHECK (profile_version >= 1),
 profile_hash TEXT NOT NULL CHECK (length(profile_hash) = 64 AND profile_hash NOT GLOB '*[^0-9a-f]*'),
 prediction_prompt_version INTEGER NOT NULL CHECK (prediction_prompt_version >= 1),
 run_id TEXT CHECK (run_id IS NULL OR length(run_id) BETWEEN 1 AND 100),
 generated_at TEXT CHECK (generated_at IS NULL OR (length(generated_at) = 24 AND substr(generated_at, -1) = 'Z')),
 bound_fingerprint_generation_id TEXT NOT NULL,
 bound_fingerprint_hash TEXT NOT NULL,
 bound_fingerprint_schema_version INTEGER NOT NULL,
 payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
 payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*'),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24 AND substr(created_at, -1) = 'Z'),
 PRIMARY KEY (film_id, version_id),
 FOREIGN KEY (film_id, bound_fingerprint_generation_id, bound_fingerprint_hash, bound_fingerprint_schema_version)
  REFERENCES film_prediction_fingerprint_generation(film_id, generation_event_id, fingerprint_hash, schema_version)
) STRICT, WITHOUT ROWID;

CREATE TABLE film_prediction_assessment (
 film_id TEXT NOT NULL,
 version_id TEXT NOT NULL,
 assessment_json TEXT NOT NULL CHECK (json_valid(assessment_json) AND length(CAST(assessment_json AS BLOB)) BETWEEN 2 AND 3000),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24 AND substr(created_at, -1) = 'Z'),
 PRIMARY KEY (film_id, version_id),
 FOREIGN KEY (film_id, version_id) REFERENCES film_prediction_version(film_id, version_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE film_prediction_basis (
 id INTEGER PRIMARY KEY,
 film_id TEXT NOT NULL REFERENCES film(id),
 version_id TEXT,
 generation_event_id TEXT,
 role TEXT NOT NULL CHECK (role IN ('generated_with', 'observed_baseline')),
 basis_status TEXT CHECK (basis_status IS NULL OR basis_status = 'observed_unproven_interval'),
 observed_at TEXT CHECK (observed_at IS NULL OR (length(observed_at) = 24 AND substr(observed_at, -1) = 'Z')),
 year_digest TEXT CHECK (year_digest IS NULL OR (length(year_digest) = 64 AND year_digest NOT GLOB '*[^0-9a-f]*')),
 runtime_digest TEXT CHECK (runtime_digest IS NULL OR (length(runtime_digest) = 64 AND runtime_digest NOT GLOB '*[^0-9a-f]*')),
 synopsis_digest TEXT CHECK (synopsis_digest IS NULL OR (length(synopsis_digest) = 64 AND synopsis_digest NOT GLOB '*[^0-9a-f]*')),
 genres_digest TEXT CHECK (genres_digest IS NULL OR (length(genres_digest) = 64 AND genres_digest NOT GLOB '*[^0-9a-f]*')),
 original_title TEXT,
 credits_version INTEGER CHECK (credits_version IS NULL OR credits_version >= 0),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24 AND substr(recorded_at, -1) = 'Z'),
 CHECK ((version_id IS NULL) <> (generation_event_id IS NULL)),
 CHECK ((role = 'generated_with' AND basis_status IS NULL AND observed_at IS NULL) OR (role = 'observed_baseline' AND basis_status IS NOT NULL AND observed_at IS NOT NULL)),
 FOREIGN KEY (film_id, version_id) REFERENCES film_prediction_version(film_id, version_id),
 FOREIGN KEY (film_id, generation_event_id) REFERENCES film_prediction_fingerprint_generation(film_id, generation_event_id)
) STRICT;

CREATE UNIQUE INDEX film_prediction_basis_by_version ON film_prediction_basis (film_id, version_id, role) WHERE version_id IS NOT NULL;
CREATE UNIQUE INDEX film_prediction_basis_by_generation ON film_prediction_basis (film_id, generation_event_id, role) WHERE generation_event_id IS NOT NULL;

CREATE TABLE film_prediction_pointer (
 film_id TEXT PRIMARY KEY REFERENCES film(id),
 state TEXT NOT NULL CHECK (state IN ('present', 'conflict')),
 version_id TEXT,
 current_fingerprint_generation_id TEXT,
 reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24 AND substr(updated_at, -1) = 'Z'),
 FOREIGN KEY (film_id, version_id) REFERENCES film_prediction_version(film_id, version_id),
 FOREIGN KEY (film_id, current_fingerprint_generation_id) REFERENCES film_prediction_fingerprint_generation(film_id, generation_event_id),
 CHECK ((state = 'present' AND version_id IS NOT NULL) OR (state = 'conflict' AND version_id IS NULL AND reason IS NOT NULL))
) STRICT, WITHOUT ROWID;

CREATE INDEX film_prediction_pointer_conflict ON film_prediction_pointer (film_id) WHERE state = 'conflict';

CREATE TABLE film_prediction_lineage (
 film_id TEXT NOT NULL,
 version_id TEXT NOT NULL,
 replaced_at TEXT NOT NULL CHECK (length(replaced_at) = 24 AND substr(replaced_at, -1) = 'Z'),
 reason TEXT NOT NULL CHECK (reason IN ('superseded', 'reconciled_equivalent', 'reconciled_dominated', 'stale_vs_compatible', 'conflict_evidence', 'unproven')),
 detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
 PRIMARY KEY (film_id, version_id),
 FOREIGN KEY (film_id, version_id) REFERENCES film_prediction_version(film_id, version_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX film_prediction_lineage_by_time ON film_prediction_lineage (film_id, replaced_at, version_id);

CREATE TABLE film_prediction_reconciliation (
 film_id TEXT NOT NULL REFERENCES film(id),
 historical_key TEXT NOT NULL CHECK (length(historical_key) BETWEEN 1 AND 200),
 version_ref TEXT NOT NULL CHECK (length(version_ref) BETWEEN 1 AND 200),
 kind TEXT NOT NULL CHECK (kind IN ('prediction', 'fingerprint')),
 content_hash TEXT CHECK (content_hash IS NULL OR (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*')),
 source_object_key TEXT CHECK (source_object_key IS NULL OR length(source_object_key) BETWEEN 1 AND 400),
 classification TEXT NOT NULL CHECK (classification IN ('chosen_current', 'lineage', 'unproven')),
 reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 80),
 version_id TEXT,
 generation_event_id TEXT,
 comparator_version INTEGER NOT NULL CHECK (comparator_version >= 1),
 explanation_json TEXT NOT NULL CHECK (json_valid(explanation_json)),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24 AND substr(recorded_at, -1) = 'Z'),
 PRIMARY KEY (film_id, historical_key, version_ref),
 FOREIGN KEY (film_id, version_id) REFERENCES film_prediction_version(film_id, version_id),
 FOREIGN KEY (film_id, generation_event_id) REFERENCES film_prediction_fingerprint_generation(film_id, generation_event_id),
 CHECK ((kind = 'prediction' AND generation_event_id IS NULL) OR (kind = 'fingerprint' AND version_id IS NULL)),
 CHECK (classification <> 'chosen_current' OR version_id IS NOT NULL OR generation_event_id IS NOT NULL)
) STRICT, WITHOUT ROWID;

CREATE TABLE film_prediction_retry (
 film_id TEXT PRIMARY KEY REFERENCES film(id),
 attempts INTEGER NOT NULL CHECK (attempts >= 1),
 retry_at TEXT CHECK (retry_at IS NULL OR (length(retry_at) = 24 AND substr(retry_at, -1) = 'Z')),
 failed_at TEXT NOT NULL CHECK (length(failed_at) = 24 AND substr(failed_at, -1) = 'Z'),
 kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 80),
 last_run_id TEXT CHECK (last_run_id IS NULL OR length(last_run_id) BETWEEN 1 AND 100),
 validation_summary_json TEXT CHECK (validation_summary_json IS NULL OR json_valid(validation_summary_json)),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24 AND substr(updated_at, -1) = 'Z')
) STRICT, WITHOUT ROWID;

-- Diagnostics of ADR 0152 (retryExhausted, deferredByRetry, nextRetryAt) are indexed counts over the failure rows only, never over the catalog.
CREATE INDEX film_prediction_retry_by_attempts ON film_prediction_retry (attempts, film_id);
CREATE INDEX film_prediction_retry_by_time ON film_prediction_retry (retry_at, film_id) WHERE retry_at IS NOT NULL;

CREATE TABLE prediction_profile_chunk (
 version INTEGER NOT NULL REFERENCES prediction_profile(version),
 ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
 chunk_text TEXT NOT NULL CHECK (length(CAST(chunk_text AS BLOB)) BETWEEN 1 AND 65536),
 PRIMARY KEY (version, ordinal)
) STRICT, WITHOUT ROWID;

-- Immutability. A version, its fingerprint content, its assessment, its basis, its lineage row, its reconciliation row and a profile chunk are evidence: never updated, never
-- deleted. The ownership of a Film moves by the existing film_redirect, never by rewriting these rows.
CREATE TRIGGER film_prediction_fingerprint_no_update BEFORE UPDATE ON film_prediction_fingerprint BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_fingerprint_no_delete BEFORE DELETE ON film_prediction_fingerprint BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_version_no_update BEFORE UPDATE ON film_prediction_version BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_version_no_delete BEFORE DELETE ON film_prediction_version BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_assessment_no_update BEFORE UPDATE ON film_prediction_assessment BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_assessment_no_delete BEFORE DELETE ON film_prediction_assessment BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_basis_no_update BEFORE UPDATE ON film_prediction_basis BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_basis_no_delete BEFORE DELETE ON film_prediction_basis BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_lineage_no_update BEFORE UPDATE ON film_prediction_lineage BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_lineage_no_delete BEFORE DELETE ON film_prediction_lineage BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_reconciliation_no_update BEFORE UPDATE ON film_prediction_reconciliation BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_reconciliation_no_delete BEFORE DELETE ON film_prediction_reconciliation BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER prediction_profile_chunk_no_update BEFORE UPDATE ON prediction_profile_chunk BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER prediction_profile_chunk_no_delete BEFORE DELETE ON prediction_profile_chunk BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_generation_no_delete BEFORE DELETE ON film_prediction_fingerprint_generation BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;

-- A generation occurrence is immutable except invalidated_at, which is recorded once (NULL to a value) and applies to the occurrence it names, never to the content row.
CREATE TRIGGER film_prediction_generation_invalidate_only BEFORE UPDATE ON film_prediction_fingerprint_generation
WHEN NOT (
 OLD.invalidated_at IS NULL AND NEW.invalidated_at IS NOT NULL
 AND NEW.film_id = OLD.film_id AND NEW.generation_event_id = OLD.generation_event_id AND NEW.fingerprint_hash = OLD.fingerprint_hash
 AND NEW.schema_version = OLD.schema_version AND NEW.prompt_version = OLD.prompt_version AND NEW.origin = OLD.origin
 AND NEW.run_id IS OLD.run_id AND NEW.input_digest IS OLD.input_digest AND NEW.discriminator = OLD.discriminator
 AND NEW.produced = OLD.produced AND NEW.produced_fields_json IS OLD.produced_fields_json AND NEW.generated_at IS OLD.generated_at
 AND NEW.evidence_json IS OLD.evidence_json AND NEW.created_at = OLD.created_at
)
BEGIN SELECT RAISE(ABORT, 'film_prediction_generation_invalidate_only'); END;

-- An observed baseline never overwrites or accompanies a real generated_with basis of the same owner (ADR 0245 decision 7, B1).
CREATE TRIGGER film_prediction_basis_baseline_never_over_generated BEFORE INSERT ON film_prediction_basis
WHEN NEW.role = 'observed_baseline' AND EXISTS (
 SELECT 1 FROM film_prediction_basis b
 WHERE b.film_id = NEW.film_id AND b.role = 'generated_with'
  AND b.version_id IS NEW.version_id AND b.generation_event_id IS NEW.generation_event_id
)
BEGIN SELECT RAISE(ABORT, 'film_prediction_baseline_over_generated'); END;

-- Lineage is a version that is no longer current: the pointer must not name it.
CREATE TRIGGER film_prediction_lineage_not_current BEFORE INSERT ON film_prediction_lineage
WHEN EXISTS (SELECT 1 FROM film_prediction_pointer p WHERE p.film_id = NEW.film_id AND p.version_id = NEW.version_id)
BEGIN SELECT RAISE(ABORT, 'film_prediction_lineage_current_version'); END;

-- The pointer's owner never changes (a merge moves ownership by redirect), and the pointer never moves to a version or generation of another Film (the composite foreign keys
-- already carry film_id).
CREATE TRIGGER film_prediction_pointer_owner_fixed BEFORE UPDATE ON film_prediction_pointer
WHEN NEW.film_id <> OLD.film_id
BEGIN SELECT RAISE(ABORT, 'film_prediction_pointer_owner_fixed'); END;

UPDATE schema_contract
SET version = 61,
    note = 'Schema v61: inert relational Predictions model keyed by film.id (ADR 0245 P1): fingerprint content and generation, version, assessment, basis, pointer, lineage, reconciliation, retry and profile chunks. Empty, no backfill, no writer. Follows a complete version 60.'
WHERE id = 1 AND version = 60;
