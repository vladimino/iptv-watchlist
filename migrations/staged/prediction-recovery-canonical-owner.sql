-- STAGED, UNNUMBERED (AIR-925, ADR 0245 Amendment 1, G4-A): the existing 0024 recovery family owned by the canonical Film. NOT part of the active chain: no number, never applied by a deploy.
-- Applying it needs the owner-assigned number, the verified live predecessor chain, a scoped L2 GO and the guarded apply/readback of the global schema delivery gate. Code revert does not undo it (forward reconciliation only).
-- What it changes in `prediction_recovery_intent` (cohort, revision and every other table are untouched): (1) the primary key becomes (cohort_id, canonical_film_id): the canonical `film.id` owns reads, reservation
-- and the write key; (2) the historical `film_id` becomes NULLABLE provenance, so a canonical-only Film is written without a manufactured legacy identifier (its spelling shape CHECK is unchanged when present);
-- (3) at most ONE active intent per canonical Film (`prediction_recovery_intent_one_active_canonical`), which also serves the bounded keyed read by canonical Film; the legacy one-active-per-spelling index stays for
-- legacy serving. Existing rows keep their cohort, tokens, lifecycle, expiry and `film_id`; the revision counter is not touched.
-- Refused, before any change, when two ACTIVE intents already name one canonical Film: that conflict is fenced by the import proof (`recovery_active_alias_conflict`) and resolved by the owner, never settled here.
-- Rollback boundary: none destructive. The rebuilt table is a superset shape of the old one (every old row is representable); a code revert leaves it in place.

INSERT INTO schema_contract (id, version, note)
SELECT 1, 0, 'refused'
WHERE EXISTS (SELECT 1 FROM prediction_recovery_intent WHERE state = 'active' GROUP BY canonical_film_id HAVING COUNT(*) > 1);

CREATE TABLE prediction_recovery_intent_next (
 cohort_id TEXT NOT NULL,
 canonical_film_id TEXT NOT NULL CHECK (length(canonical_film_id) BETWEEN 1 AND 80),
 film_id TEXT CHECK (film_id IS NULL OR (length(film_id) BETWEEN 1 AND 80 AND film_id NOT GLOB '*[^A-Za-z0-9_-]*')),
 tmdb TEXT CHECK (tmdb IS NULL OR (length(tmdb) BETWEEN 1 AND 12 AND tmdb NOT GLOB '*[^0-9]*')),
 lid TEXT CHECK (lid IS NULL OR length(lid) BETWEEN 1 AND 40),
 mode TEXT NOT NULL CHECK (mode IN ('prediction_only', 'fingerprint_and_prediction')),
 prediction_token TEXT NOT NULL CHECK (length(prediction_token) BETWEEN 3 AND 300),
 fingerprint_token TEXT CHECK (fingerprint_token IS NULL OR length(fingerprint_token) BETWEEN 2 AND 200),
 state TEXT NOT NULL CHECK (state IN ('active', 'settled', 'cancelled')),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24 AND substr(created_at, -1) = 'Z'),
 expires_at TEXT NOT NULL CHECK (length(expires_at) = 24 AND substr(expires_at, -1) = 'Z'),
 closed_at TEXT CHECK (closed_at IS NULL OR (length(closed_at) = 24 AND substr(closed_at, -1) = 'Z')),
 PRIMARY KEY (cohort_id, canonical_film_id),
 CHECK ((state = 'active') = (closed_at IS NULL)),
 CHECK (mode = 'fingerprint_and_prediction' OR fingerprint_token IS NULL)
) STRICT;

INSERT INTO prediction_recovery_intent_next (cohort_id, canonical_film_id, film_id, tmdb, lid, mode, prediction_token, fingerprint_token, state, created_at, expires_at, closed_at)
SELECT cohort_id, canonical_film_id, film_id, tmdb, lid, mode, prediction_token, fingerprint_token, state, created_at, expires_at, closed_at FROM prediction_recovery_intent;

DROP TABLE prediction_recovery_intent;
ALTER TABLE prediction_recovery_intent_next RENAME TO prediction_recovery_intent;

CREATE UNIQUE INDEX prediction_recovery_intent_one_active ON prediction_recovery_intent(film_id) WHERE state = 'active' AND film_id IS NOT NULL;
CREATE UNIQUE INDEX prediction_recovery_intent_one_active_canonical ON prediction_recovery_intent(canonical_film_id) WHERE state = 'active';

CREATE TRIGGER prediction_recovery_intent_insert_open
BEFORE INSERT ON prediction_recovery_intent
FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM prediction_domain_authority WHERE id = 1 AND mode = 'd1')
BEGIN
 SELECT RAISE(ABORT, 'prediction_recovery_not_open');
END;

CREATE TRIGGER prediction_recovery_intent_update_open
BEFORE UPDATE ON prediction_recovery_intent
FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM prediction_domain_authority WHERE id = 1 AND mode = 'd1')
BEGIN
 SELECT RAISE(ABORT, 'prediction_recovery_not_open');
END;

CREATE TRIGGER prediction_recovery_intent_shape
BEFORE INSERT ON prediction_recovery_intent
FOR EACH ROW
WHEN NEW.state <> 'active' OR NEW.closed_at IS NOT NULL
 OR NOT EXISTS (SELECT 1 FROM prediction_recovery_cohort WHERE cohort_id = NEW.cohort_id AND state = 'active' AND mode = NEW.mode AND expires_at = NEW.expires_at)
BEGIN
 SELECT RAISE(ABORT, 'prediction_recovery_intent_insert');
END;

CREATE TRIGGER prediction_recovery_intent_transition
BEFORE UPDATE ON prediction_recovery_intent
FOR EACH ROW
WHEN OLD.state <> 'active' OR NEW.cohort_id <> OLD.cohort_id OR NEW.film_id IS NOT OLD.film_id OR NEW.canonical_film_id <> OLD.canonical_film_id
 OR NEW.tmdb IS NOT OLD.tmdb OR NEW.lid IS NOT OLD.lid OR NEW.mode <> OLD.mode OR NEW.prediction_token <> OLD.prediction_token
 OR NEW.fingerprint_token IS NOT OLD.fingerprint_token OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at
BEGIN
 SELECT RAISE(ABORT, 'prediction_recovery_intent_immutable');
END;

CREATE TRIGGER prediction_recovery_intent_no_delete
BEFORE DELETE ON prediction_recovery_intent
BEGIN
 SELECT RAISE(ABORT, 'prediction_recovery_delete');
END;
