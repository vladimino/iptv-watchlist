-- Schema v59: the Discovery acknowledgement and the Watchlist watermark of ADR 0232 (Accepted, AIR-697).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO after 0058, and it does not set capture.
-- It follows a complete version 58 and refuses anything else before it creates an object. The version becomes 59 and never
-- goes down. If another change takes 59 first, this file is renumbered at merge.
-- No row is written here. The watermark and the move to capture are one later Watchlist batch.
-- The acknowledgement does not reference watchlist_snapshot: ordinary retention may delete that header, and the receipt stays.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 58)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_discovery_wake')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_effect' AND sql LIKE '%discovery_handoff%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'watchlist_discovery_ack', 'watchlist_discovery_ack_forward', 'watchlist_discovery_ack_no_delete', 'watchlist_discovery_ack_due',
  'watchlist_effect_handoff',
  'watchlist_discovery_watermark', 'watchlist_discovery_watermark_forward', 'watchlist_discovery_watermark_no_delete'
 ))
);

CREATE TABLE watchlist_discovery_ack (
 snapshot_id TEXT NOT NULL CHECK (length(snapshot_id) BETWEEN 1 AND 80),
 kind TEXT NOT NULL CHECK (kind IN ('added', 'removed')),
 lid TEXT NOT NULL CHECK (length(lid) BETWEEN 1 AND 100),
 watchlist_version INTEGER NOT NULL CHECK (watchlist_version >= 1),
 slot_key TEXT NOT NULL CHECK (length(slot_key) BETWEEN 1 AND 40),
 committed_at TEXT NOT NULL CHECK (length(committed_at) = 24),
 closed_at TEXT CHECK (closed_at IS NULL OR length(closed_at) = 24),
 slot_status TEXT NOT NULL CHECK (length(slot_status) BETWEEN 1 AND 40),
 identity TEXT CHECK (identity IS NULL OR length(identity) BETWEEN 1 AND 80),
 programme_generation TEXT NOT NULL CHECK (length(programme_generation) BETWEEN 1 AND 80),
 state TEXT NOT NULL CHECK (state IN ('pending', 'settled', 'cancelled', 'failed')),
 due_at TEXT CHECK (due_at IS NULL OR length(due_at) = 24),
 reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 60),
 breach TEXT CHECK (breach IS NULL OR length(breach) BETWEEN 1 AND 60),
 metadata_state TEXT CHECK (metadata_state IS NULL OR metadata_state IN ('unknown', 'ready', 'absent', 'breach')),
 serving_state TEXT CHECK (serving_state IS NULL OR serving_state IN ('unknown', 'ready', 'absent', 'breach')),
 revision INTEGER NOT NULL CHECK (revision >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 PRIMARY KEY (snapshot_id, kind, lid),
 CHECK (state NOT IN ('failed', 'cancelled') OR reason IS NOT NULL),
 CHECK (state <> 'pending' OR due_at IS NOT NULL),
 CHECK (CASE WHEN state <> 'settled' THEN 1 WHEN identity IS NOT NULL AND closed_at IS NOT NULL AND slot_status = 'finished' AND metadata_state = 'ready' AND (serving_state = 'ready' OR serving_state = 'absent') THEN 1 ELSE 0 END)
) STRICT;

CREATE INDEX watchlist_discovery_ack_due ON watchlist_discovery_ack (state, due_at);

CREATE INDEX watchlist_effect_handoff ON watchlist_effect (status) WHERE effect = 'discovery_handoff';

CREATE TRIGGER watchlist_discovery_ack_forward
BEFORE UPDATE ON watchlist_discovery_ack
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_ack_regress')
 WHERE NEW.snapshot_id <> OLD.snapshot_id
    OR NEW.kind <> OLD.kind
    OR NEW.lid <> OLD.lid
    OR NEW.watchlist_version <> OLD.watchlist_version
    OR NEW.slot_key <> OLD.slot_key
    OR NEW.committed_at <> OLD.committed_at
    OR NOT (NEW.closed_at IS OLD.closed_at OR (OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL))
    OR (OLD.closed_at IS NOT NULL AND NEW.slot_status <> OLD.slot_status)
    OR (OLD.identity IS NOT NULL AND NEW.identity IS NOT OLD.identity)
    OR NEW.identity IS NULL AND OLD.identity IS NOT NULL
    OR NEW.revision <> OLD.revision + 1
    OR OLD.state <> 'pending'
    OR (NEW.state = 'pending' AND NEW.due_at IS NULL)
    OR (NEW.state <> 'pending' AND (NEW.programme_generation <> OLD.programme_generation OR (NEW.state = 'failed' AND NEW.reason IS NULL)));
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
    OR NEW.version > (SELECT version FROM watchlist_current WHERE id = 1)
    OR NOT EXISTS (
     SELECT 1 FROM watchlist_snapshot s
     JOIN watchlist_effect e ON e.snapshot_id = s.snapshot_id AND e.effect = 'discovery_handoff' AND e.status = 'done' AND e.receipt IS NOT NULL
     WHERE s.version = NEW.version
       AND NOT EXISTS (
        SELECT 1 FROM watchlist_change c
        WHERE c.snapshot_id = s.snapshot_id
          AND NOT EXISTS (
           SELECT 1 FROM watchlist_discovery_ack a
           WHERE a.snapshot_id = c.snapshot_id AND a.kind = c.kind AND a.lid = c.lid AND a.watchlist_version = s.version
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
