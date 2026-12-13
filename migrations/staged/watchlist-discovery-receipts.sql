-- STAGED, UNNUMBERED, NOT APPLIED (AIR-743). The Discovery handoff, acknowledgement and watermark of ADR 0232 (Accepted, AIR-697) on the
-- actual active chain, with the lid-leading indexes the serving readout (src/watchlist-discovery-serving.js) needs for a liveness read whose work
-- does not grow with other films' history. It reserves NO number and writes NO schema_contract row: under the global D1 schema delivery gate (from
-- migration 0068) it enters the numbered chain only after the owner assigns the next free number and approves the exact apply; the responsible
-- stream then adds the exact predecessor guard and the version raise. A deploy does not apply it, and applying it does not set capture.
--
-- Provenance: the bodies of the held on-hold/0058 and on-hold/0059 files, re-reviewed against version 74 (watchlist_effect was last rebuilt by 0037
-- and has the same shape as at version 57; 0073 adds only an insert fence on watchlist_snapshot). The held files stay frozen history and are not
-- applied. New against them: watchlist_discovery_ack_lid and watchlist_change_lid.
--
-- watchlist_effect is rebuilt because SQLite cannot extend a CHECK. Existing rows are copied. The new effect discovery_handoff is not an ordinary
-- causal effect: the repository excludes it from the drain and from effects_drained. The wake row is inserted `off`; no other row is written.
-- The acknowledgement does not reference watchlist_snapshot: ordinary retention may delete that header, and the receipt stays.

CREATE TABLE watchlist_effect_staged (
 snapshot_id TEXT NOT NULL REFERENCES watchlist_snapshot (snapshot_id),
 effect TEXT NOT NULL CHECK (effect IN ('scan_facts', 'retention', 'removal_enqueue', 'membership', 'discovery_handoff')),
 status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
 receipt TEXT CHECK (receipt IS NULL OR length(receipt) <= 200),
 attempts INTEGER NOT NULL CHECK (attempts >= 0),
 done_at TEXT,
 PRIMARY KEY (snapshot_id, effect),
 CHECK ((status = 'done') = (done_at IS NOT NULL))
) STRICT;

INSERT INTO watchlist_effect_staged (snapshot_id, effect, status, receipt, attempts, done_at)
SELECT snapshot_id, effect, status, receipt, attempts, done_at FROM watchlist_effect;

DROP TABLE watchlist_effect;
ALTER TABLE watchlist_effect_staged RENAME TO watchlist_effect;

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

-- Liveness: "a later receipt of this lid in any state" is one seek to the first entry above the candidate's version.
CREATE INDEX watchlist_discovery_ack_lid ON watchlist_discovery_ack (lid, watchlist_version);

-- Liveness: "a later Watchlist change of this lid" walks only that lid's own changes, then one snapshot key lookup each.
CREATE INDEX watchlist_change_lid ON watchlist_change (lid, snapshot_id);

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
