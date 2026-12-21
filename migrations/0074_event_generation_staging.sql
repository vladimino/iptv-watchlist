-- Schema v74 (the owner-assigned number 0074, AIR-720): the exceptional sealed-generation staging of an Event above the inline bound (ADR 0240 decision 7).
-- This file is the staged carrier migrations/staged/event-generation-staging.sql fdb8517f3bf2ad8ef2e975bc63af614f384ada72 VERBATIM (section below), behind ONE exact predecessor guard
-- and followed by ONE monotonic schema_contract bump 73 -> 74. No carrier statement is rewritten. It is prepared in the exact apply package; it is NOT applied:
-- the apply is a separate owner-approved operation (docs/runbooks/events-staging-apply.md), and a deploy never applies a migration.
-- It follows a complete version 73 and refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check
-- rejects, and so aborts the file (the carrier's own looser guard, version >= 59, follows it and is redundant here). The version becomes 74 and never goes down.
-- Inert: every table is created EMPTY, no row is read or written, the five 0059 tables keep their columns. The shared publisher uses the staging only when it is installed and an
-- Event exceeds the inline bound; below the bound no stage row is ever written.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 73)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('event_record', 'event_ref', 'event_source', 'event_legacy_key', 'event_assert')) = 5
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('event_stage', 'event_stage_open_by_age', 'event_stage_claimed_by_age', 'event_stage_insert_guard', 'event_stage_update_guard', 'event_stage_no_delete', 'event_ref_stage_count', 'event_source_stage_count', 'event_record_stage_seal'))
);

-- ==== carrier migrations/staged/event-generation-staging.sql fdb8517f3bf2ad8ef2e975bc63af614f384ada72 (AIR-720, ADR 0240 decision 7) ====
-- STAGED, UNNUMBERED, INERT (AIR-720, ADR 0240 decision 7, review P1.4). The sealed generation staging of an Event above the inline bound.
-- Owner-assigned admission number: 0074 (the next free number after the applied 0073); it is written into the numbered file only at admission,
-- in the exact owner-approved apply operation (schema delivery gate, docs/process/agent-workflow.md). This file is NOT part of the active chain:
-- every reader of `migrations/NNNN_*.sql` reads only the top-level directory. Nothing here is applied by a deploy.
-- It follows a complete 0059 Event schema and refuses anything else before it creates an object (the first statement inserts a schema_contract
-- row with id 0, which the id check rejects). It does NOT change the schema version here: the numbered admission file does that.
--
-- What it adds (all additive; the five 0059 tables keep their columns):
--   event_stage   one row per (event_id, gen): the set opened for a frozen admission body. `expected_refs` and `expected_sources` never change; the
--                 appended counters move by trigger only on real child inserts; state open -> sealed (by the parent's insertion, atomically) or
--                 open -> claimed (the reaper). A sealed or claimed set is terminal.
--   Children (event_ref, event_source) of a staged generation are appended BEFORE their parent, only while an OPEN set exists; a reader sees a
--   child only through a parent with the same gen, so an unsealed set is invisible and is not a published Event.
-- The five 0059 insert/delete guards are re-created under the same names with one more admitted case (an open stage set) and one controlled delete
-- (a CLAIMED, unpublished generation, removed by the reaper in bounded ranges).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version >= 59)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('event_record', 'event_ref', 'event_source', 'event_legacy_key', 'event_assert')) = 5
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('event_stage', 'event_stage_open_by_age', 'event_stage_claimed_by_age', 'event_stage_insert_guard', 'event_stage_update_guard', 'event_stage_no_delete', 'event_ref_stage_count', 'event_source_stage_count', 'event_record_stage_seal'))
);

CREATE TABLE event_stage (
 event_id TEXT NOT NULL,
 gen TEXT NOT NULL CHECK (length(gen) = 64 AND gen NOT GLOB '*[^0-9a-f]*'),
 expected_refs INTEGER NOT NULL CHECK (expected_refs >= 0),
 expected_sources INTEGER NOT NULL CHECK (expected_sources >= 0),
 refs_appended INTEGER NOT NULL DEFAULT 0 CHECK (refs_appended >= 0),
 sources_appended INTEGER NOT NULL DEFAULT 0 CHECK (sources_appended >= 0),
 state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'sealed', 'claimed')),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 -- The last durable progress (every real child insert moves it): the reaper tells a LIVE slow attempt from an ABANDONED one by this, never by the creation time.
 touched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
 -- The INCARNATION of the set: a never-reused random token chosen by the writer that opens it. Every append batch asserts it (and the position below) at commit, so a delayed
 -- writer of a reaped incarnation can never append into a reopened set of the same (event_id, gen).
 attempt TEXT NOT NULL CHECK (length(attempt) = 32 AND attempt NOT GLOB '*[^0-9a-f]*'),
 -- The LAST appended key per child family: the position witness. The counter and the key move together, only by the child insert triggers (the update guard below).
 last_ref_role TEXT,
 last_ref_ord INTEGER,
 last_source_kind TEXT,
 last_source_ord INTEGER,
 PRIMARY KEY (event_id, gen)
) STRICT, WITHOUT ROWID;

-- The reaper's index: the least recently progressed (open) set first.
CREATE INDEX event_stage_open_by_age ON event_stage (touched_at, event_id, gen) WHERE state = 'open';
-- The reaper's second candidate set: a claimed set whose children are still being removed.
CREATE INDEX event_stage_claimed_by_age ON event_stage (touched_at, event_id, gen) WHERE state = 'claimed';

-- Opening a set. An existing Event of that id with ANOTHER gen is a conflict and nothing is staged; the same gen already visible, or the same set
-- already opened (identical expectations), is a replay (ignored, also after sealing); the same key with other expectations is a conflict.
CREATE TRIGGER event_stage_insert_guard
BEFORE INSERT ON event_stage
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_stage_state') WHERE NEW.state <> 'open' OR NEW.refs_appended <> 0 OR NEW.sources_appended <> 0
  OR NEW.last_ref_role IS NOT NULL OR NEW.last_ref_ord IS NOT NULL OR NEW.last_source_kind IS NOT NULL OR NEW.last_source_ord IS NOT NULL;
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen);
 SELECT RAISE(ABORT, 'event_identity_conflict') WHERE EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id);
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen AND s.expected_refs = NEW.expected_refs AND s.expected_sources = NEW.expected_sources AND s.state <> 'claimed');
 SELECT RAISE(ABORT, 'event_stage_conflict') WHERE EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen);
END;

-- The set row moves only in four shapes: a REF step (refs_appended + 1 and last_ref_* naming an EXISTING child strictly after the previous last key), a SOURCE step (the same for sources), a
-- SEAL (needs the parent of this gen, whose declared counts equal the set's counters and expectations) and a CLAIM. Identity, expectations, creation time and the incarnation never change;
-- a direct counter bump, a jump of more than one, a key that names no child, a key that does not advance and a seal without its parent are all refused, so the counters are a progress witness
-- only a real, ordered child append can move (the finalization acknowledges on them without rereading the children). A sealed or claimed set never moves again.
CREATE TRIGGER event_stage_update_guard
BEFORE UPDATE ON event_stage
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_stage_immutable') WHERE NEW.event_id IS NOT OLD.event_id OR NEW.gen IS NOT OLD.gen OR NEW.expected_refs IS NOT OLD.expected_refs
  OR NEW.expected_sources IS NOT OLD.expected_sources OR NEW.created_at IS NOT OLD.created_at OR NEW.attempt IS NOT OLD.attempt;
 SELECT RAISE(ABORT, 'event_stage_closed') WHERE OLD.state <> 'open';
 SELECT RAISE(ABORT, 'event_stage_counter') WHERE NOT (
  -- a ref step
  (NEW.state = 'open' AND NEW.refs_appended = OLD.refs_appended + 1 AND NEW.refs_appended <= OLD.expected_refs AND NEW.sources_appended = OLD.sources_appended
   AND NEW.last_source_kind IS OLD.last_source_kind AND NEW.last_source_ord IS OLD.last_source_ord
   AND EXISTS (SELECT 1 FROM event_ref r WHERE r.event_id = OLD.event_id AND r.gen = OLD.gen AND r.role = NEW.last_ref_role AND r.ord = NEW.last_ref_ord)
   AND (OLD.last_ref_role IS NULL OR (NEW.last_ref_role, NEW.last_ref_ord) > (OLD.last_ref_role, OLD.last_ref_ord)))
  -- a source step
  OR (NEW.state = 'open' AND NEW.sources_appended = OLD.sources_appended + 1 AND NEW.sources_appended <= OLD.expected_sources AND NEW.refs_appended = OLD.refs_appended
   AND NEW.last_ref_role IS OLD.last_ref_role AND NEW.last_ref_ord IS OLD.last_ref_ord
   AND EXISTS (SELECT 1 FROM event_source c WHERE c.event_id = OLD.event_id AND c.gen = OLD.gen AND c.kind = NEW.last_source_kind AND c.ord = NEW.last_source_ord)
   AND (OLD.last_source_kind IS NULL OR (NEW.last_source_kind, NEW.last_source_ord) > (OLD.last_source_kind, OLD.last_source_ord)))
  -- the seal: bound to the exact parent of this generation and its declared counts
  OR (NEW.state = 'sealed' AND NEW.refs_appended = OLD.refs_appended AND NEW.sources_appended = OLD.sources_appended
   AND NEW.last_ref_role IS OLD.last_ref_role AND NEW.last_ref_ord IS OLD.last_ref_ord AND NEW.last_source_kind IS OLD.last_source_kind AND NEW.last_source_ord IS OLD.last_source_ord
   AND OLD.refs_appended = OLD.expected_refs AND OLD.sources_appended = OLD.expected_sources
   AND EXISTS (SELECT 1 FROM event_record e WHERE e.id = OLD.event_id AND e.gen = OLD.gen AND e.child_count = OLD.expected_refs AND e.source_count = OLD.expected_sources))
  -- the claim
  OR (NEW.state = 'claimed' AND NEW.refs_appended = OLD.refs_appended AND NEW.sources_appended = OLD.sources_appended
   AND NEW.last_ref_role IS OLD.last_ref_role AND NEW.last_ref_ord IS OLD.last_ref_ord AND NEW.last_source_kind IS OLD.last_source_kind AND NEW.last_source_ord IS OLD.last_source_ord)
 );
END;

-- A set row is removed only after its claim, and only when no child of that generation remains (the reaper deletes the children first, in bounded ranges).
CREATE TRIGGER event_stage_no_delete
BEFORE DELETE ON event_stage
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_stage_no_delete') WHERE OLD.state <> 'claimed'
  OR EXISTS (SELECT 1 FROM event_ref r WHERE r.event_id = OLD.event_id AND r.gen = OLD.gen)
  OR EXISTS (SELECT 1 FROM event_source s WHERE s.event_id = OLD.event_id AND s.gen = OLD.gen);
END;

-- The parent. A parent whose generation has an OPEN set is admitted only when the set is complete and its counts are the set's expectations; a
-- CLAIMED set fences a late finalization. The parent's insertion seals the open set in the SAME statement batch (the trigger below), so no child can
-- be appended afterwards. The 0059 rules (replay, conflict, seq, rev) are kept verbatim.
DROP TRIGGER event_record_insert_guard;
CREATE TRIGGER event_record_insert_guard
BEFORE INSERT ON event_record
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_record WHERE id = NEW.id AND (gen = NEW.gen OR rev_digest = NEW.gen));
 SELECT RAISE(ABORT, 'event_identity_conflict') WHERE EXISTS (SELECT 1 FROM event_record WHERE id = NEW.id);
 SELECT RAISE(ABORT, 'event_record_seq') WHERE NEW.seq IS NULL OR NEW.seq <= coalesce((SELECT max(seq) FROM event_record), 0);
 SELECT RAISE(ABORT, 'event_record_rev') WHERE NEW.rev <> 0;
 SELECT RAISE(ABORT, 'event_stage_closed') WHERE EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = NEW.id AND s.gen = NEW.gen AND s.state = 'claimed');
 SELECT RAISE(ABORT, 'event_stage_incomplete') WHERE EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = NEW.id AND s.gen = NEW.gen AND s.state = 'open'
  AND (s.refs_appended <> s.expected_refs OR s.sources_appended <> s.expected_sources OR s.expected_refs <> NEW.child_count OR s.expected_sources <> NEW.source_count));
END;

CREATE TRIGGER event_record_stage_seal
AFTER INSERT ON event_record
FOR EACH ROW
BEGIN
 UPDATE event_stage SET state = 'sealed' WHERE event_id = NEW.id AND gen = NEW.gen AND state = 'open';
END;

-- Children. A child appends under an existing parent of the same gen (as in 0059) OR under an OPEN set of that gen; an exact replay is ignored
-- (also after sealing), another admission body under the same key is a conflict, a new ordinal beyond the parent's count or the set's expectation is refused.
DROP TRIGGER event_ref_insert_guard;
CREATE TRIGGER event_ref_insert_guard
BEFORE INSERT ON event_ref
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (
  SELECT 1 FROM event_ref c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.role = NEW.role AND c.ord = NEW.ord
   AND c.source_kind = NEW.source_kind AND c.source_ref = NEW.source_ref AND c.title IS NEW.title AND c.year IS NEW.year AND c.tmdb IS NEW.tmdb
   AND c.previous_rating IS NEW.previous_rating
   -- Once the parent is visible a legitimate fill-once revision may have filled the rating columns, so a replay of the ORIGINAL admission ignores them (as in 0059).
   -- BEFORE the parent exists (an OPEN staged set) a replay must be EXACT: a row that differs in any column is a conflict, never accepted on count alone.
   AND (EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen)
    OR (c.rating IS NEW.rating AND c.rating_observed_at IS NEW.rating_observed_at AND c.explained_by IS NEW.explained_by AND c.film_id IS NEW.film_id))
 );
 SELECT RAISE(ABORT, 'event_ref_conflict') WHERE EXISTS (SELECT 1 FROM event_ref c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.role = NEW.role AND c.ord = NEW.ord);
 SELECT RAISE(ABORT, 'event_ref_orphan') WHERE NOT EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen)
  AND NOT EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen AND s.state = 'open');
 SELECT RAISE(ABORT, 'event_ref_sealed') WHERE EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen)
  AND (SELECT count(*) FROM event_ref c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen) >= (SELECT child_count FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen);
 SELECT RAISE(ABORT, 'event_ref_sealed') WHERE NOT EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen)
  AND (SELECT s.refs_appended FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen AND s.state = 'open') >= (SELECT s.expected_refs FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen AND s.state = 'open');
END;

-- The counter moves by trigger only on a REAL insert (a replay is ignored before the row exists, so it never reaches AFTER INSERT).
CREATE TRIGGER event_ref_stage_count
AFTER INSERT ON event_ref
FOR EACH ROW
BEGIN
 UPDATE event_stage SET refs_appended = refs_appended + 1, last_ref_role = NEW.role, last_ref_ord = NEW.ord, touched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE event_id = NEW.event_id AND gen = NEW.gen AND state = 'open';
END;

DROP TRIGGER event_source_insert_guard;
CREATE TRIGGER event_source_insert_guard
BEFORE INSERT ON event_source
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_source c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.kind = NEW.kind AND c.ord = NEW.ord AND c.ref = NEW.ref);
 SELECT RAISE(ABORT, 'event_source_conflict') WHERE EXISTS (SELECT 1 FROM event_source c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.kind = NEW.kind AND c.ord = NEW.ord);
 SELECT RAISE(ABORT, 'event_source_orphan') WHERE NOT EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen)
  AND NOT EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen AND s.state = 'open');
 SELECT RAISE(ABORT, 'event_source_sealed') WHERE EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen)
  AND (SELECT count(*) FROM event_source c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen) >= (SELECT source_count FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen);
 SELECT RAISE(ABORT, 'event_source_sealed') WHERE NOT EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen)
  AND (SELECT s.sources_appended FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen AND s.state = 'open') >= (SELECT s.expected_sources FROM event_stage s WHERE s.event_id = NEW.event_id AND s.gen = NEW.gen AND s.state = 'open');
END;

CREATE TRIGGER event_source_stage_count
AFTER INSERT ON event_source
FOR EACH ROW
BEGIN
 UPDATE event_stage SET sources_appended = sources_appended + 1, last_source_kind = NEW.kind, last_source_ord = NEW.ord, touched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE event_id = NEW.event_id AND gen = NEW.gen AND state = 'open';
END;

-- A child is deleted only for a CLAIMED, never-published generation (no parent carries that gen): the reaper's bounded range delete. A published child
-- is never deleted.
DROP TRIGGER event_ref_no_delete;
CREATE TRIGGER event_ref_no_delete
BEFORE DELETE ON event_ref
BEGIN
 SELECT RAISE(ABORT, 'event_ref_no_delete') WHERE NOT EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = OLD.event_id AND s.gen = OLD.gen AND s.state = 'claimed')
  OR EXISTS (SELECT 1 FROM event_record e WHERE e.id = OLD.event_id AND e.gen = OLD.gen);
END;

DROP TRIGGER event_source_no_delete;
CREATE TRIGGER event_source_no_delete
BEFORE DELETE ON event_source
BEGIN
 SELECT RAISE(ABORT, 'event_source_no_delete') WHERE NOT EXISTS (SELECT 1 FROM event_stage s WHERE s.event_id = OLD.event_id AND s.gen = OLD.gen AND s.state = 'claimed')
  OR EXISTS (SELECT 1 FROM event_record e WHERE e.id = OLD.event_id AND e.gen = OLD.gen);
END;

UPDATE schema_contract
SET version = 74,
    note = 'Schema v74: event_stage sealed-generation staging of an Event above the inline bound (ADR 0240 decision 7); inert, no row written. Version 74 follows a complete version 73.'
WHERE id = 1 AND version = 73;
