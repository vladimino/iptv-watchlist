-- STAGED, UNNUMBERED, INERT (AIR-793): the Events history import manifest (ADR 0240 decision 8, H1; follow-up 5).
-- This file is NOT part of the active chain: every reader of `migrations/NNNN_*.sql` (the migration-window operator, `migrationHead()`, the fixtures that build the full chain, every apply path) reads only the top-level
-- directory and never `staged/`. It reserves NO number and writes no `schema_contract` version. Under the global D1 schema delivery gate (docs/process/agent-workflow.md) a new numbered migration cannot enter the chain
-- while earlier ones are unapplied, so it takes the next free number, an exact predecessor guard and the version raise only when the owner schedules the schema apply (AIR-794).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO (the schema apply of AIR-794). It writes no Event, no manifest row, no disposition and no schema_contract
-- row. Nothing reads or writes the new tables in the Worker: `src/event-history-import.js` is an offline import tool, no route, producer, Workflow or
-- reader calls it, and the legacy R2 / event_publication / merged-reader paths behave the same whether or not this file is applied.
-- Four tables, all STRICT, owned by the import tool (ADR 0240 decision 8: "a D1 table owned by the import tool; kept or retired at the freeze by an owner decision"):
--   event_import_pass         one row per listing PASS: a complete forward listing of the whole `events/items/` prefix. A truncated or failed listing is `abandoned`, never `complete`,
--                             so it can neither classify an object as absent nor count as a baseline. The cursor of an open pass makes it resumable across invocations.
--   event_import_manifest     one row per listed object: the listed version (etag, size), the body ACTUALLY read bound to the etag it was read under (read_etag, read_digest,
--                             read_size), what was applied to D1 (applied_etag, applied_digest, applied_gen, mapping_version) and one state. Never deleted. Absence is not a state: a key
--                             that a complete pass did not list is the row whose `last_pass` is below that pass (a range read, reported and never dropped), and a key that reappears
--                             is classified again.
--   event_import_exception    an object the tool refuses to map or to guess (an id above the legacy bound, an unmappable shape, a key that does not carry its body's time, several keys with
--                             different content for one id, a change it cannot classify as lawful, a body above the inline bound). One row per (key, version, code). Exceptions are never silent: an
--                             open one stops the switch.
--   event_import_disposition  an explicit owner decision for exactly one version of one key (`canonical` / `evidence` for a conflict group, `evidence_only` for an exception), with its approval
--                             source. Append-only. The tool never writes one by itself and has no default.
-- It reuses the write-only assertion sink `event_assert` of 0059 (codes `moved`, `witness`, `incomplete`): no second sink. It does not touch event_record, event_ref, event_source,
-- event_legacy_key (the import writes archive rows through the guards of 0059 unchanged), event_authority or any 0057 object.
-- It refuses a database without the Event tables, the authority marker and the publication index before it creates an object, and a partial presence of any new object fails closed. When numbered, the predecessor
-- guard (an exact `schema_contract.version`) is added in front and the version is raised after the last statement.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('film', 'event_record', 'event_ref', 'event_source', 'event_legacy_key', 'event_assert', 'event_authority', 'event_authority_assert', 'event_publication', 'film_prediction_pointer')) = 10
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'event_import_pass', 'event_import_manifest', 'event_import_exception', 'event_import_disposition', 'event_import_manifest_by_pass', 'event_import_manifest_by_event',
  'event_import_manifest_open', 'event_import_exception_open', 'event_import_pass_guard', 'event_import_pass_no_delete', 'event_import_manifest_guard', 'event_import_manifest_no_delete',
  'event_import_exception_guard', 'event_import_exception_no_delete', 'event_import_disposition_no_update', 'event_import_disposition_no_delete'
 ))
);

CREATE TABLE event_import_pass (
 pass_id INTEGER PRIMARY KEY AUTOINCREMENT,
 kind TEXT NOT NULL CHECK (kind IN ('baseline', 'verification', 'final')),
 state TEXT NOT NULL CHECK (state IN ('listing', 'complete', 'abandoned')),
 tool_version TEXT NOT NULL CHECK (length(tool_version) BETWEEN 1 AND 80),
 -- The continuation of an open listing (the page after the last one recorded); NULL before the first page and in every terminal state.
 cursor TEXT CHECK (cursor IS NULL OR length(cursor) BETWEEN 1 AND 4000),
 pages INTEGER NOT NULL DEFAULT 0 CHECK (pages >= 0),
 listed INTEGER NOT NULL DEFAULT 0 CHECK (listed >= 0),
 -- The classification of this pass against the manifest as it stood when each object was listed. Written when the pass completes.
 new_count INTEGER NOT NULL DEFAULT 0 CHECK (new_count >= 0),
 changed_count INTEGER NOT NULL DEFAULT 0 CHECK (changed_count >= 0),
 unchanged_count INTEGER NOT NULL DEFAULT 0 CHECK (unchanged_count >= 0),
 absent_count INTEGER NOT NULL DEFAULT 0 CHECK (absent_count >= 0),
 started_at TEXT NOT NULL CHECK (length(started_at) = 24),
 completed_at TEXT CHECK (completed_at IS NULL OR length(completed_at) = 24),
 CHECK (state <> 'complete' OR (cursor IS NULL AND completed_at IS NOT NULL AND pages >= 1)),
 CHECK (state <> 'listing' OR completed_at IS NULL),
 CHECK (state <> 'abandoned' OR cursor IS NULL)
) STRICT;

CREATE TABLE event_import_manifest (
 legacy_key TEXT PRIMARY KEY CHECK (legacy_key GLOB 'events/items/*.json' AND length(legacy_key) BETWEEN 20 AND 240),
 -- The id the key names (NULL only when the key shape is unparsable, which is an exception row).
 event_id TEXT CHECK (event_id IS NULL OR (length(event_id) BETWEEN 1 AND 160 AND event_id NOT GLOB '*[^a-zA-Z0-9_.:-]*')),
 -- The listed version (the last pass that listed the key).
 etag TEXT NOT NULL CHECK (length(etag) BETWEEN 1 AND 200),
 size INTEGER NOT NULL CHECK (size >= 0),
 uploaded_at TEXT CHECK (uploaded_at IS NULL OR length(uploaded_at) <= 40),
 first_pass INTEGER NOT NULL REFERENCES event_import_pass (pass_id),
 last_pass INTEGER NOT NULL REFERENCES event_import_pass (pass_id),
 state TEXT NOT NULL CHECK (state IN ('listed', 'changed', 'held', 'imported', 'alias', 'evidence', 'exception')),
 -- The body actually read, bound to the etag it was read under (a conditional read, or the etag of the response that returned it).
 read_etag TEXT CHECK (read_etag IS NULL OR length(read_etag) BETWEEN 1 AND 200),
 read_digest TEXT CHECK (read_digest IS NULL OR (length(read_digest) = 64 AND read_digest NOT GLOB '*[^0-9a-f]*')),
 read_size INTEGER CHECK (read_size IS NULL OR read_size >= 0),
 -- What D1 holds for this key. applied_gen is the admission digest of the Event the key names; applied_digest is the digest of the mapped body last applied through it.
 applied_etag TEXT CHECK (applied_etag IS NULL OR length(applied_etag) BETWEEN 1 AND 200),
 applied_digest TEXT CHECK (applied_digest IS NULL OR (length(applied_digest) = 64 AND applied_digest NOT GLOB '*[^0-9a-f]*')),
 applied_gen TEXT CHECK (applied_gen IS NULL OR (length(applied_gen) = 64 AND applied_gen NOT GLOB '*[^0-9a-f]*')),
 mapping_version INTEGER CHECK (mapping_version IS NULL OR mapping_version >= 1),
 CHECK ((read_etag IS NULL) = (read_digest IS NULL) AND (read_etag IS NULL) = (read_size IS NULL)),
 CHECK ((applied_etag IS NULL) = (applied_digest IS NULL) AND (applied_etag IS NULL) = (applied_gen IS NULL) AND (applied_etag IS NULL) = (mapping_version IS NULL)),
 CHECK (state NOT IN ('imported', 'alias') OR (event_id IS NOT NULL AND read_etag IS NOT NULL AND applied_etag IS NOT NULL)),
 CHECK (last_pass >= first_pass)
) STRICT, WITHOUT ROWID;

-- The pass of a listing: the objects a complete pass did not list are the absent ones (a range read by pass, never a scan of Event history).
CREATE INDEX event_import_manifest_by_pass ON event_import_manifest (last_pass);
-- The keys of one id (several keys naming one id are decided as a group).
CREATE INDEX event_import_manifest_by_event ON event_import_manifest (event_id) WHERE event_id IS NOT NULL;
-- The work still owed, by state in key order (the ascending listing order): the pending set is a range read, never a table scan. A plain index, not a partial one: the
-- manifest is one row per legacy object (a corpus of a few thousand), and a partial predicate would not serve a query for one state.
CREATE INDEX event_import_manifest_open ON event_import_manifest (state, legacy_key);

CREATE TABLE event_import_exception (
 exception_id INTEGER PRIMARY KEY AUTOINCREMENT,
 legacy_key TEXT NOT NULL REFERENCES event_import_manifest (legacy_key),
 etag TEXT NOT NULL CHECK (length(etag) BETWEEN 1 AND 200),
 code TEXT NOT NULL CHECK (code IN ('unmappable_key', 'id_over_bound', 'id_key_mismatch', 'invalid_utf8', 'invalid_json', 'unmappable_shape', 'at_key_mismatch', 'invalid_event',
  'conflict_multi_key', 'unclassified_change', 'inline_bound_exceeded')),
 -- Evidence only: counts, digests and field names, never a body (the R2 object stays as the evidence of record). A JSON object.
 evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_type(evidence) = 'object' AND length(CAST(evidence AS BLOB)) <= 20000),
 raised_pass INTEGER NOT NULL REFERENCES event_import_pass (pass_id),
 state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
 -- How a resolved exception was closed: an owner disposition for exactly this version, or because the key's version moved on (the evidence row stays).
 resolution TEXT CHECK (resolution IS NULL OR resolution IN ('disposition', 'superseded')),
 CHECK ((state = 'open') = (resolution IS NULL)),
 UNIQUE (legacy_key, etag, code)
) STRICT;

CREATE INDEX event_import_exception_open ON event_import_exception (exception_id) WHERE state = 'open';

CREATE TABLE event_import_disposition (
 disposition_id INTEGER PRIMARY KEY AUTOINCREMENT,
 scope TEXT NOT NULL CHECK (scope IN ('conflict', 'exception')),
 legacy_key TEXT NOT NULL REFERENCES event_import_manifest (legacy_key),
 -- The exact version decided. A changed object needs a new decision: a disposition never covers a body it was not made for.
 etag TEXT NOT NULL CHECK (length(etag) BETWEEN 1 AND 200),
 decision TEXT NOT NULL CHECK (decision IN ('canonical', 'evidence', 'evidence_only')),
 -- Whether a key kept as evidence is also registered in event_legacy_key, so a reference naming it resolves to the Event. Explicit: there is no default.
 register_alias INTEGER NOT NULL CHECK (register_alias IN (0, 1)),
 approval_source TEXT NOT NULL CHECK (length(approval_source) BETWEEN 12 AND 500 AND approval_source GLOB 'https://*'),
 decided_at TEXT NOT NULL CHECK (length(decided_at) = 24),
 CHECK ((scope = 'conflict' AND decision IN ('canonical', 'evidence')) OR (scope = 'exception' AND decision = 'evidence_only')),
 CHECK (decision <> 'canonical' OR register_alias = 1),
 UNIQUE (legacy_key, etag)
) STRICT;

-- A pass is terminal once complete or abandoned (its classification counters and cursor are final); an open pass only moves forward.
CREATE TRIGGER event_import_pass_guard
BEFORE UPDATE ON event_import_pass
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_import_pass_terminal') WHERE OLD.state IN ('complete', 'abandoned');
 SELECT RAISE(ABORT, 'event_import_pass_immutable') WHERE NEW.pass_id IS NOT OLD.pass_id OR NEW.kind IS NOT OLD.kind OR NEW.tool_version IS NOT OLD.tool_version OR NEW.started_at IS NOT OLD.started_at;
 SELECT RAISE(ABORT, 'event_import_pass_forward') WHERE NEW.pages < OLD.pages OR NEW.listed < OLD.listed;
END;

CREATE TRIGGER event_import_pass_no_delete
BEFORE DELETE ON event_import_pass
BEGIN
 SELECT RAISE(ABORT, 'event_import_pass_no_delete');
END;

-- A manifest row keeps its identity (key, id, first pass) forever, its passes only move forward, and it is never deleted.
CREATE TRIGGER event_import_manifest_guard
BEFORE UPDATE ON event_import_manifest
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_import_manifest_immutable') WHERE NEW.legacy_key IS NOT OLD.legacy_key OR NEW.event_id IS NOT OLD.event_id OR NEW.first_pass IS NOT OLD.first_pass;
 SELECT RAISE(ABORT, 'event_import_manifest_forward') WHERE NEW.last_pass < OLD.last_pass;
END;

CREATE TRIGGER event_import_manifest_no_delete
BEFORE DELETE ON event_import_manifest
BEGIN
 SELECT RAISE(ABORT, 'event_import_manifest_no_delete');
END;

-- An exception keeps its evidence; it only moves open -> resolved, and only with a disposition for exactly this key and version, or once the key's listed version has moved on.
CREATE TRIGGER event_import_exception_guard
BEFORE UPDATE ON event_import_exception
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_import_exception_immutable') WHERE NEW.exception_id IS NOT OLD.exception_id OR NEW.legacy_key IS NOT OLD.legacy_key OR NEW.etag IS NOT OLD.etag
  OR NEW.code IS NOT OLD.code OR NEW.evidence IS NOT OLD.evidence OR NEW.raised_pass IS NOT OLD.raised_pass;
 SELECT RAISE(ABORT, 'event_import_exception_state') WHERE NEW.state IS NOT OLD.state AND NOT (OLD.state = 'open' AND NEW.state = 'resolved');
 SELECT RAISE(ABORT, 'event_import_exception_undisposed') WHERE NEW.state = 'resolved' AND OLD.state = 'open'
  AND ((NEW.resolution = 'disposition' AND NOT EXISTS (SELECT 1 FROM event_import_disposition d WHERE d.legacy_key = NEW.legacy_key AND d.etag = NEW.etag))
   OR (NEW.resolution = 'superseded' AND EXISTS (SELECT 1 FROM event_import_manifest m WHERE m.legacy_key = NEW.legacy_key AND m.etag = NEW.etag)));
END;

CREATE TRIGGER event_import_exception_no_delete
BEFORE DELETE ON event_import_exception
BEGIN
 SELECT RAISE(ABORT, 'event_import_exception_no_delete');
END;

CREATE TRIGGER event_import_disposition_no_update
BEFORE UPDATE ON event_import_disposition
BEGIN
 SELECT RAISE(ABORT, 'event_import_disposition_immutable');
END;

CREATE TRIGGER event_import_disposition_no_delete
BEFORE DELETE ON event_import_disposition
BEGIN
 SELECT RAISE(ABORT, 'event_import_disposition_no_delete');
END;

