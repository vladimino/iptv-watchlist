-- Schema v59: the Discovery acknowledgement and the Watchlist watermark of ADR 0232 (Accepted, AIR-697).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO after 0058, and it does not set capture.
-- It follows a complete version 58 and refuses anything else before it creates an object. The version becomes 59 and never
-- goes down. If another change takes 59 first, this file is renumbered at merge.
-- No row is written here. The watermark is installed later, in the fenced batch that reads the current Watchlist version.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 58)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_wake')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_effect' AND sql LIKE '%discovery_handoff%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'watchlist_discovery_ack', 'watchlist_discovery_ack_forward', 'watchlist_discovery_ack_no_delete',
  'watchlist_discovery_watermark', 'watchlist_discovery_watermark_forward', 'watchlist_discovery_watermark_no_delete'
 ))
);

CREATE TABLE watchlist_discovery_ack (
 snapshot_id TEXT NOT NULL REFERENCES watchlist_snapshot (snapshot_id),
 kind TEXT NOT NULL CHECK (kind IN ('added', 'removed')),
 lid TEXT NOT NULL CHECK (length(lid) BETWEEN 1 AND 100),
 watchlist_version INTEGER NOT NULL CHECK (watchlist_version >= 1),
 state TEXT NOT NULL CHECK (state IN ('pending', 'settled', 'cancelled', 'failed')),
 due_at TEXT CHECK (due_at IS NULL OR length(due_at) = 24),
 programme_generation TEXT CHECK (programme_generation IS NULL OR length(programme_generation) BETWEEN 1 AND 80),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 PRIMARY KEY (snapshot_id, kind, lid)
) STRICT;

CREATE TRIGGER watchlist_discovery_ack_forward
BEFORE UPDATE ON watchlist_discovery_ack
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_ack_regress')
 WHERE NEW.snapshot_id <> OLD.snapshot_id
    OR NEW.kind <> OLD.kind
    OR NEW.lid <> OLD.lid
    OR NEW.watchlist_version <> OLD.watchlist_version
    OR OLD.state <> 'pending'
    OR NEW.state NOT IN ('settled', 'cancelled', 'failed');
END;

CREATE TRIGGER watchlist_discovery_ack_no_delete
BEFORE DELETE ON watchlist_discovery_ack
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_ack_delete');
END;

CREATE TABLE watchlist_discovery_watermark (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 version INTEGER NOT NULL CHECK (version >= 0),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;

CREATE TRIGGER watchlist_discovery_watermark_forward
BEFORE UPDATE ON watchlist_discovery_watermark
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_watermark_leap')
 WHERE NEW.id <> 1
    OR NEW.version <> OLD.version + 1
    OR EXISTS (
     SELECT 1 FROM watchlist_snapshot s
     WHERE s.version = NEW.version
       AND (
        EXISTS (SELECT 1 FROM watchlist_effect e WHERE e.snapshot_id = s.snapshot_id AND e.effect = 'discovery_handoff' AND e.status <> 'done')
        OR EXISTS (
         SELECT 1 FROM watchlist_change c
         WHERE c.snapshot_id = s.snapshot_id
           AND NOT EXISTS (
            SELECT 1 FROM watchlist_discovery_ack a
            WHERE a.snapshot_id = c.snapshot_id AND a.kind = c.kind AND a.lid = c.lid AND a.watchlist_version = s.version AND a.state <> 'pending'
           )
        )
       )
    );
END;

CREATE TRIGGER watchlist_discovery_watermark_no_delete
BEFORE DELETE ON watchlist_discovery_watermark
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_watermark_delete');
END;

UPDATE schema_contract
SET version = 59,
    note = 'Schema v59: Watchlist Discovery acknowledgement and watermark. Empty until a separate capture contract. Version 59 follows a complete version 58.'
WHERE id = 1 AND version = 58;
