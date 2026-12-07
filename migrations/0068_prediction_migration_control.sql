-- Schema v68: the inert Predictions migration-control schema S1 (ADR 0245 decision 16, node P18; AIR-862; contract: docs/reference/data/prediction-migration-control-contract.md).
-- INERT. A deploy does not apply this file; applying it to production D1 is a separate owner-gated L2 operation (card S1_APPLY, AIR-863) with its own preflight and readback (docs/runbooks/prediction-cutover-closure.md).
-- Nothing in the Worker applies it, writes to it or reads it yet (S2 integrates the old writers; ENABLE activates the journal). The number is the next free one on `main` at implementation and is renumbered at merge if another migration lands first.
-- What it adds:
--  1. `prediction_migration_control`: the singleton control row, inserted `open`, `journal_active = 0`, `fence_epoch = 0`, `new_commits = 0`, baselines 0 (ENABLE sets the three baselines together with `journal_active = 1`; activation is then frozen).
--     Triggers: no delete; no second insert (this also stops INSERT OR REPLACE, which fires BEFORE INSERT but not the delete trigger while recursive_triggers is off); `fence_epoch` and `new_commits` monotone; closed after the first new-authority commit
--     (state stays `fenced`, `journal_active` and the counters cannot move); activation fixed once active; activation only while `open` with no new commit. `fenced_domain_mode` / `fenced_aux_mode` remember the marker modes the fence replaced, for the atomic `reopen`.
--  2. `prediction_change_commit` and `prediction_change_journal` (append-only: UPDATE and DELETE are refused; the retirement of the journal is a DROP in an authorized later migration): the typed committed evidence contract of the contract page.
--  3. The WIDENED mode CHECKs of the two existing markers, so the one batch that fences the control row can also move the DOMAIN marker (`prediction_domain_authority`, 0007) and the AUX marker (`prediction_aux_authority`, 0034) to the new mode `fenced`.
--     Uninstrumented old code treats every non-`d1` mode as unavailable and fails closed on reads and writes, and its own batches assert `mode = 'd1'` (domain) and the generation, so it cannot act on a fenced marker. There is NO third recovery authority: the recovery writes are
--     already gated by the domain marker (0024). A SQLite CHECK cannot be altered, so both single-row marker tables are rebuilt: a typed copy, the exact-copy proof, DROP, CREATE under the SAME name (no RENAME: a rename re-parses the 0024 and 0035 triggers that name these tables),
--     INSERT, proof again. The rows (including generation, queue and profile generations, `writes`, `activated_at`) are preserved exactly; every other trigger that names a marker table is untouched and keeps working because the name is the same.
--     A `fenced` marker is reachable and left ONLY through the control row: a trigger on each marker refuses any change into or out of `fenced` unless the control row is `fenced` (into) or `open` with no new commit and the recorded prior mode (out), and leaves the generation UNCHANGED (the generation is the journaled stream counter of the contract: a fence that moved it would be a counter change without a commit and make the coverage proof fail; the mode alone makes old code refuse).
--     The aux chain triggers keep their meaning for r2 / closed / d1 (r2 -> closed -> d1, closed -> r2) and are only told to ignore the pairs that involve `fenced`.
-- It follows a complete version 67 and refuses anything else before it changes an object: the first statement inserts a row that CHECK (id = 1) the schema_contract CHECK forbids and so aborts the file. The version becomes 68 and never goes down.
-- journal_active stays 0 and the legacy authority is unchanged by this file: with `journal_active = 0` and the control row `open` no writer behaviour changes (the old code does not know the control table).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 67)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('prediction_domain_authority', 'prediction_domain_cas', 'prediction_aux_authority', 'prediction_aux_cas', 'prediction_recovery_revision')) = 5
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prediction_domain_authority' AND sql NOT LIKE '%fenced%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prediction_aux_authority' AND sql NOT LIKE '%fenced%')
 AND (SELECT COUNT(*) FROM prediction_domain_authority WHERE id = 1) = 1 AND (SELECT COUNT(*) FROM prediction_domain_authority) = 1
 AND (SELECT COUNT(*) FROM prediction_aux_authority WHERE id = 1) = 1 AND (SELECT COUNT(*) FROM prediction_aux_authority) = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'prediction_aux_authority' AND name IN ('prediction_aux_authority_one_way', 'prediction_aux_authority_chain', 'prediction_aux_authority_keep')) = 3
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('prediction_recovery_cohort_insert_open', 'prediction_recovery_cohort_update_open', 'prediction_recovery_intent_insert_open', 'prediction_recovery_intent_update_open')) = 4
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'prediction_aux_sealed_%') = 33
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('prediction_migration_control', 'prediction_change_commit', 'prediction_change_journal', 'prediction_domain_authority_save_v68', 'prediction_aux_authority_save_v68'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name LIKE 'prediction_migration_control_%' OR name LIKE 'prediction_change_%' OR name IN ('prediction_domain_authority_fence', 'prediction_aux_authority_fence', 'prediction_domain_authority_keep', 'prediction_domain_authority_no_second_insert', 'prediction_aux_authority_no_second_insert'))
);

-- 1. The control row. fenced_*_mode are recorded by the fence in the same statement that moves the row to `fenced` (the CHECK refuses a fenced row without them) and are kept after the reopen until the next fence.
CREATE TABLE prediction_migration_control (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 state TEXT NOT NULL CHECK (state IN ('open', 'fenced')),
 journal_active INTEGER NOT NULL CHECK (journal_active IN (0, 1)),
 activated_seq INTEGER NOT NULL CHECK (activated_seq >= 0),
 main_gen0 INTEGER NOT NULL CHECK (main_gen0 >= 0),
 aux_gen0 INTEGER NOT NULL CHECK (aux_gen0 >= 0),
 recovery_rev0 INTEGER NOT NULL CHECK (recovery_rev0 >= 0),
 fence_epoch INTEGER NOT NULL DEFAULT 0 CHECK (fence_epoch >= 0),
 new_commits INTEGER NOT NULL DEFAULT 0 CHECK (new_commits >= 0),
 fenced_domain_mode TEXT CHECK (fenced_domain_mode IS NULL OR fenced_domain_mode IN ('r2', 'd1')),
 fenced_aux_mode TEXT CHECK (fenced_aux_mode IS NULL OR fenced_aux_mode IN ('r2', 'closed', 'd1')),
 CHECK (state = 'open' OR (fenced_domain_mode IS NOT NULL AND fenced_aux_mode IS NOT NULL))
) STRICT;

CREATE TRIGGER prediction_migration_control_no_delete
BEFORE DELETE ON prediction_migration_control
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'control_row_is_permanent');
END;

CREATE TRIGGER prediction_migration_control_no_second_insert
BEFORE INSERT ON prediction_migration_control
FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM prediction_migration_control)
BEGIN
 SELECT RAISE(ABORT, 'control_row_is_permanent');
END;

CREATE TRIGGER prediction_migration_control_monotone
BEFORE UPDATE ON prediction_migration_control
FOR EACH ROW
WHEN NEW.fence_epoch < OLD.fence_epoch OR NEW.new_commits < OLD.new_commits OR NEW.id <> OLD.id
BEGIN
 SELECT RAISE(ABORT, 'control_counters_are_monotone');
END;

CREATE TRIGGER prediction_migration_control_one_way
BEFORE UPDATE ON prediction_migration_control
FOR EACH ROW
WHEN OLD.new_commits > 0 AND (NEW.state <> 'fenced' OR NEW.new_commits < OLD.new_commits OR NEW.journal_active <> OLD.journal_active)
BEGIN
 SELECT RAISE(ABORT, 'closed_after_new_authority_commit');
END;

CREATE TRIGGER prediction_migration_control_activation_fixed
BEFORE UPDATE ON prediction_migration_control
FOR EACH ROW
WHEN OLD.journal_active = 1 AND (NEW.journal_active <> 1 OR NEW.activated_seq <> OLD.activated_seq OR NEW.main_gen0 <> OLD.main_gen0 OR NEW.aux_gen0 <> OLD.aux_gen0 OR NEW.recovery_rev0 <> OLD.recovery_rev0)
BEGIN
 SELECT RAISE(ABORT, 'activation_is_fixed');
END;

-- Activation (journal_active 0 -> 1, with the baselines) is only possible while the closure is open and nothing new has committed.
CREATE TRIGGER prediction_migration_control_activation_open
BEFORE UPDATE ON prediction_migration_control
FOR EACH ROW
WHEN OLD.journal_active = 0 AND NEW.journal_active = 1 AND (OLD.state <> 'open' OR NEW.state <> 'open' OR OLD.new_commits <> 0 OR NEW.new_commits <> 0)
BEGIN
 SELECT RAISE(ABORT, 'activation_requires_open_closure');
END;

-- The first new-authority commit is only possible while fenced; the row cannot be fenced and committed in the same step, and the commit cannot change the state.
CREATE TRIGGER prediction_migration_control_commit_fenced
BEFORE UPDATE ON prediction_migration_control
FOR EACH ROW
WHEN NEW.new_commits > OLD.new_commits AND (OLD.state <> 'fenced' OR NEW.state <> 'fenced' OR NEW.fence_epoch <> OLD.fence_epoch OR NEW.new_commits <> OLD.new_commits + 1)
BEGIN
 SELECT RAISE(ABORT, 'new_commit_requires_fenced_epoch');
END;

INSERT INTO prediction_migration_control (id, state, journal_active, activated_seq, main_gen0, aux_gen0, recovery_rev0, fence_epoch, new_commits, fenced_domain_mode, fenced_aux_mode)
VALUES (1, 'open', 0, 0, 0, 0, 0, 0, 0, NULL, NULL);

-- 2. The change journal. Written only by instrumented writers while journal_active = 1 (the statements carry that condition); append-only.
CREATE TABLE prediction_change_commit (
 commit_id TEXT PRIMARY KEY CHECK (length(commit_id) BETWEEN 1 AND 200),
 stream TEXT NOT NULL CHECK (stream IN ('main', 'aux', 'recovery')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 group_digest TEXT NOT NULL CHECK (length(group_digest) BETWEEN 1 AND 128),
 event_count INTEGER NOT NULL CHECK (event_count >= 0),
 writer TEXT NOT NULL CHECK (length(writer) BETWEEN 1 AND 100),
 committed_at TEXT NOT NULL CHECK (length(committed_at) BETWEEN 1 AND 40),
 UNIQUE (stream, generation)
) STRICT;

CREATE TABLE prediction_change_journal (
 seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK (seq > 0),   -- strictly positive: readers page by seq > 0, so a seq of 0 or below would be invisible evidence (the CHECK runs on the persisted rowid, after the BEFORE INSERT placeholder)
 commit_id TEXT NOT NULL REFERENCES prediction_change_commit (commit_id),
 family TEXT NOT NULL CHECK (family IN ('fingerprint', 'pointer', 'lineage', 'retry_or_hold', 'recovery_intent', 'stage', 'manifest', 'run_record', 'source_revision', 'outbox_event', 'profile', 'deletion', 'commit')),
 event_key TEXT NOT NULL CHECK (length(event_key) BETWEEN 1 AND 300),
 kind TEXT NOT NULL CHECK (kind IN ('added', 'changed', 'removed', 'commit')),
 evidence_digest TEXT NOT NULL CHECK (length(evidence_digest) BETWEEN 1 AND 128),
 evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
 UNIQUE (commit_id, event_key),
 CHECK ((family = 'commit') = (kind = 'commit'))
) STRICT;
CREATE INDEX prediction_change_journal_commit ON prediction_change_journal (commit_id);

-- Append-only also covers REPLACE: INSERT OR REPLACE / REPLACE fire BEFORE INSERT but not the delete trigger (recursive_triggers is off), so every unique key of each table is guarded here.
-- A plain colliding insert is still refused (the batch aborts before the source write; the consumer's classifyReplay reads the stored commit afterwards and does not depend on the error text).
CREATE TRIGGER prediction_change_commit_no_replace
BEFORE INSERT ON prediction_change_commit
FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM prediction_change_commit WHERE commit_id = NEW.commit_id OR (stream = NEW.stream AND generation = NEW.generation))
BEGIN
 SELECT RAISE(ABORT, 'prediction_change_append_only');
END;

-- An explicit seq at or below the AUTOINCREMENT high-water would overwrite or back-fill history. In a BEFORE INSERT trigger an auto-assigned rowid reads as a non-positive placeholder, so only an explicit positive seq is compared.
CREATE TRIGGER prediction_change_journal_no_replace
BEFORE INSERT ON prediction_change_journal
FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM prediction_change_journal WHERE commit_id = NEW.commit_id AND event_key = NEW.event_key)
 OR (NEW.seq > 0 AND NEW.seq <= COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'prediction_change_journal'), 0))
BEGIN
 SELECT RAISE(ABORT, 'prediction_change_append_only');
END;

CREATE TRIGGER prediction_change_commit_no_update BEFORE UPDATE ON prediction_change_commit FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'prediction_change_append_only'); END;
CREATE TRIGGER prediction_change_commit_no_delete BEFORE DELETE ON prediction_change_commit FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'prediction_change_append_only'); END;
CREATE TRIGGER prediction_change_journal_no_update BEFORE UPDATE ON prediction_change_journal FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'prediction_change_append_only'); END;
CREATE TRIGGER prediction_change_journal_no_delete BEFORE DELETE ON prediction_change_journal FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'prediction_change_append_only'); END;

-- 3a. The DOMAIN marker: typed copy, exact-copy proof, DROP, CREATE under the same name with the widened CHECK, INSERT, proof again. Nothing references this table by foreign key and it has no trigger of its own (0007).
CREATE TABLE prediction_domain_authority_save_v68 (
 id INTEGER PRIMARY KEY,
 mode TEXT NOT NULL,
 generation INTEGER NOT NULL,
 queue_generation INTEGER NOT NULL,
 profile_generation INTEGER NOT NULL,
 writes TEXT NOT NULL
) STRICT;
INSERT INTO prediction_domain_authority_save_v68 (id, mode, generation, queue_generation, profile_generation, writes)
SELECT id, mode, generation, queue_generation, profile_generation, writes FROM prediction_domain_authority;

DROP TABLE prediction_domain_authority;
CREATE TABLE prediction_domain_authority (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 mode TEXT NOT NULL CHECK (mode IN ('r2', 'd1', 'fenced')),
 generation INTEGER NOT NULL,
 queue_generation INTEGER NOT NULL,
 profile_generation INTEGER NOT NULL,
 writes TEXT NOT NULL CHECK (writes IN ('open', 'held'))
) STRICT;
INSERT INTO prediction_domain_authority (id, mode, generation, queue_generation, profile_generation, writes)
SELECT id, mode, generation, queue_generation, profile_generation, writes FROM prediction_domain_authority_save_v68;

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM prediction_domain_authority) = 1
 AND NOT EXISTS (SELECT id, mode, generation, queue_generation, profile_generation, writes FROM prediction_domain_authority_save_v68 EXCEPT SELECT id, mode, generation, queue_generation, profile_generation, writes FROM prediction_domain_authority)
 AND NOT EXISTS (SELECT id, mode, generation, queue_generation, profile_generation, writes FROM prediction_domain_authority EXCEPT SELECT id, mode, generation, queue_generation, profile_generation, writes FROM prediction_domain_authority_save_v68)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('prediction_recovery_cohort_insert_open', 'prediction_recovery_cohort_update_open', 'prediction_recovery_intent_insert_open', 'prediction_recovery_intent_update_open')) = 4
);
DROP TABLE prediction_domain_authority_save_v68;

-- Marker lifecycle: the row is permanent (no delete, no second insert, which also stops REPLACE) and cannot be re-inserted as `fenced`. Together with the fence trigger this closes the replace/delete bypass of a fenced marker.
CREATE TRIGGER prediction_domain_authority_keep
BEFORE DELETE ON prediction_domain_authority
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'prediction_domain_authority_keep');
END;

CREATE TRIGGER prediction_domain_authority_no_second_insert
BEFORE INSERT ON prediction_domain_authority
FOR EACH ROW
WHEN NEW.mode = 'fenced' OR EXISTS (SELECT 1 FROM prediction_domain_authority)
BEGIN
 SELECT RAISE(ABORT, 'prediction_domain_authority_keep');
END;

CREATE TRIGGER prediction_domain_authority_fence
BEFORE UPDATE ON prediction_domain_authority
FOR EACH ROW
WHEN NEW.mode <> OLD.mode AND (NEW.mode = 'fenced' OR OLD.mode = 'fenced')
 AND (
  NEW.generation <> OLD.generation
  OR NOT (
   (NEW.mode = 'fenced' AND EXISTS (SELECT 1 FROM prediction_migration_control WHERE id = 1 AND state = 'fenced' AND new_commits = 0 AND fenced_domain_mode = OLD.mode))
   OR (OLD.mode = 'fenced' AND EXISTS (SELECT 1 FROM prediction_migration_control WHERE id = 1 AND state = 'open' AND new_commits = 0 AND fenced_domain_mode = NEW.mode))
  )
 )
BEGIN
 SELECT RAISE(ABORT, 'prediction_domain_fence_refused');
END;

-- 3b. The AUX marker: the same rebuild. Its three triggers go with the table and are recreated: keep and one_way (d1 -> fenced is now permitted by the fence trigger only), chain (r2 -> closed -> d1, closed -> r2, unchanged for those modes).
CREATE TABLE prediction_aux_authority_save_v68 (
 id INTEGER PRIMARY KEY,
 mode TEXT NOT NULL,
 generation INTEGER NOT NULL,
 activated_at TEXT
) STRICT;
INSERT INTO prediction_aux_authority_save_v68 (id, mode, generation, activated_at)
SELECT id, mode, generation, activated_at FROM prediction_aux_authority;

DROP TABLE prediction_aux_authority;
CREATE TABLE prediction_aux_authority (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 mode TEXT NOT NULL CHECK (mode IN ('r2', 'closed', 'd1', 'fenced')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 activated_at TEXT CHECK (activated_at IS NULL OR (length(activated_at) = 24 AND substr(activated_at, -1) = 'Z')),
 CHECK (mode = 'fenced' OR (mode = 'd1') = (activated_at IS NOT NULL))
) STRICT;
INSERT INTO prediction_aux_authority (id, mode, generation, activated_at)
SELECT id, mode, generation, activated_at FROM prediction_aux_authority_save_v68;

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM prediction_aux_authority) = 1
 AND NOT EXISTS (SELECT id, mode, generation, activated_at FROM prediction_aux_authority_save_v68 EXCEPT SELECT id, mode, generation, activated_at FROM prediction_aux_authority)
 AND NOT EXISTS (SELECT id, mode, generation, activated_at FROM prediction_aux_authority EXCEPT SELECT id, mode, generation, activated_at FROM prediction_aux_authority_save_v68)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'prediction_aux_sealed_%') = 33
);
DROP TABLE prediction_aux_authority_save_v68;

CREATE TRIGGER prediction_aux_authority_one_way
BEFORE UPDATE ON prediction_aux_authority
FOR EACH ROW
WHEN (OLD.mode = 'd1' AND NEW.mode NOT IN ('d1', 'fenced')) OR NEW.generation < OLD.generation
BEGIN
 SELECT RAISE(ABORT, 'prediction_aux_authority_one_way');
END;

CREATE TRIGGER prediction_aux_authority_chain
BEFORE UPDATE ON prediction_aux_authority
FOR EACH ROW
WHEN NEW.mode <> OLD.mode AND NEW.mode <> 'fenced' AND OLD.mode <> 'fenced'
 AND (NOT ((OLD.mode = 'r2' AND NEW.mode = 'closed') OR (OLD.mode = 'closed' AND NEW.mode IN ('r2', 'd1'))) OR NEW.generation <= OLD.generation)
BEGIN
 SELECT RAISE(ABORT, 'prediction_aux_authority_chain');
END;

CREATE TRIGGER prediction_aux_authority_keep
BEFORE DELETE ON prediction_aux_authority
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'prediction_aux_authority_keep');
END;

CREATE TRIGGER prediction_aux_authority_fence
BEFORE UPDATE ON prediction_aux_authority
FOR EACH ROW
WHEN NEW.mode <> OLD.mode AND (NEW.mode = 'fenced' OR OLD.mode = 'fenced')
 AND (
  NEW.generation <> OLD.generation
  OR NEW.activated_at IS NOT OLD.activated_at
  OR NOT (
   (NEW.mode = 'fenced' AND EXISTS (SELECT 1 FROM prediction_migration_control WHERE id = 1 AND state = 'fenced' AND new_commits = 0 AND fenced_aux_mode = OLD.mode))
   OR (OLD.mode = 'fenced' AND EXISTS (SELECT 1 FROM prediction_migration_control WHERE id = 1 AND state = 'open' AND new_commits = 0 AND fenced_aux_mode = NEW.mode))
  )
 )
BEGIN
 SELECT RAISE(ABORT, 'prediction_aux_fence_refused');
END;

CREATE TRIGGER prediction_aux_authority_no_second_insert
BEFORE INSERT ON prediction_aux_authority
FOR EACH ROW
WHEN NEW.mode = 'fenced' OR EXISTS (SELECT 1 FROM prediction_aux_authority)
BEGIN
 SELECT RAISE(ABORT, 'prediction_aux_authority_keep');
END;

CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade
BEFORE UPDATE OF version ON schema_contract
FOR EACH ROW
WHEN NEW.id = 1 AND NEW.version < OLD.version
BEGIN
 SELECT RAISE(ABORT, 'schema_contract_downgrade');
END;

UPDATE schema_contract
SET version = 68,
    note = 'Schema v68: the inert Predictions migration-control schema (control row, change journal, fenced marker mode, ADR 0245 decision 16). Journal inactive, legacy authority unchanged. Follows a complete version 67.'
WHERE id = 1 AND version = 67;
