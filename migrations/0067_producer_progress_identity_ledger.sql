-- Schema v67: the additive Producer progress baseline and the proof-restart ledger on `canonical_producer_chain` (ADR 0238 decisions 1, 3.1 and 7; AIR-772 stage 2 compatibility; Accepted 2026-12-05, option A).
-- INERT. A deploy does not apply this file; applying it to production D1 is a separate owner-gated operation with its own preflight and readback (docs/runbooks/producer-progress-ledger-migration.md). Nothing in the Worker applies it.
-- The number is the next free one on `main` at implementation and is renumbered at merge if another migration lands first (the predecessor check below then names the new predecessor).
-- Order of ADR 0238 decision 1: the stage-2 CODE (probe-aware, dual-writing) is deployed FIRST, this file is applied SECOND, stage-3 activation comes last. The trigger below refuses an identity restart that does not advance
-- `identity_restarts`, which code older than stage 2 cannot do; with stage-2 code deployed the proof-gated restart keeps working before and after this file.
-- What it adds (and nothing else: no table, no index, no flag, no stage-3 semantics):
--  1. Four columns on `canonical_producer_chain`, all `CHECK >= 0` (the three baseline columns are nullable):
--     `progress_generation`, `progress_pass`, `progress_mark` (the plan-scoped baseline of ADR 0238 3.1: input generation, run `pass_no` and the useful-progress value `U` at the last epoch-creating transition; stage 2 only SEEDS it,
--     it decides nothing) and `identity_restarts` (NOT NULL, default 0: the admitted proof-gated restarts, ADR 0238 decision 7).
--  2. A conservative backfill: `identity_restarts = recovery_attempts` for every row that has attempts (an upper bound of the old shared counter, never more permissive; the table has one row per programme run). The UPDATE
--     satisfies the existing 0023 triggers: `revision` is raised by exactly one (`canonical_producer_chain_revision`), the Film/Person marker must be `d1`/`open` (`canonical_producer_chain_update_open`; the guard below refuses a row
--     with attempts while it is not), the epoch is untouched, `programme_run_id` and `created_at` are untouched. Rows with no attempts are not touched (the column default already equals the counter).
--  3. One trigger, `canonical_producer_chain_identity_ledger`, BEFORE UPDATE: it aborts (`producer_identity_ledger_refused`) any UPDATE that (a) decreases `identity_restarts`; (b) is an identity restart (OLD stopped with
--     `stopped_by = 'producer_identity_unresolved'`, NEW pending with `stopped_by` NULL) unless `OLD.identity_restarts < 5` and `NEW.identity_restarts = OLD.identity_restarts + 1`; or (c) increases `identity_restarts` and is not
--     that identity restart. The literal 5 is part of this file (the cap of ADR 0226, `CHAIN_RECOVERY_ATTEMPT_CAP`); changing the cap needs a new migration.
-- It follows a complete version 66 and refuses anything else before it changes an object: the first statement inserts a row that CHECK (id = 1) forbids and so aborts the file. The version becomes 67 and never goes down.
-- Every GLOB pattern in the 0023 CHECKs is unchanged; nothing here adds a pattern.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 66)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_chain' AND sql NOT LIKE '%progress_generation%' AND sql NOT LIKE '%progress_pass%' AND sql NOT LIKE '%progress_mark%' AND sql NOT LIKE '%identity_restarts%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_run')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'canonical_producer_chain' AND name IN (
  'canonical_producer_chain_insert_open', 'canonical_producer_chain_update_open', 'canonical_producer_chain_no_delete', 'canonical_producer_chain_insert_shape',
  'canonical_producer_chain_immutable', 'canonical_producer_chain_revision', 'canonical_producer_chain_epoch'
 )) = 7
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'canonical_producer_chain_identity_ledger')
 AND (
  NOT EXISTS (SELECT 1 FROM canonical_producer_chain WHERE recovery_attempts > 0)
  OR EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
 )
 -- Quiescence, enforced inside the same atomic apply: NO chain may be `pending`, `active` or `released` (a released chain is relaunched by the next tick), whatever its attempts or lease. An expired lease is not proof of no live writer (a D1 call already in flight cannot be
 -- interrupted, and the backfill raises `revision`, not the epoch or the nonce), and a zero-attempt owner may hold a fence read under the old schema and later omit the baseline. Only stopped, complete or superseded
 -- chains (or none) pass at the instant of the apply. The guard cannot keep the interval drained afterwards; proving that through apply and readback is the owner-gated plan's job, never this file's.
 AND NOT EXISTS (
  SELECT 1 FROM canonical_producer_chain
  WHERE owner_state IN ('pending', 'active', 'released')
 )
);

-- 1. The baseline and the ledger. SQLite appends each column to the stored table text, which the Worker probe reads together with the trigger.
ALTER TABLE canonical_producer_chain ADD COLUMN progress_generation INTEGER CHECK (progress_generation IS NULL OR progress_generation >= 0);
ALTER TABLE canonical_producer_chain ADD COLUMN progress_pass INTEGER CHECK (progress_pass IS NULL OR progress_pass >= 0);
ALTER TABLE canonical_producer_chain ADD COLUMN progress_mark INTEGER CHECK (progress_mark IS NULL OR progress_mark >= 0);
ALTER TABLE canonical_producer_chain ADD COLUMN identity_restarts INTEGER NOT NULL DEFAULT 0 CHECK (identity_restarts >= 0);

-- 2. The conservative backfill (before the ledger trigger exists, through the 0023 triggers only).
UPDATE canonical_producer_chain
SET identity_restarts = recovery_attempts,
    revision = revision + 1
WHERE recovery_attempts > 0;

-- 3. The ledger trigger: the bound 5 is enforced by the schema for every writer.
CREATE TRIGGER canonical_producer_chain_identity_ledger
BEFORE UPDATE ON canonical_producer_chain
FOR EACH ROW
WHEN NEW.identity_restarts < OLD.identity_restarts
 OR (
  OLD.owner_state = 'stopped' AND OLD.stopped_by = 'producer_identity_unresolved'
  AND NEW.owner_state = 'pending' AND NEW.stopped_by IS NULL
  AND NOT (OLD.identity_restarts < 5 AND NEW.identity_restarts = OLD.identity_restarts + 1)
 )
 OR (
  NEW.identity_restarts > OLD.identity_restarts
  AND NOT (
   OLD.owner_state = 'stopped' AND OLD.stopped_by = 'producer_identity_unresolved'
   AND NEW.owner_state = 'pending' AND NEW.stopped_by IS NULL
  )
 )
BEGIN
 SELECT RAISE(ABORT, 'producer_identity_ledger_refused');
END;

CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade
BEFORE UPDATE OF version ON schema_contract
FOR EACH ROW
WHEN NEW.id = 1 AND NEW.version < OLD.version
BEGIN
 SELECT RAISE(ABORT, 'schema_contract_downgrade');
END;

UPDATE schema_contract
SET version = 67,
    note = 'Schema v67: the additive Producer progress baseline columns and the proof-restart ledger with its schema trigger (stage-2 compatibility, ADR 0238). Follows a complete version 66.'
WHERE id = 1 AND version = 66;
