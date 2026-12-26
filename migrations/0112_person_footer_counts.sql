-- Schema v112: the trigger-maintained Person counts of the status footer (AIR-1184, ADR 0309, Accepted).
-- Number 0112 assigned by the Product Owner on 26 Dec 2026. Not an apply GO; not applied.
-- NEVER applied by a deploy. It is applied as one file under its own owner GO (docs/runbooks/person-footer-counts-apply.md).
-- It follows a complete version 111 and refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which
-- the id check rejects, unless the contract is exactly version 111, the no-downgrade trigger, the five source tables and the index the view names exist and
-- no object with the prefix person_footer exists. The version becomes 112 and never goes back.
-- Between the guard and the version step the statements are migrations/staged/person-footer-counts.sql unchanged. It backfills nothing.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 111)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('person', 'person_enrichment_state', 'person_search_sort', 'person_search_term', 'person_portrait_source')) = 5
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'person_search_term_by_person')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE substr(name, 1, 13) = 'person_footer')
);

CREATE VIEW person_footer_flags_now AS
SELECT person_id,
 listed,
 listed AND ru AS ru_name,
 listed AND portrait AS portrait,
 listed AND name_queue AS name_queue,
 listed AND portrait_queue AS portrait_queue,
 listed AND (name_queue OR portrait_queue) AS queued,
 listed AND deferred AS deferred,
 listed AND NOT ru AND answered AND NOT name_open AND NOT ai_awaited AS no_source,
 listed AND attention AS attention
FROM (SELECT p.id AS person_id,
 EXISTS (SELECT 1 FROM person_search_sort o WHERE o.person_id = p.id) AS listed,
 EXISTS (SELECT 1 FROM person_search_term t INDEXED BY person_search_term_by_person WHERE t.person_id = p.id AND t.kind = 'name' AND t.name_id = 0 AND (t.src_mask & 1) = 1) AS ru,
 EXISTS (SELECT 1 FROM person_portrait_source i WHERE i.person_id = p.id AND i.status = 'present') AS portrait,
 EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part = 'name' AND s.status IN ('due', 'deferred_repair')) AS name_queue,
 EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part = 'portrait' AND s.status IN ('due', 'deferred_repair')) AS portrait_queue,
 EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part <> 'person' AND (s.status = 'deferred_repair' OR (s.status = 'due' AND s.retry_at IS NOT NULL AND (s.reason IS NOT 'upstream_cooldown' OR s.transport_streak > 0)))) AS deferred,
 EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part = 'name' AND s.status IN ('complete', 'complete_with_gaps')) AS answered,
 (EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part = 'person' AND s.cohort = 'history')
  AND NOT EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part = 'name' AND s.source = 'ai' AND s.status IN ('complete', 'complete_with_gaps', 'not_applicable'))) AS ai_awaited,
 EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part = 'name' AND s.status IN ('due', 'deferred_repair', 'needs_attention')) AS name_open,
 EXISTS (SELECT 1 FROM person_enrichment_state s WHERE s.person_id = p.id AND s.part <> 'person' AND s.status = 'needs_attention') AS attention
 FROM person p);

CREATE TABLE person_footer_flags (
 person_id TEXT PRIMARY KEY,
 listed INTEGER NOT NULL CHECK (listed IN (0, 1)),
 ru_name INTEGER NOT NULL CHECK (ru_name IN (0, 1)),
 portrait INTEGER NOT NULL CHECK (portrait IN (0, 1)),
 name_queue INTEGER NOT NULL CHECK (name_queue IN (0, 1)),
 portrait_queue INTEGER NOT NULL CHECK (portrait_queue IN (0, 1)),
 queued INTEGER NOT NULL CHECK (queued IN (0, 1)),
 deferred INTEGER NOT NULL CHECK (deferred IN (0, 1)),
 no_source INTEGER NOT NULL CHECK (no_source IN (0, 1)),
 attention INTEGER NOT NULL CHECK (attention IN (0, 1))
) STRICT, WITHOUT ROWID;

CREATE TABLE person_footer_totals (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 listed INTEGER NOT NULL DEFAULT 0,
 ru_name INTEGER NOT NULL DEFAULT 0,
 portrait INTEGER NOT NULL DEFAULT 0,
 name_queue INTEGER NOT NULL DEFAULT 0,
 portrait_queue INTEGER NOT NULL DEFAULT 0,
 queued INTEGER NOT NULL DEFAULT 0,
 deferred INTEGER NOT NULL DEFAULT 0,
 no_source INTEGER NOT NULL DEFAULT 0,
 attention INTEGER NOT NULL DEFAULT 0,
 ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
 cursor TEXT NOT NULL DEFAULT ''
) STRICT;
INSERT INTO person_footer_totals (id) VALUES (1);

CREATE TRIGGER person_footer_totals_insert AFTER INSERT ON person_footer_flags
BEGIN
 UPDATE person_footer_totals SET listed = listed + NEW.listed, ru_name = ru_name + NEW.ru_name, portrait = portrait + NEW.portrait, name_queue = name_queue + NEW.name_queue, portrait_queue = portrait_queue + NEW.portrait_queue, queued = queued + NEW.queued, deferred = deferred + NEW.deferred, no_source = no_source + NEW.no_source, attention = attention + NEW.attention WHERE id = 1;
END;
CREATE TRIGGER person_footer_totals_update AFTER UPDATE ON person_footer_flags
BEGIN
 UPDATE person_footer_totals SET listed = listed + NEW.listed - OLD.listed, ru_name = ru_name + NEW.ru_name - OLD.ru_name, portrait = portrait + NEW.portrait - OLD.portrait, name_queue = name_queue + NEW.name_queue - OLD.name_queue, portrait_queue = portrait_queue + NEW.portrait_queue - OLD.portrait_queue, queued = queued + NEW.queued - OLD.queued, deferred = deferred + NEW.deferred - OLD.deferred, no_source = no_source + NEW.no_source - OLD.no_source, attention = attention + NEW.attention - OLD.attention WHERE id = 1;
END;
CREATE TRIGGER person_footer_totals_delete AFTER DELETE ON person_footer_flags
BEGIN
 UPDATE person_footer_totals SET listed = listed - OLD.listed, ru_name = ru_name - OLD.ru_name, portrait = portrait - OLD.portrait, name_queue = name_queue - OLD.name_queue, portrait_queue = portrait_queue - OLD.portrait_queue, queued = queued - OLD.queued, deferred = deferred - OLD.deferred, no_source = no_source - OLD.no_source, attention = attention - OLD.attention WHERE id = 1;
END;

-- Enrichment work: an update recomputes only when it can move a flag (revision, clock and receipt writes do not).
CREATE TRIGGER person_footer_state_insert AFTER INSERT ON person_enrichment_state
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = NEW.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;
CREATE TRIGGER person_footer_state_update AFTER UPDATE OF status, retry_at, reason, transport_streak, cohort ON person_enrichment_state
WHEN (NEW.part <> 'person' AND (OLD.status IS NOT NEW.status OR (OLD.retry_at IS NULL) IS NOT (NEW.retry_at IS NULL)
  OR (OLD.reason IS 'upstream_cooldown') IS NOT (NEW.reason IS 'upstream_cooldown') OR (OLD.transport_streak > 0) IS NOT (NEW.transport_streak > 0)))
 OR (NEW.part = 'person' AND OLD.cohort IS NOT NEW.cohort)
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = NEW.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;
CREATE TRIGGER person_footer_state_delete AFTER DELETE ON person_enrichment_state
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = OLD.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;

-- The canonical Person and its Russian name, from the search index the name writers keep in their own batch.
CREATE TRIGGER person_footer_sort_insert AFTER INSERT ON person_search_sort
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = NEW.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;
CREATE TRIGGER person_footer_sort_delete AFTER DELETE ON person_search_sort
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = OLD.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;
CREATE TRIGGER person_footer_term_insert AFTER INSERT ON person_search_term
WHEN NEW.kind = 'name' AND NEW.name_id = 0
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = NEW.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;
CREATE TRIGGER person_footer_term_delete AFTER DELETE ON person_search_term
WHEN OLD.kind = 'name' AND OLD.name_id = 0
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = OLD.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;

-- Portraits, including the move of the rows to the survivor of a merge or out of a split.
CREATE TRIGGER person_footer_portrait_insert AFTER INSERT ON person_portrait_source
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = NEW.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;
CREATE TRIGGER person_footer_portrait_update AFTER UPDATE OF person_id, status ON person_portrait_source
WHEN OLD.person_id IS NOT NEW.person_id OR OLD.status IS NOT NEW.status
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = OLD.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = NEW.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;
CREATE TRIGGER person_footer_portrait_delete AFTER DELETE ON person_portrait_source
BEGIN
 INSERT INTO person_footer_flags (person_id,listed,ru_name,portrait,name_queue,portrait_queue,queued,deferred,no_source,attention)
 SELECT v.person_id,v.listed,v.ru_name,v.portrait,v.name_queue,v.portrait_queue,v.queued,v.deferred,v.no_source,v.attention FROM person_footer_flags_now v
 WHERE v.person_id = OLD.person_id
  AND (v.listed = 1 OR EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id))
  AND NOT EXISTS (SELECT 1 FROM person_footer_flags f WHERE f.person_id = v.person_id AND f.listed=v.listed AND f.ru_name=v.ru_name AND f.portrait=v.portrait AND f.name_queue=v.name_queue AND f.portrait_queue=v.portrait_queue AND f.queued=v.queued AND f.deferred=v.deferred AND f.no_source=v.no_source AND f.attention=v.attention)
 ON CONFLICT (person_id) DO UPDATE SET listed=excluded.listed, ru_name=excluded.ru_name, portrait=excluded.portrait, name_queue=excluded.name_queue, portrait_queue=excluded.portrait_queue, queued=excluded.queued, deferred=excluded.deferred, no_source=excluded.no_source, attention=excluded.attention;
END;

UPDATE schema_contract
SET version = 112,
    note = 'Schema v112: person_footer view, tables and triggers (AIR-1184). Follows a complete version 111.'
WHERE id = 1 AND version = 111;
