-- Schema v61: the one Events authority marker `event_authority` and its batch fence `event_authority_cas` (ADR 0240 decision 8, H2 steps 6 and 10; AIR-796).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO (L3). It copies nothing and switches nothing: the only rows it writes are the marker
-- (mode `r2`, generation 0), the fence row and the schema_contract version. At `r2`, and while this file is absent, every Event writer and reader behaves exactly as before
-- (R2 `events/items/`, the 0057 publication index, the merged reader of ADR 0230); the D1 Event publisher and reader of 0059 refuse until the marker says `d1`.
-- It follows a complete version 60 and refuses anything else before it creates an object. The version becomes 61 and never goes down.
-- If another change takes 61 first, this file is renumbered at merge.
--
-- ONE marker for the whole Events domain: no per-type mode, no universal hold, no `closed` state. The quiescence window of decision 8 uses the existing writer, drain and
-- admission controls; the marker is only the single switch that follows the final fenced parity pass.
--   r2  the legacy journal serves and takes every write (also every Event type, the owner-only direct paths and the Event-mutating paths). D1 Event rows (archive rows included) are
--       hidden from every reader and no D1 writer may publish.
--   d1  the D1 Event tables serve and take every write; the legacy journal is never read or written again (no fallback, ADR 0240 decision 8). TERMINAL: a trigger refuses d1 -> r2,
--       deleting the row and a lower generation. After the first live Event under d1 a return to legacy writers would fork the journal.
-- The generation counts the single transition: 0 at `r2` and 1 at `d1`. A row that keeps its mode may not move its generation. The database itself enforces the chain, because a
-- writer that never read the marker cannot be told apart from one that did.
-- event_authority_cas is the batch fence, not a switch (the pattern of started_cas and film_person_cas): a writer's batch carries an UPDATE of its single row whose value is the
-- assertion about the marker; a false assertion violates the named CHECK and rolls the whole batch back. The D1 publisher asserts `d1` at the generation it read; a legacy D1 batch
-- asserts `r2` at its generation, or that this table is still absent (a batch prepared before this file was applied cannot commit after it).
-- Short lowercase codes, ISO-8601 UTC times only. D1 evaluates a LIKE or GLOB pattern of at most 50 bytes, so every CHECK keeps its patterns short (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 60)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('event_record', 'event_ref', 'event_source', 'event_legacy_key', 'event_assert', 'event_publication', 'film_search_term', 'film_search_sort')) = 8
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name LIKE 'event_authority%')
);

CREATE TABLE event_authority (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 mode TEXT NOT NULL CHECK (mode IN ('r2', 'd1')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 -- The time of the `r2 -> d1` switch (the irreversibility boundary). NULL at `r2`.
 switched_at TEXT CHECK (switched_at IS NULL OR (length(switched_at) BETWEEN 20 AND 32 AND substr(switched_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(switched_at, 11, 1) = 'T' AND substr(switched_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(switched_at, -1) = 'Z' AND switched_at NOT GLOB '*[^0-9TZ:.-]*')),
 CHECK ((mode = 'd1') = (switched_at IS NOT NULL)),
 CHECK ((mode = 'r2' AND generation = 0) OR (mode = 'd1' AND generation = 1))
) STRICT;

CREATE TABLE event_authority_cas (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 ok INTEGER NOT NULL,
 CONSTRAINT event_authority_fence CHECK (ok = 1)
) STRICT;

-- d1 is terminal, the generation never goes down and the switch time, once set, never changes.
CREATE TRIGGER event_authority_one_way
BEFORE UPDATE ON event_authority
FOR EACH ROW
WHEN (OLD.mode = 'd1' AND NEW.mode <> 'd1') OR NEW.generation < OLD.generation OR (OLD.switched_at IS NOT NULL AND NEW.switched_at IS NOT OLD.switched_at)
BEGIN
 SELECT RAISE(ABORT, 'event_authority_one_way');
END;

-- The only transition is r2 -> d1, and it raises the generation; a row that keeps its mode may not move its generation.
CREATE TRIGGER event_authority_chain
BEFORE UPDATE ON event_authority
FOR EACH ROW
WHEN (NEW.mode <> OLD.mode AND (NOT (OLD.mode = 'r2' AND NEW.mode = 'd1') OR NEW.generation <= OLD.generation))
 OR (NEW.mode = OLD.mode AND NEW.generation <> OLD.generation)
BEGIN
 SELECT RAISE(ABORT, 'event_authority_chain');
END;

-- The row is never deleted: an absent row at or above this version is a damaged schema, never a legacy one.
CREATE TRIGGER event_authority_keep
BEFORE DELETE ON event_authority
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_authority_keep');
END;

INSERT INTO event_authority (id, mode, generation, switched_at) VALUES (1, 'r2', 0, NULL);
INSERT INTO event_authority_cas (id, ok) VALUES (1, 1);

UPDATE schema_contract
SET version = 61,
    note = 'Schema v61: the Events authority marker event_authority (inserted as r2, generation 0; the only transition is r2 -> d1, terminal) and its batch fence event_authority_cas (ADR 0240). Follows a complete version 60.'
WHERE id = 1 AND version = 60;
