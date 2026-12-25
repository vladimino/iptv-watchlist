-- Schema v109: the Predictions serving marker of ADR 0245 decision 16 (node P11a, package W4).
-- The owner assigned the number; assignment is not an apply GO. NEVER applied by a deploy: applying it is a separate owner operation approval.
-- It follows a complete version 108 and refuses anything else before it changes an object: the first statement inserts a schema_contract row with id 0,
-- which the id check rejects, unless the contract is exactly version 108, the no-downgrade trigger, the control row (0068) and the relational tables (0064)
-- exist and no object with a new name exists. The version becomes 109 and never goes down.
-- Inert on apply: the one row says `legacy`, so no writer behaviour changes and every trigger below is silent.
--  * `prediction_serving` (one permanent row): which key scheme serves Predictions. `generation` moves by exactly one with every change of `key_scheme`.
--  * The change to `film_id` is possible only inside a fenced control row with no new-authority commit (the flip batch, which reopens the writers right after).
--  * While `film_id` serves, every insert, update and delete of the legacy queue document and of the legacy pointer, lineage and fingerprint rows is refused.
--  * The first relational prediction write while `film_id` serves sets `new_commits` to 1; from then `film_id` can never be left.
-- Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 108)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('prediction_migration_control', 'prediction_queue', 'prediction_pointer', 'prediction_lineage', 'prediction_fingerprint', 'film_prediction_version', 'film_prediction_fingerprint_generation', 'film_prediction_pointer', 'film_prediction_lineage', 'film_prediction_retry')) = 10
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name LIKE 'prediction_serving%')
);

CREATE TABLE prediction_serving (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 key_scheme TEXT NOT NULL CHECK (key_scheme IN ('legacy', 'film_id')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 new_commits INTEGER NOT NULL CHECK (new_commits IN (0, 1))
) STRICT;

INSERT INTO prediction_serving (id, key_scheme, generation, new_commits) VALUES (1, 'legacy', 0, 0);

CREATE TRIGGER prediction_serving_no_delete BEFORE DELETE ON prediction_serving
BEGIN SELECT RAISE(ABORT, 'prediction_serving_is_permanent'); END;

CREATE TRIGGER prediction_serving_no_second_insert BEFORE INSERT ON prediction_serving
WHEN EXISTS (SELECT 1 FROM prediction_serving)
BEGIN SELECT RAISE(ABORT, 'prediction_serving_is_permanent'); END;

CREATE TRIGGER prediction_serving_monotone BEFORE UPDATE ON prediction_serving
WHEN NEW.id <> OLD.id
 OR NEW.generation <> OLD.generation + (NEW.key_scheme <> OLD.key_scheme)
 OR NEW.new_commits < OLD.new_commits
 OR (NEW.new_commits > OLD.new_commits AND (OLD.key_scheme <> 'film_id' OR NEW.key_scheme <> 'film_id'))
BEGIN SELECT RAISE(ABORT, 'prediction_serving_is_monotone'); END;

CREATE TRIGGER prediction_serving_one_way BEFORE UPDATE ON prediction_serving
WHEN OLD.new_commits = 1 AND NEW.key_scheme <> 'film_id'
BEGIN SELECT RAISE(ABORT, 'prediction_serving_closed_after_new_commit'); END;

CREATE TRIGGER prediction_serving_flip_fenced BEFORE UPDATE ON prediction_serving
WHEN OLD.key_scheme = 'legacy' AND NEW.key_scheme = 'film_id'
 AND NOT EXISTS (SELECT 1 FROM prediction_migration_control WHERE id = 1 AND state = 'fenced' AND new_commits = 0)
BEGIN SELECT RAISE(ABORT, 'prediction_serving_flip_requires_fence'); END;

CREATE TRIGGER prediction_serving_closes_prediction_queue_insert BEFORE INSERT ON prediction_queue
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_queue_update BEFORE UPDATE ON prediction_queue
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_queue_delete BEFORE DELETE ON prediction_queue
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_pointer_insert BEFORE INSERT ON prediction_pointer
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_pointer_update BEFORE UPDATE ON prediction_pointer
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_pointer_delete BEFORE DELETE ON prediction_pointer
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_lineage_insert BEFORE INSERT ON prediction_lineage
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_lineage_update BEFORE UPDATE ON prediction_lineage
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_lineage_delete BEFORE DELETE ON prediction_lineage
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_fingerprint_insert BEFORE INSERT ON prediction_fingerprint
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_fingerprint_update BEFORE UPDATE ON prediction_fingerprint
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;

CREATE TRIGGER prediction_serving_closes_prediction_fingerprint_delete BEFORE DELETE ON prediction_fingerprint
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id')
BEGIN SELECT RAISE(ABORT, 'legacy_prediction_writes_closed'); END;


CREATE TRIGGER prediction_serving_commit_version_insert AFTER INSERT ON film_prediction_version
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_fingerprint_generation_insert AFTER INSERT ON film_prediction_fingerprint_generation
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_fingerprint_generation_update AFTER UPDATE ON film_prediction_fingerprint_generation
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_pointer_insert AFTER INSERT ON film_prediction_pointer
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_pointer_update AFTER UPDATE ON film_prediction_pointer
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_lineage_insert AFTER INSERT ON film_prediction_lineage
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_retry_insert AFTER INSERT ON film_prediction_retry
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_retry_update AFTER UPDATE ON film_prediction_retry
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

CREATE TRIGGER prediction_serving_commit_retry_delete AFTER DELETE ON film_prediction_retry
WHEN EXISTS (SELECT 1 FROM prediction_serving WHERE id = 1 AND key_scheme = 'film_id' AND new_commits = 0)
BEGIN UPDATE prediction_serving SET new_commits = 1 WHERE id = 1; END;

UPDATE schema_contract
SET version = 109,
    note = 'Schema v109: the Predictions serving marker (ADR 0245 decision 16). Serves legacy until the owner-gated flip. Follows a complete version 108.'
WHERE id = 1 AND version = 108;
