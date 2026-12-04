-- Schema v61: the inert carriers of a Catalog Enrichment episode (ADR 0233, Accepted; AIR-735).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO. It writes no note, no report and no
-- generation. reporting_baseline_gen and last_closed_gen stay NULL, so the admission gate is off. The drain does not
-- call these statements. Nothing here is a backfill and nothing here changes an authority marker.
-- It follows a complete version 60, including the repair outcome, and refuses anything else before it creates
-- an object. The version becomes 61 and never goes down. If another change takes 61 first, this file is renumbered at merge.
-- Identifiers and ISO-8601 UTC times only. Every GLOB pattern is far below the 50-byte D1 limit (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 60)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_outcome' AND sql LIKE '%n_recovered_sources%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_unit_result' AND sql LIKE '%resolved_target%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projection_run' AND sql NOT LIKE '%attempt_gen%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_tick' AND sql NOT LIKE '%emission%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_publication')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_wake')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_ack')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_watermark')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'catalog_enrichment_episode_note', 'catalog_enrichment_episode_report',
  'catalog_enrichment_attempt_gen', 'catalog_enrichment_baseline_once', 'catalog_enrichment_last_closed_forward', 'catalog_enrichment_boundary_forward', 'catalog_enrichment_boundary_revision_forward',
  'catalog_enrichment_episode_note_write_once', 'catalog_enrichment_episode_note_no_update', 'catalog_enrichment_episode_note_no_delete',
  'catalog_enrichment_episode_report_no_update', 'catalog_enrichment_episode_report_no_delete',
  'catalog_enrichment_tick_emission_frozen'
 ))
);

-- Nullable columns on the shared lease table. NULL is the state before the gate. Other projections never read them.
-- attempt_gen advances only in the statement that takes a free catalog_enrichment lease, and only by one.
ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER CHECK (attempt_gen IS NULL OR attempt_gen >= 1);
ALTER TABLE projection_run ADD COLUMN reporting_baseline_gen INTEGER CHECK (reporting_baseline_gen IS NULL OR reporting_baseline_gen >= 0);
ALTER TABLE projection_run ADD COLUMN last_closed_gen INTEGER CHECK (last_closed_gen IS NULL OR last_closed_gen >= 0);
ALTER TABLE projection_run ADD COLUMN boundary_through INTEGER CHECK (boundary_through IS NULL OR boundary_through >= 1);
ALTER TABLE projection_run ADD COLUMN boundary_revision INTEGER CHECK (boundary_revision IS NULL OR boundary_revision >= 1);

-- A generation moves by one only when this statement takes a free lease: none held, or the previous lease_until is already at or before the new started_at.
-- The same lease id after expiry is a new acquisition. The same id while lease_until is still ahead is not.
CREATE TRIGGER catalog_enrichment_attempt_gen
BEFORE UPDATE OF attempt_gen ON projection_run
FOR EACH ROW
WHEN NEW.projection = 'catalog_enrichment' AND NOT (
 NEW.attempt_gen IS OLD.attempt_gen
 OR (
  NEW.lease_id IS NOT NULL
  AND NEW.started_at IS NOT NULL
  AND (OLD.lease_id IS NULL OR (OLD.lease_until IS NOT NULL AND OLD.lease_until <= NEW.started_at))
  AND (
   (OLD.attempt_gen IS NULL AND NEW.attempt_gen = 1)
   OR (OLD.attempt_gen IS NOT NULL AND NEW.attempt_gen = OLD.attempt_gen + 1)
  )
 )
)
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_attempt_gen');
END;

-- The gate writes the baseline once. A later update cannot move it.
CREATE TRIGGER catalog_enrichment_baseline_once
BEFORE UPDATE OF reporting_baseline_gen ON projection_run
FOR EACH ROW
WHEN NEW.projection = 'catalog_enrichment' AND OLD.reporting_baseline_gen IS NOT NULL AND NEW.reporting_baseline_gen IS NOT OLD.reporting_baseline_gen
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_baseline_frozen');
END;

-- Close may jump forward, and never past the generations this lease has actually taken. It may not move backward.
CREATE TRIGGER catalog_enrichment_last_closed_forward
BEFORE UPDATE OF last_closed_gen ON projection_run
FOR EACH ROW
WHEN NEW.projection = 'catalog_enrichment' AND NOT (
 NEW.last_closed_gen IS OLD.last_closed_gen
 OR (
  NEW.last_closed_gen IS NOT NULL
  AND NEW.last_closed_gen <= COALESCE(NEW.attempt_gen, 0)
  AND (
   (OLD.last_closed_gen IS NULL AND NEW.last_closed_gen IS NOT NULL)
   OR (OLD.last_closed_gen IS NOT NULL AND NEW.last_closed_gen > OLD.last_closed_gen)
  )
 )
)
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_last_closed');
END;

-- The confirmed cutoff lives on the run row. A later witness may move it forward. It does not move backward.
CREATE TRIGGER catalog_enrichment_boundary_forward
BEFORE UPDATE OF boundary_through ON projection_run
FOR EACH ROW
WHEN NEW.projection = 'catalog_enrichment_run' AND NOT (
 NEW.boundary_through IS OLD.boundary_through
 OR (OLD.boundary_through IS NULL AND NEW.boundary_through IS NOT NULL)
 OR (OLD.boundary_through IS NOT NULL AND NEW.boundary_through > OLD.boundary_through)
)
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_boundary');
END;

CREATE TRIGGER catalog_enrichment_boundary_revision_forward
BEFORE UPDATE OF boundary_revision ON projection_run
FOR EACH ROW
WHEN NEW.projection = 'catalog_enrichment_run' AND NOT (
 NEW.boundary_revision IS OLD.boundary_revision
 OR (OLD.boundary_revision IS NULL AND NEW.boundary_revision IS NOT NULL)
 OR (OLD.boundary_revision IS NOT NULL AND NEW.boundary_revision > OLD.boundary_revision)
)
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_boundary_revision');
END;

-- One note per generation. A note after the close, a note for a generation that has not been taken, a note while the gate is off, and a second note are ignored.
CREATE TABLE catalog_enrichment_episode_note (
 attempt_gen INTEGER PRIMARY KEY CHECK (attempt_gen >= 1),
 partial INTEGER NOT NULL CHECK (partial IN (0, 1)),
 units INTEGER CHECK (units IS NULL OR units >= 0),
 film_steps INTEGER CHECK (film_steps IS NULL OR film_steps >= 0),
 errors INTEGER CHECK (errors IS NULL OR errors >= 0),
 failed_statements INTEGER CHECK (failed_statements IS NULL OR failed_statements >= 0),
 by_source_json TEXT CHECK (by_source_json IS NULL OR json_valid(by_source_json)),
 written_at TEXT NOT NULL CHECK (length(written_at) = 24)
) STRICT;

CREATE TRIGGER catalog_enrichment_episode_note_write_once
BEFORE INSERT ON catalog_enrichment_episode_note
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE
  (SELECT reporting_baseline_gen FROM projection_run WHERE projection = 'catalog_enrichment') IS NULL
  OR NEW.attempt_gen > COALESCE((SELECT attempt_gen FROM projection_run WHERE projection = 'catalog_enrichment'), 0)
  OR NEW.attempt_gen <= COALESCE((SELECT last_closed_gen FROM projection_run WHERE projection = 'catalog_enrichment'), 0)
  OR EXISTS (SELECT 1 FROM catalog_enrichment_episode_note WHERE attempt_gen = NEW.attempt_gen);
END;

CREATE TRIGGER catalog_enrichment_episode_note_no_update
BEFORE UPDATE ON catalog_enrichment_episode_note
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_episode_note_immutable');
END;

CREATE TRIGGER catalog_enrichment_episode_note_no_delete
BEFORE DELETE ON catalog_enrichment_episode_note
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_episode_note_no_delete');
END;

-- One owed report per id. pub_mode is chosen on the insert and the row never changes.
CREATE TABLE catalog_enrichment_episode_report (
 id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80 AND id NOT GLOB '*[^a-z0-9_-]*'),
 lower_gen INTEGER NOT NULL CHECK (lower_gen >= 1),
 closed_through INTEGER,
 kind TEXT NOT NULL CHECK (kind IN ('transition', 'final')),
 transition TEXT,
 pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2),
 occurred_at TEXT NOT NULL CHECK (length(occurred_at) = 24),
 counts_json TEXT NOT NULL CHECK (json_valid(counts_json)),
 CHECK (CASE
  WHEN kind = 'final' AND transition IS NULL AND closed_through IS NOT NULL AND closed_through >= lower_gen AND id = 'ceep-' || lower_gen || '-final' THEN 1
  WHEN kind = 'transition' AND closed_through IS NULL AND transition = 'sql_warning' AND id = 'ceep-' || lower_gen || '-sql_warning-1' THEN 1
  WHEN kind = 'transition' AND closed_through IS NULL AND transition = 'enrichment_error' AND id = 'ceep-' || lower_gen || '-enrichment_error-1' THEN 1
  ELSE 0
 END)
) STRICT;

CREATE TRIGGER catalog_enrichment_episode_report_no_update
BEFORE UPDATE ON catalog_enrichment_episode_report
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_episode_report_immutable');
END;

CREATE TRIGGER catalog_enrichment_episode_report_no_delete
BEFORE DELETE ON catalog_enrichment_episode_report
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_episode_report_no_delete');
END;

-- NULL is a tick inserted by code that does not know episodes, including a row already stored. member is frozen at insert.
ALTER TABLE catalog_enrichment_tick ADD COLUMN emission TEXT CHECK (emission IS NULL OR emission = 'member');

CREATE TRIGGER catalog_enrichment_tick_emission_frozen
BEFORE UPDATE OF emission ON catalog_enrichment_tick
FOR EACH ROW
WHEN NEW.emission IS NOT OLD.emission
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_tick_emission');
END;

UPDATE schema_contract
SET version = 61,
    note = 'Schema v61: inert Catalog Enrichment episode carriers. No rows, no backfill, gate unset. Follows a complete version 60.'
WHERE id = 1 AND version = 60;
