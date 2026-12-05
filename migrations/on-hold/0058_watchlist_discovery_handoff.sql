-- Schema v58: the retention-only Discovery handoff of ADR 0232 (Accepted, AIR-697).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO. The inserted mode is off, so a promotion
-- writes no handoff row until a later statement moves the row to capture. Capture is not the wake and not a production GO.
-- It follows a complete version 57 and refuses anything else before it creates an object. The version becomes 58 and never
-- goes down. If another change takes 58 first, this file is renumbered at merge.
-- watchlist_effect is rebuilt because SQLite cannot extend a CHECK. Existing rows are copied. The new effect
-- discovery_handoff is not an ordinary causal effect: the repository excludes it from the drain and from effects_drained.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 57)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_effect' AND sql LIKE '%membership%' AND sql NOT LIKE '%discovery_handoff%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'watchlist_effect_monotonic')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_publication')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('watchlist_discovery_wake', 'watchlist_discovery_wake_forward', 'watchlist_discovery_wake_no_delete'))
);

CREATE TABLE watchlist_effect_v58 (
 snapshot_id TEXT NOT NULL REFERENCES watchlist_snapshot (snapshot_id),
 effect TEXT NOT NULL CHECK (effect IN ('scan_facts', 'retention', 'removal_enqueue', 'membership', 'discovery_handoff')),
 status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
 receipt TEXT CHECK (receipt IS NULL OR length(receipt) <= 200),
 attempts INTEGER NOT NULL CHECK (attempts >= 0),
 done_at TEXT,
 PRIMARY KEY (snapshot_id, effect),
 CHECK ((status = 'done') = (done_at IS NOT NULL))
) STRICT;

INSERT INTO watchlist_effect_v58 (snapshot_id, effect, status, receipt, attempts, done_at)
SELECT snapshot_id, effect, status, receipt, attempts, done_at FROM watchlist_effect;

DROP TABLE watchlist_effect;
ALTER TABLE watchlist_effect_v58 RENAME TO watchlist_effect;

CREATE TRIGGER watchlist_effect_monotonic
BEFORE UPDATE ON watchlist_effect
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_effect_regress')
 WHERE OLD.status = 'done'
    OR NEW.snapshot_id <> OLD.snapshot_id
    OR NEW.effect <> OLD.effect;
END;

CREATE TABLE watchlist_discovery_wake (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 mode TEXT NOT NULL CHECK (mode IN ('off', 'capture')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;

INSERT INTO watchlist_discovery_wake (id, mode, generation, updated_at)
VALUES (1, 'off', 0, '1970-01-01T00:00:00.000Z');

CREATE TRIGGER watchlist_discovery_wake_forward
BEFORE UPDATE ON watchlist_discovery_wake
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_wake_regress')
 WHERE NEW.id <> 1
    OR NEW.generation <> OLD.generation + 1
    OR NOT (OLD.mode = 'off' AND NEW.mode = 'capture');
END;

CREATE TRIGGER watchlist_discovery_wake_no_delete
BEFORE DELETE ON watchlist_discovery_wake
BEGIN
 SELECT RAISE(ABORT, 'watchlist_discovery_wake_delete');
END;

UPDATE schema_contract
SET version = 58,
    note = 'Schema v58: Watchlist Discovery handoff. Mode off until a separate capture statement. Version 58 follows a complete version 57.'
WHERE id = 1 AND version = 57;
