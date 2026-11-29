-- Schema v56: the commit-time compatibility fence of the three identity evidence writers (AIR-702; ADR 0227 Accepted, option A; amends ADR 0215 decision 4, the drain step only).
-- One forward migration, in four parts. It changes no domain row, no control row and no evidence row, and it takes no writer out of `off`:
--  1. `identity_evidence_commit_witness`: an insert-only, single-use witness bound to the exact effect it authorizes (its tuple is in separate columns, no delimiter-joined string and
--     no hash function), and `identity_evidence_commit_guard`, an EMPTY table. A witness carries `unconsumed = 1 REFERENCES identity_evidence_commit_guard (id) DEFERRABLE INITIALLY
--     DEFERRED`, so a witness row ALWAYS violates a deferred foreign key and the violation is checked AT COMMIT: a transaction (a D1 batch) that ends holding any witness fails and
--     rolls back whole. The witness is therefore empty outside a transaction; it is not a second ledger and it is not a queue.
--  2. The three boundary triggers (history insert, bridge claim insert, transfer opening), each INERT while the writer of its boundary is `off` or absent (the control row is the only input):
--     - `discovery_decision_history_commit_fence`, BEFORE INSERT on `discovery_decision_history`, routed by its `writer` column to the control writer it belongs to
--       (`resolver_chunk` -> `discovery_decision`; `owner`, `discovery_identity_correct`, `discovery_identity_revoke`, `discovery_reconsider` -> `discovery_owner`). The history writers
--       `catalog_policy_exclude` (it states no identity, ADR 0215 decision 5) and `import` (the historical R2 copy, never written by a Worker path) are deliberately NOT gated.
--       Each control writer is consulted independently: E2a `on` with E2c `off` requires no owner evidence and the reverse.
--     - `film_external_id_bridge_claim_commit_fence`, BEFORE INSERT on `film_external_id`, only for the exact shape `claimExternalIds` writes: scheme `letterboxd`, trusted 1,
--       conflicting 0, provenance `source = ratings_alias_bridge` and `adr = 0184`. The production write is an `INSERT ... ON CONFLICT DO UPDATE` upsert and a BEFORE INSERT trigger fires for
--       it even when the conflict path updates, so an old upsert over an existing key is refused too. A merge transfer inserts `trusted = 0` (trust returns by UPDATE), so it is a
--       TRANSFER and not a claim and is never gated; receipt-only settlement writes no `film_external_id` row and is never gated.
--     Each trigger raises unless a witness exists with the NEW row's exact tuple, the writer's CURRENT control generation, and either `mode = 'exempt'` or every named evidence key
--     present in `film_identity_evidence`; the trigger then deletes that witness itself. A repeat, another payload or film, a stale generation or a missing key is refused.
--  3. Two protections of the mechanism itself: the witness table is insert-only (no UPDATE) and the guard table accepts no row, so it stays empty.
--  4. The activation gate: `identity_evidence_writer_change_fence_gate`, BEFORE INSERT on `identity_evidence_writer_change`, refuses `activate` and `drain_complete` of the three fenced
--     writers (`discovery_decision`, `discovery_owner`, `claim_alias_bridge`; no other writer is touched) unless the schema version is the fenced one AND every fence trigger exists with its
--     EXACT pinned definition (`sqlite_master.sql`, pinned in `identity_evidence_fence_pin` by this file and in code, tests/identity-evidence-fence.mjs compares the two). A name is not
--     enough: a same-name trigger with another body, or none, aborts the activation, whichever operator build writes the change row, in the same atomic statement as the row itself.
-- Fail closed on loss of enforcement (ADR 0227 decision 7): no rollback to code without witnesses and no removal, alteration or bypass of this fence while a writer is `pending` or `on`.
-- The only sanctioned way to change the fence is a forward migration whose FIRST statement asserts that none of the three writers is `pending` or `on` (as this file does, from the
-- control table and not from the triggers) or records a `break` for each active writer in the same atomic batch. Orderly path: `deactivate`, then rollback.
-- Code that predates the fence cannot create a witness, so it can neither authorize itself nor leave one behind. Fence-aware paths never run `PRAGMA defer_foreign_keys = off`.
-- INERT: this file is in the repository and is NOT applied to any database by a deploy. Applying it to production D1 is a separate owner GO with its own L3 plan, preceded by a scratch
-- D1 verification under its own owner GO (the exact deferred-foreign-key behaviour on D1 is a delivery gate that offline SQLite does not prove). Nothing writes a witness while every
-- writer is `off`: the compatible Worker code inserts a witness only while the writer of that effect is `pending` or `on`.
-- It follows a complete version 55 and refuses anything else before an object is created: the first statement inserts a row that CHECK (id = 1) forbids and so aborts the file (a
-- second apply and a missing schema_contract row included). The version becomes 56 and never goes down.
-- Identifiers, digests, versions and ISO-8601 UTC times only: no title, name or personal data of its own. The witness holds the decision payload only for the length of one transaction.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 55)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ratings_view_fact_key')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'identity_evidence_writer')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'identity_evidence_writer_change')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'discovery_decision_history')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_external_id')
 AND NOT EXISTS (SELECT 1 FROM identity_evidence_writer WHERE writer IN ('discovery_decision', 'discovery_owner', 'claim_alias_bridge') AND state IN ('pending', 'on'))
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (
  SELECT 1 FROM sqlite_master
  WHERE name IN (
   'identity_evidence_commit_guard', 'identity_evidence_commit_witness', 'identity_evidence_fence_pin',
   'discovery_decision_history_commit_fence', 'film_external_id_bridge_claim_commit_fence',
   'identity_evidence_commit_witness_no_update', 'identity_evidence_commit_guard_no_insert', 'identity_evidence_writer_change_fence_gate',
   'discovery_transfer_open_commit_fence'
  )
 )
);

-- 1. The guard (always empty) and the witness.
CREATE TABLE identity_evidence_commit_guard (
 id INTEGER PRIMARY KEY CHECK (id = 0)
) STRICT;

-- The effect tuple, in separate columns:
--  history: ref1 = observation_key, ref2 = revision (decimal text), ref3 = the `discovery_decision_history.writer` value, payload = payload_json;
--  open:    ref1 = 'transfer', ref2 = the `discovery_transfer.batches` value before the opening update (decimal text), ref3 = 'open', payload = '' (ADR 0227 section 4: the OPENING of a transfer is fenced while E2a records);
--  claim:   ref1 = film_id, ref2 = the Letterboxd lid (`film_external_id.value`), ref3 = the `tmdb` of provenance_json, payload = ''.
-- `writer` is the CONTROL writer that gates the effect. `control_generation` is that writer's control generation at the time the witness is written; the trigger compares it with the
-- control row at the moment of the guarded statement. `mode = 'evidence'` names the evidence key(s) that must exist (`key1`, and `key2` only for an owner replacement, which writes the new
-- row and the withdrawal of the superseded one); `mode = 'exempt'` names no key and carries one of the two closed reasons: `ineligible` (a history effect that states no checked identity)
-- or `rootless` (a claim handed over without its page-check root, ADR 0215 decision 5). `duplicate` and `no_op` are not reasons: a valid duplicate names its existing key as proof.
CREATE TABLE identity_evidence_commit_witness (
 effect_kind TEXT NOT NULL CHECK (effect_kind IN ('history', 'claim', 'open')),
 ref1 TEXT NOT NULL CHECK (length(ref1) BETWEEN 1 AND 500),
 ref2 TEXT NOT NULL CHECK (length(ref2) BETWEEN 1 AND 500),
 ref3 TEXT NOT NULL CHECK (length(ref3) BETWEEN 1 AND 500),
 payload TEXT NOT NULL,
 writer TEXT NOT NULL CHECK (writer IN ('discovery_decision', 'discovery_owner', 'claim_alias_bridge')),
 control_generation INTEGER NOT NULL CHECK (control_generation >= 1),
 mode TEXT NOT NULL CHECK (mode IN ('evidence', 'exempt', 'open')),
 exempt_reason TEXT CHECK (exempt_reason IS NULL OR exempt_reason IN ('ineligible', 'rootless')),
 key1 TEXT CHECK (key1 IS NULL OR length(key1) = 64),
 key2 TEXT CHECK (key2 IS NULL OR length(key2) = 64),
 unconsumed INTEGER NOT NULL DEFAULT 1 CHECK (unconsumed = 1) REFERENCES identity_evidence_commit_guard (id) DEFERRABLE INITIALLY DEFERRED,
 PRIMARY KEY (effect_kind, ref1, ref2, ref3),
 CHECK ((mode = 'evidence' AND key1 IS NOT NULL AND exempt_reason IS NULL) OR (mode = 'exempt' AND key1 IS NULL AND key2 IS NULL AND exempt_reason IS NOT NULL) OR (mode = 'open' AND key1 IS NULL AND key2 IS NULL AND exempt_reason IS NULL)),
 CHECK ((effect_kind = 'open') = (mode = 'open')),
 CHECK (key2 IS NULL OR (key1 IS NOT NULL AND writer = 'discovery_owner')),
 CHECK ((effect_kind = 'history' AND writer IN ('discovery_decision', 'discovery_owner') AND (exempt_reason IS NULL OR exempt_reason = 'ineligible'))
  OR (effect_kind = 'claim' AND writer = 'claim_alias_bridge' AND (exempt_reason IS NULL OR exempt_reason = 'rootless'))
  OR (effect_kind = 'open' AND writer = 'discovery_decision' AND ref1 = 'transfer' AND ref3 = 'open' AND payload = ''))
) STRICT;

-- 3. The mechanism protects itself.
CREATE TRIGGER identity_evidence_commit_witness_no_update
BEFORE UPDATE ON identity_evidence_commit_witness
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_commit_witness_insert_only');
END;

CREATE TRIGGER identity_evidence_commit_guard_no_insert
BEFORE INSERT ON identity_evidence_commit_guard
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_commit_guard_empty');
END;

-- 2. The boundaries.
CREATE TRIGGER discovery_decision_history_commit_fence
BEFORE INSERT ON discovery_decision_history
FOR EACH ROW
WHEN NEW.writer IN ('resolver_chunk', 'owner', 'discovery_identity_correct', 'discovery_identity_revoke', 'discovery_reconsider')
 AND EXISTS (
  SELECT 1 FROM identity_evidence_writer AS control
  WHERE control.state IN ('pending', 'on')
   AND control.writer = CASE NEW.writer WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner' END
 )
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')
 WHERE NOT EXISTS (
  SELECT 1 FROM identity_evidence_commit_witness AS w
  JOIN identity_evidence_writer AS control ON control.writer = w.writer
  WHERE w.effect_kind = 'history' AND w.ref1 = NEW.observation_key AND w.ref2 = CAST(NEW.revision AS TEXT) AND w.ref3 = NEW.writer AND w.payload = NEW.payload_json
   AND w.writer = CASE NEW.writer WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner' END
   AND w.control_generation = control.generation
   AND (w.mode = 'exempt' OR (
    EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key1)
    AND (w.key2 IS NULL OR EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key2))
   ))
 );
 DELETE FROM identity_evidence_commit_witness
 WHERE effect_kind = 'history' AND ref1 = NEW.observation_key AND ref2 = CAST(NEW.revision AS TEXT) AND ref3 = NEW.writer;
END;

CREATE TRIGGER film_external_id_bridge_claim_commit_fence
BEFORE INSERT ON film_external_id
FOR EACH ROW
WHEN NEW.scheme = 'letterboxd' AND NEW.trusted = 1 AND NEW.conflicting = 0
 AND CASE WHEN json_valid(NEW.provenance_json) THEN json_extract(NEW.provenance_json, '$.source') END = 'ratings_alias_bridge'
 AND CASE WHEN json_valid(NEW.provenance_json) THEN json_extract(NEW.provenance_json, '$.adr') END = '0184'
 AND EXISTS (SELECT 1 FROM identity_evidence_writer AS control WHERE control.writer = 'claim_alias_bridge' AND control.state IN ('pending', 'on'))
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')
 WHERE NOT EXISTS (
  SELECT 1 FROM identity_evidence_commit_witness AS w
  JOIN identity_evidence_writer AS control ON control.writer = w.writer
  WHERE w.effect_kind = 'claim' AND w.ref1 = NEW.film_id AND w.ref2 = NEW.value
   AND w.ref3 = CASE WHEN json_valid(NEW.provenance_json) THEN CAST(json_extract(NEW.provenance_json, '$.tmdb') AS TEXT) END
   AND w.payload = '' AND w.writer = 'claim_alias_bridge' AND w.control_generation = control.generation
   AND (w.mode = 'exempt' OR EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key1))
 );
 DELETE FROM identity_evidence_commit_witness
 WHERE effect_kind = 'claim' AND ref1 = NEW.film_id AND ref2 = NEW.value
  AND ref3 = CASE WHEN json_valid(NEW.provenance_json) THEN CAST(json_extract(NEW.provenance_json, '$.tmdb') AS TEXT) END;
END;

-- The transfer opening (ADR 0227 section 4, prevention). While `discovery_decision` is `pending` or `on`, ANY update that moves `discovery_transfer` into `loading` needs an `open` witness for the exact
-- pre-update `batches` value under the current control generation. An invocation that predates the fence cannot send one, so it is refused at its OPENING batch and can never leave a `loading` transfer
-- behind (an old decision-document load would otherwise be refused at a later data batch, stranded). Every compatible opener (decision, scores, catalog, ledger seal, segment import) sends the witness.
CREATE TRIGGER discovery_transfer_open_commit_fence
BEFORE UPDATE ON discovery_transfer
FOR EACH ROW
WHEN NEW.state = 'loading' AND OLD.state <> 'loading'
 AND EXISTS (SELECT 1 FROM identity_evidence_writer AS control WHERE control.writer = 'discovery_decision' AND control.state IN ('pending', 'on'))
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')
 WHERE NOT EXISTS (
  SELECT 1 FROM identity_evidence_commit_witness AS w
  JOIN identity_evidence_writer AS control ON control.writer = w.writer
  WHERE w.effect_kind = 'open' AND w.ref1 = 'transfer' AND w.ref2 = CAST(OLD.batches AS TEXT) AND w.ref3 = 'open'
   AND w.writer = 'discovery_decision' AND w.control_generation = control.generation
 );
 DELETE FROM identity_evidence_commit_witness WHERE effect_kind = 'open' AND ref1 = 'transfer' AND ref2 = CAST(OLD.batches AS TEXT) AND ref3 = 'open';
END;

-- 4. The pins and the activation gate. The pin is the definition text of this very file, read back from sqlite_master at apply time; the gate compares it with the live definition.
CREATE TABLE identity_evidence_fence_pin (
 name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 100),
 definition TEXT NOT NULL CHECK (length(definition) > 0)
) STRICT;

INSERT INTO identity_evidence_fence_pin (name, definition)
SELECT name, sql FROM sqlite_master
WHERE type = 'trigger' AND name IN (
 'discovery_decision_history_commit_fence', 'film_external_id_bridge_claim_commit_fence',
 'identity_evidence_commit_witness_no_update', 'identity_evidence_commit_guard_no_insert',
 'discovery_transfer_open_commit_fence'
);

CREATE TRIGGER identity_evidence_fence_pin_no_update
BEFORE UPDATE ON identity_evidence_fence_pin
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_fence_pin_append_only');
END;

CREATE TRIGGER identity_evidence_fence_pin_no_delete
BEFORE DELETE ON identity_evidence_fence_pin
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_fence_pin_append_only');
END;

CREATE TRIGGER identity_evidence_writer_change_fence_gate
BEFORE INSERT ON identity_evidence_writer_change
FOR EACH ROW
WHEN NEW.writer IN ('discovery_decision', 'discovery_owner', 'claim_alias_bridge') AND NEW.kind IN ('activate', 'drain_complete')
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_fence_definition')
 WHERE COALESCE((SELECT version FROM schema_contract WHERE id = 1), 0) < 56
  OR (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('identity_evidence_commit_witness', 'identity_evidence_commit_guard')) <> 2
  OR (SELECT COUNT(*) FROM identity_evidence_fence_pin) <> 5
  OR (
   SELECT COUNT(*) FROM sqlite_master AS m
   JOIN identity_evidence_fence_pin AS p ON p.name = m.name AND p.definition = m.sql
   WHERE m.type = 'trigger'
  ) <> 5;
 -- An outstanding `loading` transfer is ambiguous (its opener is unknown and cannot be fenced after the fact): E2a is not activated over it.
 SELECT RAISE(ABORT, 'identity_evidence_fence_transfer_loading')
 WHERE NEW.writer = 'discovery_decision' AND NEW.kind = 'activate' AND EXISTS (SELECT 1 FROM discovery_transfer WHERE state = 'loading');
END;

UPDATE schema_contract
SET version = 56,
    note = 'Schema v56: the commit-time compatibility fence of the three identity evidence writers (identity_evidence_commit_witness, three boundary triggers, the activation gate, ADR 0227). No data change, every writer stays off. Version 56 follows a complete version 55.'
WHERE id = 1 AND version = 55;
