-- STAGED, UNNUMBERED (AIR-925, ADR 0245 Amendment 1, G5-A): the append-only decision history of a reconciliation source. NOT part of the active chain: no number, never applied by a deploy.
-- Applying it needs the owner-assigned number, the verified live predecessor chain, a scoped L2 GO and the guarded apply/readback of the global schema delivery gate (docs/process/agent-workflow.md).
-- `film_prediction_reconciliation` (0064) keeps ONE immutable first observation per (film_id, historical_key, version_ref). A later different decision for the same source (A to B to A, a late proof) is appended here
-- with `decision_seq` >= 1; the effective decision of a source is its highest sequence, else the first observation. Nothing is updated or deleted. Fingerprint, version and generation identity and the 0064 triggers are untouched.
-- Consumer: src/film-prediction-repository.js with `decisionHistory: true` (default false: without this table the plan stays blocked on `reconciliation_decision_changed`).

CREATE TABLE film_prediction_reconciliation_decision (
 film_id TEXT NOT NULL,
 historical_key TEXT NOT NULL CHECK (length(historical_key) BETWEEN 1 AND 200),
 version_ref TEXT NOT NULL CHECK (length(version_ref) BETWEEN 1 AND 200),
 decision_seq INTEGER NOT NULL CHECK (decision_seq >= 1),
 classification TEXT NOT NULL CHECK (classification IN ('chosen_current', 'lineage', 'unproven')),
 reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 80),
 version_id TEXT,
 generation_event_id TEXT,
 comparator_version INTEGER NOT NULL CHECK (comparator_version >= 1),
 explanation_json TEXT NOT NULL CHECK (json_valid(explanation_json)),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24 AND substr(recorded_at, -1) = 'Z'),
 PRIMARY KEY (film_id, historical_key, version_ref, decision_seq),
 FOREIGN KEY (film_id, historical_key, version_ref) REFERENCES film_prediction_reconciliation(film_id, historical_key, version_ref),
 FOREIGN KEY (film_id, version_id) REFERENCES film_prediction_version(film_id, version_id),
 FOREIGN KEY (film_id, generation_event_id) REFERENCES film_prediction_fingerprint_generation(film_id, generation_event_id),
 CHECK (classification <> 'chosen_current' OR version_id IS NOT NULL OR generation_event_id IS NOT NULL)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER film_prediction_reconciliation_decision_no_update BEFORE UPDATE ON film_prediction_reconciliation_decision BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
CREATE TRIGGER film_prediction_reconciliation_decision_no_delete BEFORE DELETE ON film_prediction_reconciliation_decision BEGIN SELECT RAISE(ABORT, 'film_prediction_immutable'); END;
-- the sequence is gap-free: the next decision is exactly one above the stored highest
CREATE TRIGGER film_prediction_reconciliation_decision_sequence BEFORE INSERT ON film_prediction_reconciliation_decision
WHEN NEW.decision_seq <> 1 + COALESCE((SELECT MAX(d.decision_seq) FROM film_prediction_reconciliation_decision d WHERE d.film_id = NEW.film_id AND d.historical_key = NEW.historical_key AND d.version_ref = NEW.version_ref), 0)
BEGIN SELECT RAISE(ABORT, 'film_prediction_decision_sequence'); END;
