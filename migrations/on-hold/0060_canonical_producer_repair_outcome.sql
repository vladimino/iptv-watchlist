-- Schema v60: the repair outcome of ADR 0228 decision 17 (AIR-709, Stage M).
-- INERT. A deploy does not apply this file. Applying it to production D1 is AIR-710, a separate owner GO.
-- Nothing is backfilled, no row is deleted, and no flag, queue or writer is added. The file follows a complete
-- version 59 (0059 watchlist_discovery_ack and watchlist_discovery_watermark included) and refuses anything else
-- before it creates an object: the first statement inserts id 0, which CHECK (id = 1) forbids, so the file aborts
-- (a second apply included). The version becomes 60 and never goes down.
-- SQLite cannot extend a CHECK, so canonical_producer_outcome is rebuilt. Existing rows are copied with the five
-- new counters NULL. pub_mode from 0057 is copied. The pending index and the 0038/0057 triggers are recreated;
-- the immutable trigger also freezes the five counters. The unit-result table gains two nullable columns by
-- ALTER TABLE, and the 0020 terminal trigger gains one write-once exception.
-- Every GLOB pattern is far below the 50-byte D1 limit (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 59)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_outcome' AND sql LIKE '%pub_mode%' AND sql NOT LIKE '%repaired%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'canonical_producer_outcome_pending')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'canonical_producer_outcome_immutable' AND sql NOT LIKE '%n_recovered_sources%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'pub_mode_frozen_producer_outcome')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_unit_result' AND sql NOT LIKE '%resolved_target%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'canonical_producer_unit_result_transition' AND sql NOT LIKE '%repair_outcome_id%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_wake')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_ack')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_watermark')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'watchlist_discovery_ack_no_delete')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'watchlist_discovery_watermark_no_delete')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'canonical_producer_outcome_v60')
);

CREATE TABLE canonical_producer_outcome_v60 (
 id TEXT NOT NULL CHECK (length(id) BETWEEN 24 AND 160 AND id GLOB 'canonical_producer-*' AND id NOT GLOB '*[^a-z0-9_-]*'),
 programme_run_id TEXT NOT NULL CHECK (length(programme_run_id) BETWEEN 1 AND 160),
 input_generation INTEGER NOT NULL CHECK (input_generation >= 0),
 outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'stopped', 'superseded', 'held', 'repaired')),
 owner_epoch INTEGER NOT NULL CHECK (owner_epoch >= 1),
 at TEXT NOT NULL CHECK (length(at) BETWEEN 20 AND 32 AND substr(at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(at, 11, 1) = 'T' AND substr(at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(at, -1) = 'Z' AND at NOT GLOB '*[^0-9TZ:.-]*'),
 run_recorded INTEGER NOT NULL CHECK (run_recorded IN (0, 1)),
 pass_no INTEGER CHECK (pass_no IS NULL OR pass_no >= 0),
 unit_count INTEGER CHECK (unit_count IS NULL OR unit_count >= 0),
 n_applied INTEGER CHECK (n_applied IS NULL OR n_applied >= 0),
 n_noop INTEGER CHECK (n_noop IS NULL OR n_noop >= 0),
 n_kept INTEGER CHECK (n_kept IS NULL OR n_kept >= 0),
 n_failed INTEGER CHECK (n_failed IS NULL OR n_failed >= 0),
 open_at_completion INTEGER CHECK (open_at_completion IS NULL OR open_at_completion >= 0),
 run_created_at TEXT CHECK (run_created_at IS NULL OR (length(run_created_at) BETWEEN 20 AND 32 AND substr(run_created_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(run_created_at, 11, 1) = 'T' AND substr(run_created_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(run_created_at, -1) = 'Z' AND run_created_at NOT GLOB '*[^0-9TZ:.-]*')),
 stopped_by TEXT CHECK (stopped_by IS NULL OR (length(stopped_by) BETWEEN 1 AND 80 AND stopped_by GLOB '[a-z]*' AND stopped_by NOT GLOB '*[^a-z_0-9]*')),
 recovery_class TEXT CHECK (recovery_class IS NULL OR recovery_class IN ('transient', 'authority', 'terminal', 'receipt', 'fail_closed', 'exhausted')),
 recovery TEXT CHECK (recovery IS NULL OR recovery IN ('eligible', 'owner', 'none')),
 prior_state TEXT CHECK (prior_state IS NULL OR prior_state IN ('pending', 'active', 'released')),
 handoff_count INTEGER CHECK (handoff_count IS NULL OR handoff_count >= 0),
 takeover_count INTEGER CHECK (takeover_count IS NULL OR takeover_count >= 0),
 relaunch_count INTEGER CHECK (relaunch_count IS NULL OR relaunch_count >= 0),
 reopen_count INTEGER CHECK (reopen_count IS NULL OR reopen_count >= 0),
 rebase_count INTEGER CHECK (rebase_count IS NULL OR rebase_count >= 0),
 recovery_attempts INTEGER CHECK (recovery_attempts IS NULL OR recovery_attempts >= 0),
 state TEXT NOT NULL CHECK (state IN ('pending', 'delivered')),
 attempts INTEGER NOT NULL CHECK (attempts >= 0),
 next_attempt_at TEXT NOT NULL CHECK (length(next_attempt_at) BETWEEN 20 AND 32 AND substr(next_attempt_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(next_attempt_at, 11, 1) = 'T' AND substr(next_attempt_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(next_attempt_at, -1) = 'Z' AND next_attempt_at NOT GLOB '*[^0-9TZ:.-]*'),
 delivered_at TEXT CHECK (delivered_at IS NULL OR (length(delivered_at) BETWEEN 20 AND 32 AND substr(delivered_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(delivered_at, 11, 1) = 'T' AND substr(delivered_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(delivered_at, -1) = 'Z' AND delivered_at NOT GLOB '*[^0-9TZ:.-]*')),
 created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 20 AND 32 AND substr(created_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(created_at, 11, 1) = 'T' AND substr(created_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(created_at, -1) = 'Z' AND created_at NOT GLOB '*[^0-9TZ:.-]*'),
 pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2),
 n_recovered_sources INTEGER CHECK (n_recovered_sources IS NULL OR n_recovered_sources >= 0),
 n_recovered_films INTEGER CHECK (n_recovered_films IS NULL OR n_recovered_films >= 0),
 n_remaining_sources INTEGER CHECK (n_remaining_sources IS NULL OR n_remaining_sources >= 0),
 n_remaining_child_blocked INTEGER CHECK (n_remaining_child_blocked IS NULL OR n_remaining_child_blocked >= 0),
 n_coverage_open INTEGER CHECK (n_coverage_open IS NULL OR n_coverage_open >= 0),
 PRIMARY KEY (id),
 CHECK ((state = 'delivered') = (delivered_at IS NOT NULL)),
 CHECK (outcome <> 'superseded' OR prior_state IS NOT NULL),
 CHECK (outcome = 'superseded' OR prior_state IS NULL),
 CHECK (run_recorded = 1 OR (pass_no IS NULL AND unit_count IS NULL AND n_applied IS NULL AND n_noop IS NULL AND n_kept IS NULL AND n_failed IS NULL AND open_at_completion IS NULL AND run_created_at IS NULL)),
 CHECK (
  (outcome = 'repaired' AND n_recovered_sources IS NOT NULL AND n_recovered_films IS NOT NULL AND n_remaining_sources IS NOT NULL AND n_remaining_child_blocked IS NOT NULL AND n_coverage_open IS NOT NULL)
  OR (outcome <> 'repaired' AND n_recovered_sources IS NULL AND n_recovered_films IS NULL AND n_remaining_sources IS NULL AND n_remaining_child_blocked IS NULL AND n_coverage_open IS NULL)
 )
) STRICT;

INSERT INTO canonical_producer_outcome_v60 (
 id, programme_run_id, input_generation, outcome, owner_epoch, at, run_recorded, pass_no, unit_count, n_applied, n_noop, n_kept, n_failed,
 open_at_completion, run_created_at, stopped_by, recovery_class, recovery, prior_state, handoff_count, takeover_count, relaunch_count,
 reopen_count, rebase_count, recovery_attempts, state, attempts, next_attempt_at, delivered_at, created_at, pub_mode,
 n_recovered_sources, n_recovered_films, n_remaining_sources, n_remaining_child_blocked, n_coverage_open
)
SELECT
 id, programme_run_id, input_generation, outcome, owner_epoch, at, run_recorded, pass_no, unit_count, n_applied, n_noop, n_kept, n_failed,
 open_at_completion, run_created_at, stopped_by, recovery_class, recovery, prior_state, handoff_count, takeover_count, relaunch_count,
 reopen_count, rebase_count, recovery_attempts, state, attempts, next_attempt_at, delivered_at, created_at, pub_mode,
 NULL, NULL, NULL, NULL, NULL
FROM canonical_producer_outcome;

DROP TABLE canonical_producer_outcome;
ALTER TABLE canonical_producer_outcome_v60 RENAME TO canonical_producer_outcome;

CREATE INDEX canonical_producer_outcome_pending ON canonical_producer_outcome (next_attempt_at, at, id) WHERE state = 'pending';

CREATE TRIGGER canonical_producer_outcome_insert_open
BEFORE INSERT ON canonical_producer_outcome
FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_not_open');
END;

CREATE TRIGGER canonical_producer_outcome_update_open
BEFORE UPDATE ON canonical_producer_outcome
FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_not_open');
END;

CREATE TRIGGER canonical_producer_outcome_insert_shape
BEFORE INSERT ON canonical_producer_outcome
FOR EACH ROW
WHEN NEW.state <> 'pending' OR NEW.attempts <> 0 OR NEW.delivered_at IS NOT NULL
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_outcome_insert');
END;

CREATE TRIGGER canonical_producer_outcome_no_delete
BEFORE DELETE ON canonical_producer_outcome
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_outcome_delete');
END;

CREATE TRIGGER canonical_producer_outcome_immutable
BEFORE UPDATE ON canonical_producer_outcome
FOR EACH ROW
WHEN NEW.id IS NOT OLD.id OR NEW.programme_run_id IS NOT OLD.programme_run_id OR NEW.input_generation IS NOT OLD.input_generation OR NEW.outcome IS NOT OLD.outcome OR NEW.owner_epoch IS NOT OLD.owner_epoch OR NEW.at IS NOT OLD.at OR NEW.run_recorded IS NOT OLD.run_recorded OR NEW.pass_no IS NOT OLD.pass_no OR NEW.unit_count IS NOT OLD.unit_count OR NEW.n_applied IS NOT OLD.n_applied OR NEW.n_noop IS NOT OLD.n_noop OR NEW.n_kept IS NOT OLD.n_kept OR NEW.n_failed IS NOT OLD.n_failed OR NEW.open_at_completion IS NOT OLD.open_at_completion OR NEW.run_created_at IS NOT OLD.run_created_at OR NEW.stopped_by IS NOT OLD.stopped_by OR NEW.recovery_class IS NOT OLD.recovery_class OR NEW.recovery IS NOT OLD.recovery OR NEW.prior_state IS NOT OLD.prior_state OR NEW.handoff_count IS NOT OLD.handoff_count OR NEW.takeover_count IS NOT OLD.takeover_count OR NEW.relaunch_count IS NOT OLD.relaunch_count OR NEW.reopen_count IS NOT OLD.reopen_count OR NEW.rebase_count IS NOT OLD.rebase_count OR NEW.recovery_attempts IS NOT OLD.recovery_attempts OR NEW.created_at IS NOT OLD.created_at OR NEW.n_recovered_sources IS NOT OLD.n_recovered_sources OR NEW.n_recovered_films IS NOT OLD.n_recovered_films OR NEW.n_remaining_sources IS NOT OLD.n_remaining_sources OR NEW.n_remaining_child_blocked IS NOT OLD.n_remaining_child_blocked OR NEW.n_coverage_open IS NOT OLD.n_coverage_open
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_outcome_immutable');
END;

CREATE TRIGGER canonical_producer_outcome_delivery
BEFORE UPDATE ON canonical_producer_outcome
FOR EACH ROW
WHEN (OLD.state = 'delivered' AND (NEW.state <> 'delivered' OR NEW.delivered_at IS NOT OLD.delivered_at)) OR NEW.attempts < OLD.attempts
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_outcome_delivery');
END;

CREATE TRIGGER pub_mode_frozen_producer_outcome
BEFORE UPDATE OF pub_mode ON canonical_producer_outcome
FOR EACH ROW
WHEN NEW.pub_mode IS NOT OLD.pub_mode
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_outcome_pub_mode');
END;

ALTER TABLE canonical_producer_unit_result ADD COLUMN resolved_target TEXT CHECK (
 resolved_target IS NULL OR (length(resolved_target) BETWEEN 6 AND 80 AND resolved_target GLOB 'film:*' AND resolved_target NOT GLOB '*[^a-z0-9:_-]*')
);
ALTER TABLE canonical_producer_unit_result ADD COLUMN repair_outcome_id TEXT CHECK (
 repair_outcome_id IS NULL OR (length(repair_outcome_id) BETWEEN 24 AND 160 AND repair_outcome_id GLOB 'canonical_producer-*' AND repair_outcome_id NOT GLOB '*[^a-z0-9_-]*')
);

-- A live row is born and stays unmarked. The marker is written only after the row is settled.
CREATE TRIGGER canonical_producer_unit_result_repair_insert
BEFORE INSERT ON canonical_producer_unit_result
FOR EACH ROW
WHEN NEW.repair_outcome_id IS NOT NULL
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_result_repair');
END;

CREATE TRIGGER canonical_producer_unit_result_repair_live
BEFORE UPDATE ON canonical_producer_unit_result
FOR EACH ROW
WHEN OLD.state NOT IN ('settled', 'superseded', 'abandoned') AND NEW.repair_outcome_id IS NOT NULL
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_result_repair');
END;

DROP TRIGGER canonical_producer_unit_result_transition;
CREATE TRIGGER canonical_producer_unit_result_transition
BEFORE UPDATE ON canonical_producer_unit_result
FOR EACH ROW
WHEN OLD.state IN ('settled', 'superseded', 'abandoned')
 AND NOT (
  OLD.state = 'settled'
  AND OLD.origin = 'epg'
  AND OLD.kind = 'film_identity'
  AND OLD.settled_by = 'prerequisite_resolved'
  AND OLD.repair_outcome_id IS NULL
  AND NEW.repair_outcome_id IS NOT NULL
  AND NEW.origin IS OLD.origin
  AND NEW.run_key IS OLD.run_key
  AND NEW.pass_no IS OLD.pass_no
  AND NEW.kind IS OLD.kind
  AND NEW.unit_id IS OLD.unit_id
  AND NEW.fingerprint IS OLD.fingerprint
  AND NEW.unit_digest IS OLD.unit_digest
  AND NEW.state IS OLD.state
  AND NEW.retry_owner IS OLD.retry_owner
  AND NEW.request_id IS OLD.request_id
  AND NEW.code IS OLD.code
  AND NEW.attempts IS OLD.attempts
  AND NEW.prereq_stamp IS OLD.prereq_stamp
  AND NEW.next_attempt_at IS OLD.next_attempt_at
  AND NEW.settled_by IS OLD.settled_by
  AND NEW.created_at IS OLD.created_at
  AND NEW.updated_at IS OLD.updated_at
  AND NEW.settled_at IS OLD.settled_at
  AND NEW.resolved_target IS OLD.resolved_target
  AND EXISTS (
   SELECT 1 FROM canonical_producer_outcome
   WHERE id = NEW.repair_outcome_id AND outcome = 'repaired'
    AND NEW.run_key = 'epg:' || programme_run_id || ':' || input_generation
  )
  AND EXISTS (
   SELECT 1 FROM canonical_producer_run
   WHERE origin = NEW.origin AND run_key = NEW.run_key
    AND source_generation = substr(NEW.run_key, 5)
  )
 )
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_result_terminal');
END;

UPDATE schema_contract
SET version = 60,
    note = 'Schema v60: repaired outcome and the write-once repair marker. No backfill. Follows a complete version 59.'
WHERE id = 1 AND version = 59;
