-- Schema v88: inert Catalog Enrichment episode (AIR-738; ADR 0247 Accepted).
-- Number 0088 assigned by the Product Owner on 20 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO. Activation of episode reporting is AIR-739, not this file.
-- Predecessor 0087 is already applied to production D1 and independently Controller-accepted (20 Dec 2026 ~19:29 UTC / ~20:29 Madrid).
-- It follows a complete version 87 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 87, the no-downgrade
-- trigger, projection_run and catalog_enrichment_tick exist, catalog_enrichment_tick_pending_due exists, and none of the
-- episode objects or attempt_gen/covered columns exist yet. The version becomes 88 and never goes back.
-- The statements below are migrations/staged/catalog-enrichment-episode.sql with comments removed, byte for byte.
-- Compatible additive: nullable columns, an empty table, the pending-due index DROP+CREATE under the same name.
-- Writes no row and no gate row. No quiet window. Concurrent Catalog Enrichment ticks are a status fact, not a stop.
-- A code rollback does not drop the objects. Identifiers and the short LIKE patterns of this guard only (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 87)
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
SET version = 88,
    note = 'Schema v88: projection_run.attempt_gen, catalog_enrichment_tick.attempt_gen with a unique partial index, catalog_enrichment_tick.covered, the catalog_enrichment_episode row with its open-once and owed indexes and two triggers; inert, no row written. Follows a complete version 87.'
WHERE id = 1 AND version = 87;
