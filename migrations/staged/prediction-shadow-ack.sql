-- STAGED, UNNUMBERED (AIR-924, Predictions P8/G2): the durable shadow acknowledgement carrier. This file is NOT part of the active chain: it has no number, is never applied by a deploy, and applying a numbered
-- copy to production D1 needs the owner-assigned number, the verified live predecessor chain, a scoped L2 GO and the guarded apply/readback of the global schema delivery gate (docs/process/agent-workflow.md).
-- Protocol: docs/reference/data/prediction-shadow-backfill.md (consumer: src/prediction-shadow-backfill.js, dormant). Contract: docs/reference/data/prediction-migration-control-contract.md.
-- What it adds (schema only, no row is inserted, no existing table, row, trigger or writer is touched):
--  1. `prediction_shadow_ack`: ONE row per activation (`pass_id` is derived from the activation by the P18 `passIdOf`). The row is the whole P8 checkpoint, no second table:
--     position (`applied_seq`, `last_commit_id`, null at the activation point), the applied generation of each stream (`applied_main`, `applied_aux`, `applied_recovery`; persisted atomically with the position under the same
--     compare-and-swap so a resume reads them in O(1); the measured alternative, an aggregate over the whole acknowledged journal prefix, grows linearly), the single operation binding (`binding_digest`), the typed initial
--     baseline receipt digest (`baseline_receipt`) and the stamped coverage checkpoint (`coverage_json` with `coverage_stamp` for the exact compare-and-swap). Coverage is independent journal evidence and is NOT the applied vector.
--  2. Triggers enforce the TRANSITION invariants of the row with bounded keyed checks, even against a writer that bypasses the module: no delete (the row is retired with the journal by a DROP in the authorized retirement
--     migration, P12/P13); no replace; the identity columns (`pass_id`, `binding_digest`, `baseline_receipt`) never change; the first row is the initial acknowledgement of the live activation (position = `activated_seq`, null
--     `last_commit_id`, null coverage, the three counters = the control row baselines); a later update is EITHER coverage-only (same position, same `last_commit_id`, ALL three counters unchanged) OR an advance (a larger position that
--     is the real commit marker of `last_commit_id`; the counter of that commit's stream equals the commit's generation and is above the old one; no counter decreases or exceeds the live stream counter; every counter that moved
--     names a real commit marker at or before the new position). Anything else is refused.
--     What the carrier proves: the stored position and vector are consistent with real journal facts and the live counters. What it does NOT prove: that the shadow rows of the accompanying apply statements are right or complete;
--     that is the trusted apply/validation contract of the module (group validation before apply, idempotent apply, applied order), never a property of arbitrary SQL.
--  The carrier READS the control row (initial state), the three authority singletons and the journal and commit tables (transition) and never writes them. The batch guard (exact control row of the token) and the full-state
--  compare-and-swap live in the statements of src/prediction-shadow-backfill.js. Boundary: the carrier enforces ONE row per supplied `pass_id`; it does not recompute the SHA-256 `passIdOf(control)`, and a commit-marker row proves
--  that the marker exists, not that its whole group was validated. The actual pass identity and the complete group validation are enforced by the trusted builder, resume and consumer, never by arbitrary SQL.
-- It does NOT change the P18 control singleton, the markers, the journal, any writer or any flag, and it enables nothing. The version bump (schema_contract) and the precondition on the actual predecessor chain belong to the numbered delivery.
-- Retirement: dropped together with the journal (RETIRE, P12/P13). Rollback of code does not drop it; there is no destructive rollback (forward reconciliation only, owner-approved).

CREATE TABLE prediction_shadow_ack (
 pass_id TEXT PRIMARY KEY CHECK (length(pass_id) BETWEEN 1 AND 200),
 applied_seq INTEGER NOT NULL CHECK (applied_seq >= 0),
 last_commit_id TEXT CHECK (last_commit_id IS NULL OR length(last_commit_id) BETWEEN 1 AND 200),
 applied_main INTEGER NOT NULL CHECK (applied_main >= 0),
 applied_aux INTEGER NOT NULL CHECK (applied_aux >= 0),
 applied_recovery INTEGER NOT NULL CHECK (applied_recovery >= 0),
 binding_digest TEXT NOT NULL CHECK (length(binding_digest) BETWEEN 1 AND 128),
 baseline_receipt TEXT NOT NULL CHECK (length(baseline_receipt) BETWEEN 1 AND 128),
 coverage_json TEXT CHECK (coverage_json IS NULL OR json_valid(coverage_json)),
 coverage_stamp TEXT NOT NULL CHECK (coverage_stamp = '' OR length(coverage_stamp) BETWEEN 1 AND 128),
 updated_at TEXT NOT NULL CHECK (length(updated_at) BETWEEN 1 AND 40),
 CHECK ((coverage_json IS NULL) = (coverage_stamp = ''))
) STRICT;

CREATE TRIGGER prediction_shadow_ack_no_delete
BEFORE DELETE ON prediction_shadow_ack
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'prediction_shadow_ack_retired_with_the_journal');
END;

-- INSERT OR REPLACE fires BEFORE INSERT but not the delete trigger (recursive_triggers is off): refuse any insert that collides with the existing pass.
CREATE TRIGGER prediction_shadow_ack_no_replace
BEFORE INSERT ON prediction_shadow_ack
FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM prediction_shadow_ack WHERE pass_id = NEW.pass_id)
BEGIN
 SELECT RAISE(ABORT, 'prediction_shadow_ack_one_row_per_activation');
END;

-- The first row is the initial acknowledgement of the LIVE activation: the activation point, no commit marker, no coverage, exactly the baselines of the control row.
CREATE TRIGGER prediction_shadow_ack_initial_state
BEFORE INSERT ON prediction_shadow_ack
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM prediction_migration_control
  WHERE id = 1 AND journal_active = 1 AND activated_seq = NEW.applied_seq AND main_gen0 = NEW.applied_main AND aux_gen0 = NEW.applied_aux AND recovery_rev0 = NEW.applied_recovery)
 OR NEW.last_commit_id IS NOT NULL OR NEW.coverage_json IS NOT NULL
BEGIN
 SELECT RAISE(ABORT, 'prediction_shadow_ack_initial_state');
END;

CREATE TRIGGER prediction_shadow_ack_identity_fixed
BEFORE UPDATE ON prediction_shadow_ack
FOR EACH ROW
WHEN NEW.pass_id IS NOT OLD.pass_id OR NEW.binding_digest IS NOT OLD.binding_digest OR NEW.baseline_receipt IS NOT OLD.baseline_receipt
BEGIN
 SELECT RAISE(ABORT, 'prediction_shadow_ack_identity_fixed');
END;

-- Every update is a coverage-only update (position, marker and ALL counters unchanged) or an advance bound to real journal facts. The checks are keyed: the journal marker by its rowid, the commit by its primary key, the counters by the singleton rows.
CREATE TRIGGER prediction_shadow_ack_transition
BEFORE UPDATE ON prediction_shadow_ack
FOR EACH ROW
WHEN NOT (
  (NEW.applied_seq = OLD.applied_seq AND NEW.last_commit_id IS OLD.last_commit_id
   AND NEW.applied_main = OLD.applied_main AND NEW.applied_aux = OLD.applied_aux AND NEW.applied_recovery = OLD.applied_recovery)
  OR (NEW.applied_seq > OLD.applied_seq AND NEW.last_commit_id IS NOT NULL
   AND NEW.applied_main >= OLD.applied_main AND NEW.applied_aux >= OLD.applied_aux AND NEW.applied_recovery >= OLD.applied_recovery
   AND NEW.applied_main <= (SELECT generation FROM prediction_domain_authority WHERE id = 1)
   AND NEW.applied_aux <= (SELECT generation FROM prediction_aux_authority WHERE id = 1)
   AND NEW.applied_recovery <= (SELECT revision FROM prediction_recovery_revision WHERE id = 1)
   AND EXISTS (
     SELECT 1 FROM prediction_change_journal j JOIN prediction_change_commit c ON c.commit_id = j.commit_id
     WHERE j.seq = NEW.applied_seq AND j.kind = 'commit' AND j.commit_id = NEW.last_commit_id
      AND c.generation = CASE c.stream WHEN 'main' THEN NEW.applied_main WHEN 'aux' THEN NEW.applied_aux ELSE NEW.applied_recovery END
      AND c.generation > CASE c.stream WHEN 'main' THEN OLD.applied_main WHEN 'aux' THEN OLD.applied_aux ELSE OLD.applied_recovery END)
   AND (NEW.applied_main = OLD.applied_main OR EXISTS (
     SELECT 1 FROM prediction_change_commit c JOIN prediction_change_journal j ON j.commit_id = c.commit_id AND j.kind = 'commit'
     WHERE c.stream = 'main' AND c.generation = NEW.applied_main AND j.seq <= NEW.applied_seq))
   AND (NEW.applied_aux = OLD.applied_aux OR EXISTS (
     SELECT 1 FROM prediction_change_commit c JOIN prediction_change_journal j ON j.commit_id = c.commit_id AND j.kind = 'commit'
     WHERE c.stream = 'aux' AND c.generation = NEW.applied_aux AND j.seq <= NEW.applied_seq))
   AND (NEW.applied_recovery = OLD.applied_recovery OR EXISTS (
     SELECT 1 FROM prediction_change_commit c JOIN prediction_change_journal j ON j.commit_id = c.commit_id AND j.kind = 'commit'
     WHERE c.stream = 'recovery' AND c.generation = NEW.applied_recovery AND j.seq <= NEW.applied_seq))))
BEGIN
 SELECT RAISE(ABORT, 'prediction_shadow_ack_transition');
END;
