-- Schema v57: the Events publication index (ADR 0230, Accepted, option C with choices 1A and 2A; AIR-714).
-- D1 owns the fact, the order and the time of the first visible publication of a new-mode Event, and the uniqueness of its id.
-- R2 keeps the payload, the stable key and the references. This file does not move, copy or rewrite any existing row.
-- INERT: a deploy does not apply this file. Applying it to production D1 is AIR-719, a separate owner GO. Until it is applied the
-- schema probe proves the feature absent and every writer keeps today's legacy publication. Nothing here is a backfill.
-- It follows a complete version 56 and refuses anything else before it creates an object: the first statement inserts id 0, which
-- CHECK (id = 1) forbids, so the file aborts (a second apply and a missing schema_contract row included). The version becomes 57
-- and never goes down. If another change takes 57 first, this file is renumbered at merge.
-- Identifiers and ISO-8601 UTC times only. Every GLOB pattern is far below the 50-byte D1 limit (see 0021).

-- The refusal inserts id 0, which CHECK (id = 1) always forbids. Accepted is exactly one schema_contract row at version 56, the
-- three carrier tables of ADR 0230 decision 3 without a pub_mode column, the 0056 witness table, the shared no-downgrade trigger,
-- and no object of the new names. These are presence checks, not a claim of full schema integrity.
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 56)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'letterboxd_slot' AND sql NOT LIKE '%pub_mode%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_outcome' AND sql NOT LIKE '%pub_mode%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_tick' AND sql NOT LIKE '%pub_mode%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'identity_evidence_commit_witness')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'event_publication', 'event_publication_by_type', 'event_publication_insert_conflict', 'event_publication_no_update', 'event_publication_no_delete',
  'letterboxd_slot_pub_mode_frozen', 'pub_mode_frozen_producer_outcome', 'catalog_enrichment_tick_pub_mode_frozen'
 ))
);

-- Insert-only. seq is the total order; id is unique so a repeat, a lost reply and a concurrent writer cannot publish a second row.
-- Both times are one sortable form: 24 characters, UTC, millisecond precision (the same text strftime('%Y-%m-%dT%H:%M:%fZ','now')
-- writes). A seconds-only value and a millisecond value of the same second must not sort apart. published_at is computed inside
-- the insert statement from the database clock, never from a caller bind.
CREATE TABLE event_publication (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT NOT NULL UNIQUE CHECK (length(id) BETWEEN 1 AND 120 AND id NOT GLOB '*[^a-zA-Z0-9_.:-]*'),
 type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 40 AND type GLOB '[a-z]*' AND type NOT GLOB '*[^a-z0-9_]*'),
 occurred_at TEXT NOT NULL CHECK (
  length(occurred_at) = 24
  AND substr(occurred_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(occurred_at, 11, 1) = 'T'
  AND substr(occurred_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(occurred_at, 20, 1) = '.'
  AND substr(occurred_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(occurred_at, 24, 1) = 'Z'
 ),
 published_at TEXT NOT NULL CHECK (
  length(published_at) = 24
  AND substr(published_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(published_at, 11, 1) = 'T'
  AND substr(published_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(published_at, 20, 1) = '.'
  AND substr(published_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(published_at, 24, 1) = 'Z'
 ),
 payload_key TEXT NOT NULL CHECK (payload_key GLOB 'events/pub/*.json' AND length(payload_key) BETWEEN 16 AND 180)
) STRICT;

-- The bounded "most recent of this type" read (ADR 0230 decision 5, the watchlist rating enrichment). seq alone is the primary key.
CREATE INDEX event_publication_by_type ON event_publication (type, seq);

-- Fires BEFORE any conflict policy, including while recursive triggers are off (the SQLite default, and D1's). INSERT OR REPLACE
-- would otherwise delete the conflicting row without running the DELETE trigger. An existing id is the first publication: the
-- insert is ignored and the row stays. An explicit seq that is already used is refused.
CREATE TRIGGER event_publication_insert_conflict
BEFORE INSERT ON event_publication
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_publication WHERE id = NEW.id);
 SELECT RAISE(ABORT, 'event_publication_seq_taken') WHERE NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM event_publication WHERE seq = NEW.seq);
END;

CREATE TRIGGER event_publication_no_update
BEFORE UPDATE ON event_publication
BEGIN
 SELECT RAISE(ABORT, 'event_publication_immutable');
END;

CREATE TRIGGER event_publication_no_delete
BEFORE DELETE ON event_publication
BEGIN
 SELECT RAISE(ABORT, 'event_publication_no_delete');
END;

-- Nullable admission mode on the three carriers that rebuild the event from typed columns (ADR 0230 decision 3). NULL is legacy
-- forever; 2 is new-mode. Existing rows stay NULL. The column is frozen after the insert: a later update cannot set or clear it.
ALTER TABLE letterboxd_slot ADD COLUMN pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2);
ALTER TABLE canonical_producer_outcome ADD COLUMN pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2);
ALTER TABLE catalog_enrichment_tick ADD COLUMN pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2);

CREATE TRIGGER letterboxd_slot_pub_mode_frozen
BEFORE UPDATE OF pub_mode ON letterboxd_slot
FOR EACH ROW
WHEN NEW.pub_mode IS NOT OLD.pub_mode
BEGIN
 SELECT RAISE(ABORT, 'letterboxd_slot_pub_mode');
END;

-- The name must not start with `canonical_producer_outcome`: that prefix is the outcome schema probe's object count.
CREATE TRIGGER pub_mode_frozen_producer_outcome
BEFORE UPDATE OF pub_mode ON canonical_producer_outcome
FOR EACH ROW
WHEN NEW.pub_mode IS NOT OLD.pub_mode
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_outcome_pub_mode');
END;

CREATE TRIGGER catalog_enrichment_tick_pub_mode_frozen
BEFORE UPDATE OF pub_mode ON catalog_enrichment_tick
FOR EACH ROW
WHEN NEW.pub_mode IS NOT OLD.pub_mode
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_tick_pub_mode');
END;

UPDATE schema_contract
SET version = 57,
    note = 'Schema v57: additive event_publication index and nullable pub_mode on three carriers. Empty, no backfill. Follows a complete version 56.'
WHERE id = 1 AND version = 56;
