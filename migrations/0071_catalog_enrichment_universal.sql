-- Schema v71 (provisional): the universal Film enrichment lifecycle objects (ADR 0244 decisions 4, 8 and 9; the AIR-811 D5a schema carrier, prepared as the D5c apply package by AIR-813).
-- PROVISIONAL NUMBER. This file is prepared in the exact operator package for the schema delivery Controller; it enters the active chain (merge) only after Controller admission coordination and the exact owner L3 GO recorded before merge (docs/runbooks/catalog-enrichment-universal-apply.md; the global D1 schema delivery gate from migration 0068). If the predecessor has moved when the number is admitted, the guard, bump and pins are recomputed and re-reviewed. A deploy does not apply it; applying it installs the objects below with `universal_enabled` OFF and an empty catch-up table, and enables no consumer: setting the flag and running the catch-up is the separate D6 operation (AIR-814).
-- What it adds, in order: (1) `enrichment_signal` accepts the kind `present` — the table is rebuilt in place under the same name with the same columns, key and index, and the kind CHECK is the UNION of every kind the predecessor carries (the Film kinds of 0047/0049/0050, `person_admitted` and `person_changed` of 0065, plus `present`), so the Person inbox, its emitter triggers and every existing row survive unchanged; (2) `catalog_enrichment_control.universal_enabled` (0 | 1, default 0), whose flip is a control update and so bumps generation and revision under the 0047 trigger; (3) the one-row `catalog_enrichment_catchup` control, created EMPTY (an absent row reads as "no catch-up started"; the row is D6's); (4) `catalog_enrichment_film_present`, AFTER INSERT ON film, writing only the pending `present` inbox row in the Film-insert transaction; and the replacement `catalog_enrichment_scope_disabled` trigger, which holds a Film's rows only while the flag is off (ADR 0244 decision 4). Identifiers only; no LIKE or GLOB pattern. No existing row changes except the copied inbox rows.
-- It follows a complete version 70 and refuses anything else before it changes an object: the first statement inserts a schema_contract row with id 0, which the id check rejects, and so aborts the file. The version becomes 71 and never goes down.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 70)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (
  'film', 'person', 'enrichment_signal', 'catalog_enrichment_control', 'catalog_enrichment_scope',
  'catalog_enrichment_member', 'catalog_enrichment_state', 'person_enrichment_state'
 )) = 8
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'catalog_enrichment_scope_disabled')
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('catalog_enrichment_control') WHERE name = 'universal_enabled')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'catalog_enrichment_catchup', 'catalog_enrichment_film_present', 'enrichment_signal_copy'
 ))
 AND NOT EXISTS (SELECT 1 FROM enrichment_signal WHERE kind = 'present')
);

CREATE TABLE enrichment_signal_copy AS SELECT * FROM enrichment_signal;
DROP TABLE enrichment_signal;
CREATE TABLE enrichment_signal (
 kind TEXT NOT NULL CHECK (kind IN ('admitted', 'anchor_changed', 'source_changed', 'protection_released', 'person_admitted', 'person_changed', 'present')),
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
SELECT kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at FROM enrichment_signal_copy;
DROP TABLE enrichment_signal_copy;
CREATE INDEX enrichment_signal_by_state ON enrichment_signal (state, armed_at);

ALTER TABLE catalog_enrichment_control ADD COLUMN universal_enabled INTEGER NOT NULL DEFAULT 0 CHECK (universal_enabled IN (0, 1));

CREATE TABLE catalog_enrichment_catchup (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 cursor TEXT NOT NULL DEFAULT '' CHECK (length(cursor) <= 200),
 pass INTEGER NOT NULL CHECK (pass >= 1),
 pass_started_at TEXT NOT NULL CHECK (length(pass_started_at) = 24),
 trigger_witness_at TEXT CHECK (trigger_witness_at IS NULL OR length(trigger_witness_at) = 24),
 last_residual INTEGER CHECK (last_residual IS NULL OR last_residual >= 0),
 next_at TEXT CHECK (next_at IS NULL OR length(next_at) = 24),
 closed_at TEXT CHECK (closed_at IS NULL OR length(closed_at) = 24),
 revision INTEGER NOT NULL CHECK (revision >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 CHECK (closed_at IS NULL OR (last_residual IS NOT NULL AND last_residual = 0 AND trigger_witness_at IS NOT NULL AND trigger_witness_at <= pass_started_at))
) STRICT;
CREATE TRIGGER catalog_enrichment_catchup_no_delete BEFORE DELETE ON catalog_enrichment_catchup
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_catchup_no_delete');
END;
CREATE TRIGGER catalog_enrichment_catchup_transition BEFORE UPDATE ON catalog_enrichment_catchup
WHEN NOT (
 NEW.revision = OLD.revision + 1 AND NEW.pass >= OLD.pass
 AND (OLD.closed_at IS NULL OR (NEW.closed_at IS NULL AND NEW.pass > OLD.pass) OR NEW.closed_at IS OLD.closed_at)
)
BEGIN
 SELECT RAISE(ABORT, 'catalog_enrichment_catchup_transition');
END;

CREATE TRIGGER catalog_enrichment_film_present AFTER INSERT ON film
BEGIN
 INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_ref, armed_at, attempts)
 VALUES ('present', NEW.id, '', '', 1, 0, 'pending', 'film_insert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0)
 ON CONFLICT (kind, subject, source, part) DO UPDATE SET version = version + 1, state = 'pending', cause_ref = excluded.cause_ref, armed_at = excluded.armed_at, attempts = 0, last_error = NULL, retry_at = NULL;
END;

DROP TRIGGER catalog_enrichment_scope_disabled;
CREATE TRIGGER catalog_enrichment_scope_disabled AFTER UPDATE OF enabled ON catalog_enrichment_scope
WHEN OLD.enabled = 1 AND NEW.enabled = 0 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id = 1 AND universal_enabled = 1)
BEGIN
 UPDATE catalog_enrichment_state SET held = 1
 WHERE held = 0 AND film_id IN (SELECT film_id FROM catalog_enrichment_member WHERE scope = NEW.scope)
 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope = m.scope AND c.enabled = 1 WHERE m.film_id = catalog_enrichment_state.film_id);
END;

CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade
BEFORE UPDATE OF version ON schema_contract
FOR EACH ROW
WHEN NEW.id = 1 AND NEW.version < OLD.version
BEGIN
 SELECT RAISE(ABORT, 'schema_contract_downgrade');
END;

UPDATE schema_contract
SET version = 71,
    note = 'Schema v71: the universal Film enrichment lifecycle objects (ADR 0244 decisions 4, 8 and 9; AIR-813 D5c). The present kind, universal_enabled off by default, the empty catch-up control and the Film-insert carrier. Follows a complete version 70.'
WHERE id = 1 AND version = 70;
