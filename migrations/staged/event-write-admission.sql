-- STAGED, UNNUMBERED, NOT APPLIED (AIR-720 review P1.3a). The TEMPORARY Events WRITE-ADMISSION control of the C2 window (ADR 0240 decision 8), kept apart from the routing marker.
-- It reserves NO number and writes NO schema_contract row: a numbered migration enters the chain only through the schema delivery gate, with the owner's exact apply approval.
--
-- What it is NOT: a third authority state. `event_authority` keeps its two modes (`r2`, `d1`) and the reader routing is untouched, so the legacy feed keeps serving while writes are closed.
-- What it is: ONE row, `closed` 0/1, reversible. While `closed=1`:
--   - every D1 Event write batch (the shared publisher, its staging, every legacy-fenced D1 batch) aborts WHOLE at commit, atomically with the batch (the same fence statement; no precheck window);
--   - the legacy R2 precheck (`guardLegacyEventWrite`) refuses before the put;
--   - the history import's archive admission and its manifest/pass/exception writes stay ALLOWED (they are the final pass the closure exists for) and are fenced on the marker as before.
-- The IN-FLIGHT REGISTRY closes the one gap an admission flag cannot: a legacy R2 put that passed its precheck BEFORE the closure. Every legacy Event effect registers a token atomically with an
-- open-admission check (an INSERT ... SELECT guarded by `closed=0`, asserted in the same batch), runs, and releases the token only after the effect is KNOWN settled. A closed admission refuses further
-- registrations; the drain proof is "closed and zero unresolved tokens". A token left by a crashed writer or an effect of unknown outcome is NEVER released by a timer: it stays and stops the switch until the owner disposes it.
-- Reads never consult either table. Absent table = no control (the code probes it per write); the C2 preflight requires it to be installed and `closed=0` before the window.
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
