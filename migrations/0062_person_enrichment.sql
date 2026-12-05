-- Schema v62: the inert Person Enrichment scope, state and signals of the Catalog Enrichment producer (ADR 0236 decisions 5 to 7, Accepted; AIR-756, card S5).
-- INERT. A deploy does not apply this file. Applying it is card O1b (AIR-761), a separate owner GO. It writes no Person state row, no signal and no scope row: the only rows it
-- writes are the copies of the existing scope and inbox rows into their rebuilt tables, and the schema_contract version. The `person` scope row is NOT inserted: an absent row is a scope
-- that is not activated (as the scope table is created empty by 0047), so the gated emitters below write nothing and the producer reads "no Person scope" until a separate owner
-- operation (O4, AIR-765) inserts and activates it. Nothing in the Worker reads or writes the new objects yet.
--  1. `catalog_enrichment_scope` is REBUILT so that its CHECK lists the scope `person` beside rated, c3a, c3b and discovery. Rows, order of columns and the seven triggers of 0047 are
--     preserved byte for byte in behaviour (the copy runs while the triggers are absent, so it neither moves the control generation nor releases a Film row).
--  2. `enrichment_signal` is REBUILT so that its kind CHECK lists `person_admitted` and `person_changed` (the Person causes of decision 5). Every existing row is copied as it is.
--     The Film emitters (0047, 0048, 0049, 0050, 0053) are triggers on other tables whose bodies name this table and stay valid.
--  3. `person_enrichment_state`: the typed durable state keyed by Person. Parts `name` and `portrait` (the portrait part belongs to card S6 and is only reserved here), plus the Person row
--     (`part = 'person'`, `source = '*'`) that carries the plan epoch and the membership check, exactly as the Film row (`part = 'film'`) does. NO film_id is overloaded. Cohorts live, new
--     and history; the same statuses and failure classes as the Film state; a durable `recheck_at` for a Person whose best name is below an external value or whose source answered "absent".
--     Two PARTIAL due indexes ordered by (cohort, COALESCE(retry_at, ''), due_since, person_id, part, source), and one recheck index. Persons are not Film members: there is no `held` flag, the
--     single `person` scope row decides whether any Person row is selectable.
--  4. Gated emitters. Five triggers write ONLY the coalesced inbox `enrichment_signal` inside the causal statement's transaction, and only when the `person` scope row exists with
--     `activated = 1`: a Person created (`person_admitted`), a trusted external id added (`person_changed`), a Person redirect, a merge or split ledger row and a record that changes Person (`person_changed`, which raises
--     the plan epoch when consumed). While the scope is not activated none of them writes a row. The producer's own writes emit no signal.
-- It follows a complete version 61 and refuses anything else before it creates an object or touches a table: the first statement inserts a row that CHECK (id = 1) forbids and so
-- aborts the file. The version becomes 62 and never goes down. If another change takes 62 first, this file is renumbered at merge.
-- Identifiers only; every GLOB or LIKE pattern is far below the 50-byte D1 limit (see 0021; tests/migration-pattern-limit.mjs scans this file).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 61)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (
  'person', 'person_external_id', 'person_alias', 'person_dimension', 'person_redirect', 'person_merge', 'film_search_term',
  'catalog_enrichment_scope', 'catalog_enrichment_member', 'catalog_enrichment_state', 'catalog_enrichment_control', 'enrichment_signal'
 )) = 12
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'catalog_enrichment_scope_fence_update')
 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope = 'person')
 AND NOT EXISTS (SELECT 1 FROM enrichment_signal WHERE kind IN ('person_admitted', 'person_changed'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'person_enrichment_state', 'person_enrichment_state_runnable', 'person_enrichment_state_membership', 'person_enrichment_state_recheck',
  'person_enrichment_admitted', 'person_enrichment_external_id', 'person_enrichment_redirect', 'person_enrichment_merge', 'person_enrichment_membership',
  'catalog_enrichment_scope_old', 'enrichment_signal_old'
 ))
);

-- 1. The scope table, rebuilt with `person`. The rows are held in a scratch copy, the table (and with it its own seven triggers) is dropped, the new table is created and filled while no trigger exists,
-- and the triggers are recreated last. DROP TABLE does not fire triggers and no foreign key references this table; the triggers of other tables that name it stay valid text.
CREATE TABLE catalog_enrichment_scope_old AS SELECT scope, activated, enabled, cutoff_at, bootstrap_state, bootstrap_cursor, revision, updated_at FROM catalog_enrichment_scope;
DROP TABLE catalog_enrichment_scope;
CREATE TABLE catalog_enrichment_scope (
 scope TEXT PRIMARY KEY CHECK (scope IN ('rated', 'c3a', 'c3b', 'discovery', 'person')),
 activated INTEGER NOT NULL CHECK (activated IN (0, 1)),
 enabled INTEGER NOT NULL CHECK (enabled IN (0, 1) AND (enabled = 0 OR activated = 1)),
 cutoff_at TEXT CHECK (cutoff_at IS NULL OR length(cutoff_at) = 24),
 bootstrap_state TEXT NOT NULL DEFAULT 'none' CHECK (bootstrap_state IN ('none', 'running', 'done')),
 bootstrap_cursor TEXT CHECK (bootstrap_cursor IS NULL OR length(bootstrap_cursor) <= 400),
 revision INTEGER NOT NULL CHECK (revision >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT;
INSERT INTO catalog_enrichment_scope (scope, activated, enabled, cutoff_at, bootstrap_state, bootstrap_cursor, revision, updated_at)
SELECT scope, activated, enabled, cutoff_at, bootstrap_state, bootstrap_cursor, revision, updated_at FROM catalog_enrichment_scope_old;
DROP TABLE catalog_enrichment_scope_old;

CREATE TRIGGER catalog_enrichment_scope_no_delete BEFORE DELETE ON catalog_enrichment_scope
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_scope_no_delete');
END;
CREATE TRIGGER catalog_enrichment_scope_activated_once BEFORE UPDATE ON catalog_enrichment_scope
WHEN OLD.activated = 1 AND NEW.activated = 0
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_scope_activated_once');
END;
CREATE TRIGGER catalog_enrichment_scope_fence_insert AFTER INSERT ON catalog_enrichment_scope
BEGIN
 UPDATE catalog_enrichment_control SET generation = generation + 1, revision = revision + 1, updated_at = NEW.updated_at WHERE id = 1 AND state <> 'inactive';
END;
CREATE TRIGGER catalog_enrichment_scope_fence_update AFTER UPDATE ON catalog_enrichment_scope
WHEN OLD.enabled IS NOT NEW.enabled OR OLD.activated IS NOT NEW.activated OR OLD.cutoff_at IS NOT NEW.cutoff_at OR OLD.revision IS NOT NEW.revision
BEGIN
 UPDATE catalog_enrichment_control SET generation = generation + 1, revision = revision + 1, updated_at = NEW.updated_at WHERE id = 1 AND state <> 'inactive';
END;
CREATE TRIGGER catalog_enrichment_scope_disabled AFTER UPDATE OF enabled ON catalog_enrichment_scope
WHEN OLD.enabled = 1 AND NEW.enabled = 0
BEGIN
 UPDATE catalog_enrichment_state SET held = 1
 WHERE held = 0 AND film_id IN (SELECT film_id FROM catalog_enrichment_member WHERE scope = NEW.scope)
 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope = m.scope AND c.enabled = 1 WHERE m.film_id = catalog_enrichment_state.film_id);
END;
CREATE TRIGGER catalog_enrichment_scope_enabled AFTER UPDATE OF enabled ON catalog_enrichment_scope
WHEN OLD.enabled = 0 AND NEW.enabled = 1
BEGIN
 UPDATE catalog_enrichment_state SET held = 0 WHERE held = 1 AND film_id IN (SELECT film_id FROM catalog_enrichment_member WHERE scope = NEW.scope);
END;
CREATE TRIGGER catalog_enrichment_scope_inserted_enabled AFTER INSERT ON catalog_enrichment_scope
WHEN NEW.enabled = 1
BEGIN
 UPDATE catalog_enrichment_state SET held = 0 WHERE held = 1 AND film_id IN (SELECT film_id FROM catalog_enrichment_member WHERE scope = NEW.scope);
END;

-- 2. The inbox, rebuilt with the two Person kinds. Same columns, same key, same index.
CREATE TABLE enrichment_signal_old AS SELECT kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at FROM enrichment_signal;
DROP TABLE enrichment_signal;
CREATE TABLE enrichment_signal (
 kind TEXT NOT NULL CHECK (kind IN ('admitted', 'anchor_changed', 'source_changed', 'protection_released', 'person_admitted', 'person_changed')),
 subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
 source TEXT NOT NULL DEFAULT '' CHECK (length(source) <= 40),
 part TEXT NOT NULL DEFAULT '' CHECK (length(part) <= 40),
 version INTEGER NOT NULL CHECK (version >= 1),
 acked_version INTEGER NOT NULL DEFAULT 0 CHECK (acked_version >= 0 AND acked_version <= version),
 state TEXT NOT NULL CHECK (state IN ('pending', 'consumed', 'staged')),
 cause_digest TEXT CHECK (cause_digest IS NULL OR length(cause_digest) = 64),
 cause_ref TEXT CHECK (cause_ref IS NULL OR length(cause_ref) <= 200),
 armed_at TEXT NOT NULL CHECK (length(armed_at) = 24),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 200),
 retry_at TEXT CHECK (retry_at IS NULL OR length(retry_at) = 24),
 PRIMARY KEY (kind, subject, source, part)
) STRICT;
INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at)
SELECT kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at FROM enrichment_signal_old;
DROP TABLE enrichment_signal_old;
CREATE INDEX enrichment_signal_by_state ON enrichment_signal (state, armed_at);

-- 3. The Person state. `part = 'person'` (source '*') is the Person row: it carries the plan epoch (raised by a merge, a split or a source change) and the membership check; `name` and `portrait`
-- are the work parts. `source` is the unit's source (tmdb, wikidata, or ai for the model fallback). `revision` counts the writes of this row (a guard of its own, beside the Person revision of the canonical writer).
CREATE TABLE person_enrichment_state (
 person_id TEXT NOT NULL REFERENCES person (id),
 part TEXT NOT NULL CHECK (part IN ('person', 'name', 'portrait')),
 source TEXT NOT NULL CHECK (source IN ('*', 'tmdb', 'wikidata', 'ai')),
 status TEXT NOT NULL CHECK (status IN ('active', 'due', 'complete', 'complete_with_gaps', 'not_applicable', 'needs_attention', 'deferred_repair')),
 reason TEXT CHECK (reason IS NULL OR length(reason) <= 80),
 cohort TEXT NOT NULL DEFAULT 'new' CHECK (cohort IN ('live', 'new', 'history')),
 anchor TEXT CHECK (anchor IS NULL OR length(anchor) <= 200),
 source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 200),
 refresh_epoch INTEGER NOT NULL DEFAULT 0 CHECK (refresh_epoch >= 0),
 plan_epoch INTEGER NOT NULL DEFAULT 0 CHECK (plan_epoch >= 0),
 revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
 failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
 transport_streak INTEGER NOT NULL DEFAULT 0 CHECK (transport_streak >= 0),
 failure_class TEXT CHECK (failure_class IS NULL OR failure_class IN ('transport', 'repairable', 'owner_required')),
 failure_signature TEXT CHECK (failure_signature IS NULL OR length(failure_signature) <= 200),
 code_version TEXT CHECK (code_version IS NULL OR length(code_version) <= 80),
 response_digest TEXT CHECK (response_digest IS NULL OR length(response_digest) = 64),
 pending_since TEXT CHECK (pending_since IS NULL OR length(pending_since) = 24),
 retry_at TEXT CHECK (retry_at IS NULL OR length(retry_at) = 24),
 recheck_at TEXT CHECK (recheck_at IS NULL OR length(recheck_at) = 24),
 due_since TEXT NOT NULL CHECK (length(due_since) = 24),
 gaps_json TEXT CHECK (gaps_json IS NULL OR json_valid(gaps_json)),
 hints_json TEXT CHECK (hints_json IS NULL OR json_valid(hints_json)),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 PRIMARY KEY (person_id, part, source),
 CHECK ((part = 'person') = (source = '*')),
 CHECK (part <> 'person' OR status IN ('active', 'complete')),
 CHECK (part = 'person' OR status <> 'active')
) STRICT;
-- The indexed due selection: the runnable work rows, and the Persons whose membership must be re-read (a merge, a split or an admission), per cohort in index order with a keyset cursor.
CREATE INDEX person_enrichment_state_runnable ON person_enrichment_state (cohort, COALESCE(retry_at, ''), due_since, person_id, part, source) WHERE part <> 'person' AND status IN ('due', 'deferred_repair');
CREATE INDEX person_enrichment_state_membership ON person_enrichment_state (cohort, COALESCE(retry_at, ''), due_since, person_id) WHERE part = 'person' AND status = 'active' AND reason = 'check_membership';
-- The durable recheck of a Person whose best name is below an external value or whose source answered "absent": a keyset range over the time, never a scan.
CREATE INDEX person_enrichment_state_recheck ON person_enrichment_state (recheck_at, person_id, part, source) WHERE recheck_at IS NOT NULL AND status IN ('complete', 'complete_with_gaps');

-- 4. The gated emitters: each writes ONLY the coalesced inbox row, only while the `person` scope row exists and is activated, in the transaction of the causal statement.
CREATE TRIGGER person_enrichment_admitted AFTER INSERT ON person
WHEN EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope = 'person' AND activated = 1)
BEGIN
 INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_ref, armed_at, attempts)
 VALUES ('person_admitted', NEW.id, '', '', 1, 0, 'pending', 'person', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0)
 ON CONFLICT (kind, subject, source, part) DO UPDATE SET version = version + 1, state = 'pending', cause_ref = excluded.cause_ref, armed_at = excluded.armed_at, attempts = 0, last_error = NULL, retry_at = NULL;
END;
CREATE TRIGGER person_enrichment_external_id AFTER INSERT ON person_external_id
WHEN NEW.trusted = 1 AND NEW.conflicting = 0 AND EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope = 'person' AND activated = 1)
BEGIN
 INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_ref, armed_at, attempts)
 VALUES ('person_changed', NEW.person_id, '', '', 1, 0, 'pending', 'person_external_id', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0)
 ON CONFLICT (kind, subject, source, part) DO UPDATE SET version = version + 1, state = 'pending', cause_ref = excluded.cause_ref, armed_at = excluded.armed_at, attempts = 0, last_error = NULL, retry_at = NULL;
END;
CREATE TRIGGER person_enrichment_redirect AFTER INSERT ON person_redirect
WHEN EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope = 'person' AND activated = 1)
BEGIN
 INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_ref, armed_at, attempts)
 SELECT 'person_changed', NEW.from_id, '', '', 1, 0, 'pending', 'person_redirect', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0
 UNION SELECT 'person_changed', NEW.to_person_id, '', '', 1, 0, 'pending', 'person_redirect', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0
 ON CONFLICT (kind, subject, source, part) DO UPDATE SET version = version + 1, state = 'pending', cause_ref = excluded.cause_ref, armed_at = excluded.armed_at, attempts = 0, last_error = NULL, retry_at = NULL;
END;
CREATE TRIGGER person_enrichment_merge AFTER INSERT ON person_merge
WHEN EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope = 'person' AND activated = 1)
BEGIN
 INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_ref, armed_at, attempts)
 VALUES ('person_changed', NEW.survivor_person_id, '', '', 1, 0, 'pending', 'person_' || NEW.kind, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0)
 ON CONFLICT (kind, subject, source, part) DO UPDATE SET version = version + 1, state = 'pending', cause_ref = excluded.cause_ref, armed_at = excluded.armed_at, attempts = 0, last_error = NULL, retry_at = NULL;
END;
-- A record that changes Person (the membership change of a merge or a split): both the Person it leaves and the Person it joins.
CREATE TRIGGER person_enrichment_membership AFTER UPDATE OF person_id ON person_record
WHEN OLD.person_id IS NOT NEW.person_id AND EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope = 'person' AND activated = 1)
BEGIN
 INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_ref, armed_at, attempts)
 SELECT 'person_changed', OLD.person_id, '', '', 1, 0, 'pending', 'person_membership', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0
 UNION SELECT 'person_changed', NEW.person_id, '', '', 1, 0, 'pending', 'person_membership', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0
 ON CONFLICT (kind, subject, source, part) DO UPDATE SET version = version + 1, state = 'pending', cause_ref = excluded.cause_ref, armed_at = excluded.armed_at, attempts = 0, last_error = NULL, retry_at = NULL;
END;

UPDATE schema_contract
SET version = 62,
    note = 'Schema v62: the Person Enrichment scope, state and signals of the Catalog Enrichment producer (dormant). Version 62 follows a complete version 61.'
WHERE id = 1 AND version = 61;
