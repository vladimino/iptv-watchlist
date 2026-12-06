-- STAGED, UNNUMBERED, NOT IN THE ACTIVE CHAIN (global D1 schema delivery policy from 0068). Schema carrier of the inert Catalog Enrichment episode (AIR-737 slice (b), ADR 0247 Accepted, M2). It REPLACES the physical shape of the held migration 0061 (migrations/on-hold, history only): no lease baseline and boundary
-- columns, no note table, no immutable report table, no stored cutoff, no `emission`. One nullable generation counter, one nullable observation column and one small episode row.
-- INERT: this file is in the repository and is NOT applied to any database by a deploy. Applying it to production D1 is a separate owner GO. It follows a complete version 67 and refuses anything else before it creates an
-- object: the first statement inserts a schema_contract row with id 0, which the id check rejects, and so aborts the file. The version becomes 68 and never goes down. This file reserves no number: it enters the numbered chain only through the cross-stream schema delivery Controller, after every earlier
-- migration is reconciled and the exact apply is owner-approved; the guard below (predecessor 67, version 68) is then re-pinned to the then-actual predecessor.
--
--  1. projection_run.attempt_gen (nullable INTEGER >= 1): the one operational generation of ADR 0247 decision 1 and the `measure_gen` of ADR 0244 decision 20. Only the `catalog_enrichment` lease row ever holds a value.
--  2. catalog_enrichment_tick.attempt_gen (nullable INTEGER >= 1) with the unique partial index catalog_enrichment_tick_gen: the tick row is the best-effort observation of its generation (ADR 0247 decision 2).
--     catalog_enrichment_tick.covered (1 or NULL) marks a diagnostic tick inside an episode interval; the pending index of 0066 is replaced, under the same name, by one that excludes covered ticks (bounded owed read).
--  3. catalog_enrichment_episode: one row per episode. `lower_gen` is the key; the row is open while `closed_through` is NULL and at most one row is open (catalog_enrichment_episode_open). The frozen result columns and the
--     provenance are NULL for unknown and are never read as zero. `first_warning_gen` and `first_error_gen` are the first tick with a positive count, set once. The delivered marks, `attempts` and `next_attempt_at` are the minimum
--     pending state; the partial index catalog_enrichment_episode_owed is the only reachability of owed Events (a proven zero-work interval owes no final).
--  4. Two triggers: a closed episode is immutable except its delivered marks and retry state (catalog_enrichment_episode_sealed), and an episode that was admitted history cannot be deleted
--     (catalog_enrichment_episode_keep); only an open row with no observation may be removed (stopping admission, ADR 0247 decision 7).
--
-- Nothing is written to any table: no row, no marker, no lease, no gate. The gate row (the first episode row) is inserted by the activation operation only. The only row that changes is the single schema_contract row.
-- Identifiers and bounded integers only. No LIKE or GLOB pattern beyond the short ones below (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 67)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('projection_run', 'catalog_enrichment_tick')) = 2
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'catalog_enrichment_tick_pending_due' AND tbl_name = 'catalog_enrichment_tick')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projection_run' AND sql LIKE '%attempt_gen%')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_tick' AND (sql LIKE '%attempt_gen%' OR sql LIKE '%covered%'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name LIKE 'catalog_enrichment_episode%' OR name = 'catalog_enrichment_tick_gen')
);

ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER CHECK (attempt_gen IS NULL OR attempt_gen >= 1);
ALTER TABLE catalog_enrichment_tick ADD COLUMN attempt_gen INTEGER CHECK (attempt_gen IS NULL OR attempt_gen >= 1);
CREATE UNIQUE INDEX catalog_enrichment_tick_gen ON catalog_enrichment_tick (attempt_gen) WHERE attempt_gen IS NOT NULL;

-- `covered` (1 or NULL): a diagnostic tick whose generation lies inside an episode interval. It is written once, in the same batch as the tick's terminal update, and can never change afterwards (an episode starts above every
-- existing generation). A covered tick owes no per-tick Event, so the pending index of 0066 is REPLACED (same name, same due expression) by one that excludes it: the owed read stays bounded however long the covered history grows.
ALTER TABLE catalog_enrichment_tick ADD COLUMN covered INTEGER CHECK (covered IS NULL OR covered = 1);
DROP INDEX catalog_enrichment_tick_pending_due;
CREATE INDEX catalog_enrichment_tick_pending_due ON catalog_enrichment_tick (
 (CAST(strftime('%s', finished_at) AS INTEGER) * 1000 + CAST(substr(finished_at, 21, 3) AS INTEGER) + delivery_attempts * 3600000),
 tick_id
) WHERE state IN ('finished', 'stopped') AND delivered_at IS NULL AND finished_at IS NOT NULL AND covered IS NULL;

CREATE TABLE catalog_enrichment_episode (
 lower_gen INTEGER PRIMARY KEY CHECK (lower_gen >= 1),
 closed_through INTEGER CHECK (closed_through IS NULL OR closed_through >= lower_gen),
 closed_at TEXT CHECK (closed_at IS NULL OR length(closed_at) = 24),
 close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN ('quiescence', 'stopped')),
 units INTEGER CHECK (units IS NULL OR units >= 0),
 film_steps INTEGER CHECK (film_steps IS NULL OR film_steps >= 0),
 errors INTEGER CHECK (errors IS NULL OR errors >= 0),
 failed_statements INTEGER CHECK (failed_statements IS NULL OR failed_statements >= 0),
 by_source_json TEXT CHECK (by_source_json IS NULL OR json_valid(by_source_json)),
 provenance_json TEXT CHECK (provenance_json IS NULL OR json_valid(provenance_json)),
 first_warning_gen INTEGER CHECK (first_warning_gen IS NULL OR first_warning_gen >= lower_gen),
 first_error_gen INTEGER CHECK (first_error_gen IS NULL OR first_error_gen >= lower_gen),
 warning_delivered_at TEXT CHECK (warning_delivered_at IS NULL OR length(warning_delivered_at) = 24),
 error_delivered_at TEXT CHECK (error_delivered_at IS NULL OR length(error_delivered_at) = 24),
 final_delivered_at TEXT CHECK (final_delivered_at IS NULL OR length(final_delivered_at) = 24),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK (next_attempt_at >= 0),
 CHECK ((closed_through IS NULL) = (closed_at IS NULL) AND (closed_through IS NULL) = (close_reason IS NULL)),
 CHECK (closed_through IS NOT NULL OR (units IS NULL AND film_steps IS NULL AND errors IS NULL AND failed_statements IS NULL AND by_source_json IS NULL AND provenance_json IS NULL AND final_delivered_at IS NULL)),
 CHECK (first_warning_gen IS NOT NULL OR warning_delivered_at IS NULL),
 CHECK (first_error_gen IS NOT NULL OR error_delivered_at IS NULL),
 CHECK (closed_through IS NULL OR (first_warning_gen IS NULL OR first_warning_gen <= closed_through) AND (first_error_gen IS NULL OR first_error_gen <= closed_through))
) STRICT;

CREATE UNIQUE INDEX catalog_enrichment_episode_open ON catalog_enrichment_episode ((1)) WHERE closed_through IS NULL;
CREATE INDEX catalog_enrichment_episode_owed ON catalog_enrichment_episode (next_attempt_at, lower_gen)
 WHERE (first_warning_gen IS NOT NULL AND warning_delivered_at IS NULL) OR (first_error_gen IS NOT NULL AND error_delivered_at IS NULL) OR (closed_through IS NOT NULL AND final_delivered_at IS NULL AND NOT (units IS 0 AND film_steps IS 0 AND errors IS 0 AND failed_statements IS 0));

CREATE TRIGGER catalog_enrichment_episode_sealed
BEFORE UPDATE ON catalog_enrichment_episode
WHEN OLD.lower_gen IS NOT NEW.lower_gen
 OR (OLD.closed_through IS NOT NULL AND (OLD.closed_through IS NOT NEW.closed_through OR OLD.closed_at IS NOT NEW.closed_at OR OLD.close_reason IS NOT NEW.close_reason
  OR OLD.units IS NOT NEW.units OR OLD.film_steps IS NOT NEW.film_steps OR OLD.errors IS NOT NEW.errors OR OLD.failed_statements IS NOT NEW.failed_statements
  OR OLD.by_source_json IS NOT NEW.by_source_json OR OLD.provenance_json IS NOT NEW.provenance_json))
 OR (OLD.first_warning_gen IS NOT NULL AND OLD.first_warning_gen IS NOT NEW.first_warning_gen)
 OR (OLD.first_error_gen IS NOT NULL AND OLD.first_error_gen IS NOT NEW.first_error_gen)
 OR (OLD.warning_delivered_at IS NOT NULL AND OLD.warning_delivered_at IS NOT NEW.warning_delivered_at)
 OR (OLD.error_delivered_at IS NOT NULL AND OLD.error_delivered_at IS NOT NEW.error_delivered_at)
 OR (OLD.final_delivered_at IS NOT NULL AND OLD.final_delivered_at IS NOT NEW.final_delivered_at)
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_episode_sealed');
END;

CREATE TRIGGER catalog_enrichment_episode_keep
BEFORE DELETE ON catalog_enrichment_episode
WHEN OLD.closed_through IS NOT NULL OR OLD.first_warning_gen IS NOT NULL OR OLD.first_error_gen IS NOT NULL
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_episode_keep');
END;

UPDATE schema_contract
SET version = 68,
    note = 'Schema v68: projection_run.attempt_gen, catalog_enrichment_tick.attempt_gen with a unique partial index, the catalog_enrichment_episode row with its open-once and owed indexes and two triggers; inert, no row written. Version 67 follows a complete version 67.'
WHERE id = 1 AND version = 67;
