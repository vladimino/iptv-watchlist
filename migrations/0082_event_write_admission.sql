-- Schema v82 (PROVISIONAL NUMBER, AIR-720 E1.2): the Events write-admission carrier (ADR 0240 decision 8).
-- The number 0082 is a candidate only: the owner assigns the number, and this file is not merged before that. It follows a complete version 81.
-- It refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check rejects,
-- unless the contract is exactly version 81, the no-downgrade trigger, event_authority and event_record exist, and none of the four carrier objects exist yet.
-- The version becomes 82 and never goes back. A deploy does not apply it. Applying it opens admission (closed 0), registers no token and rewrites no Event row.
-- The statements below are migrations/staged/event-write-admission.sql with comments removed, byte for byte.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 81)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_authority')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_record')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('event_write_admission', 'event_write_inflight', 'event_write_admission_keep', 'event_write_admission_no_second'))
);

CREATE TABLE IF NOT EXISTS event_write_admission (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  closed INTEGER NOT NULL CHECK (closed IN (0, 1)),
  changed_at TEXT NOT NULL,
  reason TEXT
);
INSERT OR IGNORE INTO event_write_admission (id, closed, changed_at, reason) VALUES (1, 0, '1970-01-01T00:00:00.000Z', 'initial');
CREATE TRIGGER IF NOT EXISTS event_write_admission_keep BEFORE DELETE ON event_write_admission FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'event_write_admission_keep'); END;
CREATE TRIGGER IF NOT EXISTS event_write_admission_no_second BEFORE INSERT ON event_write_admission FOR EACH ROW WHEN EXISTS (SELECT 1 FROM event_write_admission) OR NEW.id <> 1 BEGIN SELECT RAISE(ABORT, 'event_write_admission_no_second'); END;

CREATE TABLE IF NOT EXISTS event_write_inflight (
  token TEXT PRIMARY KEY,
  writer TEXT NOT NULL,
  registered_at TEXT NOT NULL
);

UPDATE schema_contract
SET version = 82,
    note = 'Schema v82: Events write-admission carrier (event_write_admission, event_write_inflight). Admission open, registry empty, no Event row rewritten. Follows a complete version 81.'
WHERE id = 1 AND version = 81;
