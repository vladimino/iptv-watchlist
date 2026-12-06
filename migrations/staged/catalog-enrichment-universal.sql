-- STAGED, UNNUMBERED, INERT (AIR-811, ADR 0244 node D5a). The schema, trigger and control objects of the universal Film enrichment lifecycle. This file is NOT part of the active chain: every reader of
-- `migrations/NNNN_*.sql` (the migration-window operator, `migrationHead()`, the fixtures that build the full chain, every apply path) reads only the top-level directory and never this one.
-- It reserves NO migration number. Apply is node D5c (AIR-813), an owner-gated operation after the D5b deploy proof and the D1 negative proof: only then is a number assigned, the predecessor guard written
-- for the then-actual schema version, the `schema_contract` version raised and the file moved into the chain. Until then the Worker code of D5a is compatible with the current schema (it detects
-- `catalog_enrichment_control.universal_enabled` and treats its absence as "universal off, old scoped behaviour").
-- Contents, in order (ADR 0244 decisions 4, 8 and 9):
--  1. `enrichment_signal` accepts the kind `present` (a CHECK cannot be altered, so the table is rebuilt in place under the same name; the existing emitter triggers keep working).
--  2. `catalog_enrichment_control.universal_enabled` (0 | 1, default 0): the flag that makes the consumer read `present` and the universal predicates. Flipping it is a control update and bumps generation and revision (the 0047 trigger).
--  3. `catalog_enrichment_catchup`: the one-row control of the bounded catch-up (keyset cursor, pass, last residual, trigger witness, closed_at). Created EMPTY: an absent row reads as "no catch-up started".
--  4. `catalog_enrichment_film_present`: AFTER INSERT ON film, writes ONLY the inbox row `present` for the new Film in the same transaction. It is applied BEFORE `universal_enabled` is set (ADR 0244 decision 9 order),
--     so a pending `present` row of a Film created in between waits, and an older Worker never selects it without an enabled membership.
-- Identifiers only; no LIKE or GLOB pattern. No existing row changes except the copied inbox rows.

-- 1. The inbox with the new kind. Same columns, same key, same index; only the kind CHECK differs. The table is dropped and re-created UNDER THE SAME NAME, so the thirteen triggers that write the inbox (0047, 0049/0053
-- `film_metadata_field_protection_released`, 0050) keep resolving it by name and are neither dropped nor copied here (a copy would drift from the chain). Nothing references `enrichment_signal` by foreign key.
CREATE TABLE enrichment_signal_copy AS SELECT * FROM enrichment_signal;
DROP TABLE enrichment_signal;
CREATE TABLE enrichment_signal (
 kind TEXT NOT NULL CHECK (kind IN ('admitted', 'anchor_changed', 'source_changed', 'protection_released', 'present')),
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

-- 2. The universal flag, off by default. The 0047 transition trigger already requires generation and revision to grow on every control update, so a flip fences every in-flight batch of an older plan.
ALTER TABLE catalog_enrichment_control ADD COLUMN universal_enabled INTEGER NOT NULL DEFAULT 0 CHECK (universal_enabled IN (0, 1));

-- 3. The catch-up control. One row, created by the owner operation of D6 (never by D5a code). `cursor` is the last Film id of the keyset pass; a pass ends when the keyset is exhausted; `closed_at` may be set only with
-- residual zero and a trigger witness taken no later than the pass start (so no Film created during the pass escaped the `present` trigger). Every update raises the revision by one (compare-and-swap); a closed row
-- reopens only into a NEW pass, which is the reactivation path of ADR 0244 decision 9. `next_at` spaces the next pass after an unresolved one.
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

-- 4. The carrier: one inbox row per inserted Film, in the Film-insert transaction (offline importers and stand-ins included; their only wake is the reconcile cron).
CREATE TRIGGER catalog_enrichment_film_present AFTER INSERT ON film
BEGIN
 INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_ref, armed_at, attempts)
 VALUES ('present', NEW.id, '', '', 1, 0, 'pending', 'film_insert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0)
 ON CONFLICT (kind, subject, source, part) DO UPDATE SET version = version + 1, state = 'pending', cause_ref = excluded.cause_ref, armed_at = excluded.armed_at, attempts = 0, last_error = NULL, retry_at = NULL;
END;

-- ADR 0244 decision 4: `held` is no longer maintained by scope triggers once the universal flag is on. The 0047 trigger is replaced by one that holds a Film's rows
-- only while the flag is off, so disabling the last enabled scope after the catch-up closed cannot exclude a Film from the universal due indexes. With the flag off (or rolled back)
-- the legacy behaviour is unchanged.
DROP TRIGGER catalog_enrichment_scope_disabled;
CREATE TRIGGER catalog_enrichment_scope_disabled AFTER UPDATE OF enabled ON catalog_enrichment_scope
WHEN OLD.enabled = 1 AND NEW.enabled = 0 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id = 1 AND universal_enabled = 1)
BEGIN
 UPDATE catalog_enrichment_state SET held = 1
 WHERE held = 0 AND film_id IN (SELECT film_id FROM catalog_enrichment_member WHERE scope = NEW.scope)
 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope = m.scope AND c.enabled = 1 WHERE m.film_id = catalog_enrichment_state.film_id);
END;
