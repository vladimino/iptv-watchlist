-- Schema v128: the stored outcome of the material-change comparison of predictions (AIR-1313; ADR 0336).
-- The owner assigned number 0128 on 1 Jan 2027. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (docs/runbooks/film-stale-prediction-input-0128-apply.md).
-- Adds film_stale_prediction_input: one row per present prediction pointer and material field (year, runtime, synopsis, genres) whose basis digest differs from
-- the current film_metadata_field.value_digest. It is a pure function of film_prediction_pointer, film_prediction_basis and film_metadata_field, kept by triggers on
-- those three tables and filled once here. The synopsis language-only excusal is NOT stored: the reader computes it. No existing table or row changes, only schema_contract.
-- A later migration that rebuilds one of the three source tables must recreate its triggers and refill this table.
-- It follows a complete version 127 and refuses anything else before anything changes: the first statement inserts a schema_contract row with id 0, which the id check rejects.
-- No LIKE or GLOB pattern and no pragma table function (see 0054).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 127)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('film_prediction_pointer', 'film_prediction_basis', 'film_metadata_field')) = 3
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE instr(name, 'film_stale_prediction_input') = 1)
);

CREATE TABLE film_stale_prediction_input (
 film_id TEXT NOT NULL,
 field TEXT NOT NULL CHECK (field IN ('year', 'runtime', 'synopsis', 'genres')),
 version_id TEXT NOT NULL,
 stored_digest TEXT NOT NULL,
 current_digest TEXT NOT NULL,
 PRIMARY KEY (film_id, field)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER film_stale_prediction_input_field_insert AFTER INSERT ON film_metadata_field
WHEN NEW.field IN ('year', 'runtime', 'synopsis', 'genres')
BEGIN
 DELETE FROM film_stale_prediction_input WHERE film_id = NEW.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = NEW.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
END;
CREATE TRIGGER film_stale_prediction_input_field_update AFTER UPDATE OF film_id, field, value_digest ON film_metadata_field
WHEN (OLD.field IN ('year', 'runtime', 'synopsis', 'genres') OR NEW.field IN ('year', 'runtime', 'synopsis', 'genres')) AND (OLD.film_id IS NOT NEW.film_id OR OLD.field IS NOT NEW.field OR OLD.value_digest IS NOT NEW.value_digest)
BEGIN
 DELETE FROM film_stale_prediction_input WHERE film_id = OLD.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = OLD.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
 DELETE FROM film_stale_prediction_input WHERE film_id = NEW.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = NEW.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
END;
CREATE TRIGGER film_stale_prediction_input_field_delete AFTER DELETE ON film_metadata_field
WHEN OLD.field IN ('year', 'runtime', 'synopsis', 'genres')
BEGIN
 DELETE FROM film_stale_prediction_input WHERE film_id = OLD.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = OLD.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
END;
CREATE TRIGGER film_stale_prediction_input_pointer_insert AFTER INSERT ON film_prediction_pointer
WHEN NEW.state = 'present'
BEGIN
 DELETE FROM film_stale_prediction_input WHERE film_id = NEW.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = NEW.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
END;
CREATE TRIGGER film_stale_prediction_input_pointer_update AFTER UPDATE OF state, version_id ON film_prediction_pointer
WHEN OLD.state IS NOT NEW.state OR OLD.version_id IS NOT NEW.version_id
BEGIN
 DELETE FROM film_stale_prediction_input WHERE film_id = NEW.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = NEW.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
END;
CREATE TRIGGER film_stale_prediction_input_pointer_delete AFTER DELETE ON film_prediction_pointer
WHEN OLD.state = 'present'
BEGIN
 DELETE FROM film_stale_prediction_input WHERE film_id = OLD.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = OLD.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
END;
CREATE TRIGGER film_stale_prediction_input_basis_insert AFTER INSERT ON film_prediction_basis
WHEN NEW.version_id IS NOT NULL
BEGIN
 DELETE FROM film_stale_prediction_input WHERE film_id = NEW.film_id;
 INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.film_id = NEW.film_id AND p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;
END;

-- The one-off fill: the same comparison over every predicted Film.
INSERT INTO film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)
  SELECT p.film_id, f.field, p.version_id, CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END, f.value_digest
  FROM film_prediction_pointer p
  CROSS JOIN film_prediction_basis b ON b.id = (SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id = p.film_id AND b2.version_id = p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
  CROSS JOIN film_metadata_field f ON f.film_id = p.film_id AND f.field IN ('year', 'runtime', 'synopsis', 'genres')
  WHERE p.state = 'present' AND b.basis_version = 1
   AND CASE f.field WHEN 'year' THEN b.year_digest WHEN 'runtime' THEN b.runtime_digest WHEN 'synopsis' THEN b.synopsis_digest WHEN 'genres' THEN b.genres_digest END <> f.value_digest;

UPDATE schema_contract
SET version = 128,
    note = 'Schema v128: film_stale_prediction_input, the trigger-kept material-change comparison of predictions. Follows a complete version 127.'
WHERE id = 1 AND version = 127;
