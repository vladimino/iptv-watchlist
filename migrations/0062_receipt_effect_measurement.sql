-- Schema v62: the inert receipt effect-measurement columns, the revision witness and the reversible measurement gate (ADR 0244 Part T, decisions 12 to 20; Accepted 2026-12-05, option A: U+T, O-1b, O-2a; node D1, AIR-725).
-- INERT. A deploy does not apply this file; applying it is node D2 (AIR-726), a separate owner GO with its own preflight and readback. Nothing in the Worker reads or writes the new objects: the writer that fills them is node D3
-- and the gate stays `off` until node D4. Every existing writer and reader keeps working unchanged on a schema with this file and the gate `off`: the new receipt columns are NULL, the witness is not written, no trigger fires an
-- abort for a receipt whose measurement is NULL, and every reader selects an explicit column list. The number is the next free one on `main` at implementation and is renumbered at merge if another migration lands first.
-- What it adds (and nothing else: no permit, epoch, effect, observation, pass, run, lifetime or accumulator table, no data row, no backfill):
--  1. canonical_write_receipt: 23 nullable `measure_*` columns (the ADR's measure_state, measure_reason, measure_mode, measure_control_revision, measure_run_key, measure_gen and the seventeen `emptyCounts()` fields as INTEGER, the
--     seven refusals as measure_ref_*), written by the SAME `APPLIED` UPDATE that already sits inside the writer's fenced batch. NULL means unknown: it is never a zero.
--  2. canonical_revision: `last_request_id` and `last_request_revision`, the request-id WITNESS. A witness BUMP writes both; the witness is valid only for the exact revision it was written with, so a later plain bump (scoped or not) leaves
--     a witness that no receipt can use (`last_request_revision` no longer equals `revision`). A plain bump never clears it and never needs to.
--  3. film_metadata_provenance_control: `measure_gate` (`off` | `require`, reversible in both directions) and `measure_gate_revision` (raised by exactly one on each gate change). The existing control triggers still require
--     `revision = OLD.revision + 1` on every update, so a gate flip also raises `revision`: a plan made under the old control revision can never commit under the new one.
--  4. Two partial indexes over APPLIED receipts of the scoped operations, NULL attribution and NULL measurement included: (origin, measure_run_key, measure_state) and (origin, measure_gen, measure_state).
--  5. Triggers (all BEFORE, all abort the whole statement, and so the whole D1 batch): insert shape, update shape/immutability/scope, update witness/settle/fence/gate, and the control gate counter.
-- SCOPE (ADR 0244 decision 18, ADR 0244 D0 finding F3): a receipt is in the measured scope when origin IN (epg, catalog_enrichment, metadata_sync, dictionary) AND operation IN (film_facts, film_metadata). `film_sync_state`, every other
-- receipt kind and every other writer are outside it: they never carry a measurement (a measurement on them is refused) and the gate never blocks them.
-- RULES (ADR 0244 decisions 15 to 17; the database does NOT reimplement the comparator and does not verify any counter):
--  - a mutation classification (`measured`, `unmeasured`) is accepted only when the receipt moves from `pending`, applied_revision = planned_revision + 1, and the target's canonical_revision row has revision = applied_revision,
--    last_request_id = the receipt's request id and last_request_revision = applied_revision (the witness);
--  - `measured` also needs measure_mode = the live control mode (not `off`) and measure_control_revision = the live control revision; `unmeasured/mode_off` needs measure_mode = `off` = the live mode and the live revision;
--  - `settled` (an exact-proof historical readback, no own effect, every counter 0, no attribution, no mode) is accepted only from `failed` or `unknown`, only for applied_revision = planned_revision + 1, and only when the target's
--    revision has reached applied_revision;
--  - shape: `measured` has all seventeen counters NOT NULL (a zero vector is valid), `unmeasured` has them all NULL with reason `mode_off` only, measurement columns are non-NULL only on an applied receipt, never on insert, and are
--    immutable once set;
--  - while measure_gate = `require`, a move to `applied` of a scoped receipt with measure_state NULL is refused ('canonical_receipt_measure_required'): an older Worker's applied UPDATE fails as one atomic batch and the receipt stays
--    `pending`. While `off`, such a row stays NULL and is read as unknown legacy coverage (gate off or old code), never as proven pre-gate legacy; reactivation rewrites no row.
-- It follows a complete version 61 and refuses anything else before it changes an object: the first statement inserts a row that CHECK (id = 1) forbids and so aborts the file. The version becomes 62 and never goes down.
-- Every GLOB pattern below is far below the 50-byte D1 limit (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 61)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('canonical_revision', 'canonical_write_receipt', 'film_metadata_provenance_control')) = 3
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_write_receipt' AND sql LIKE '%operation_key%' AND sql NOT LIKE '%measure_state%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_revision' AND sql NOT LIKE '%last_request_id%')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_metadata_provenance_control' AND sql NOT LIKE '%measure_gate%')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (
  'canonical_write_receipt_transition', 'canonical_write_receipt_immutable', 'canonical_write_receipt_no_delete', 'canonical_write_receipt_operation_key_immutable',
  'film_metadata_provenance_no_delete', 'film_metadata_provenance_one_way', 'film_metadata_provenance_transition', 'schema_contract_no_downgrade'
 )) = 8
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'canonical_write_receipt_measure_insert', 'canonical_write_receipt_measure_shape', 'canonical_write_receipt_measure_witness', 'film_metadata_provenance_measure_gate',
  'canonical_write_receipt_measure_run', 'canonical_write_receipt_measure_gen'
 ))
);

-- 1. The receipt measurement columns. Every column is nullable; a typed STRICT column rejects a non-integer counter. A counter is a count, so it is >= 0.
ALTER TABLE canonical_write_receipt ADD COLUMN measure_state TEXT CHECK (measure_state IS NULL OR measure_state IN ('measured', 'settled', 'unmeasured'));
ALTER TABLE canonical_write_receipt ADD COLUMN measure_reason TEXT CHECK (measure_reason IS NULL OR measure_reason IN ('no_metadata', 'mode_off'));
ALTER TABLE canonical_write_receipt ADD COLUMN measure_mode TEXT CHECK (measure_mode IS NULL OR measure_mode IN ('off', 'enforce', 'hold'));
ALTER TABLE canonical_write_receipt ADD COLUMN measure_control_revision INTEGER CHECK (measure_control_revision IS NULL OR measure_control_revision >= 1);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_run_key TEXT CHECK (measure_run_key IS NULL OR (length(measure_run_key) BETWEEN 1 AND 200 AND measure_run_key NOT GLOB '*[^A-Za-z0-9:._/=+@-]*'));
ALTER TABLE canonical_write_receipt ADD COLUMN measure_gen INTEGER CHECK (measure_gen IS NULL OR measure_gen >= 1);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_fills INTEGER CHECK (measure_fills IS NULL OR measure_fills >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_adoptions INTEGER CHECK (measure_adoptions IS NULL OR measure_adoptions >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_replacements INTEGER CHECK (measure_replacements IS NULL OR measure_replacements >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_agreed INTEGER CHECK (measure_agreed IS NULL OR measure_agreed >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_ref_owner_kept INTEGER CHECK (measure_ref_owner_kept IS NULL OR measure_ref_owner_kept >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_ref_stored_differs INTEGER CHECK (measure_ref_stored_differs IS NULL OR measure_ref_stored_differs >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_ref_disagreement INTEGER CHECK (measure_ref_disagreement IS NULL OR measure_ref_disagreement >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_ref_anchor_changed INTEGER CHECK (measure_ref_anchor_changed IS NULL OR measure_ref_anchor_changed >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_ref_attributed_kept INTEGER CHECK (measure_ref_attributed_kept IS NULL OR measure_ref_attributed_kept >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_ref_hold INTEGER CHECK (measure_ref_hold IS NULL OR measure_ref_hold >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_ref_language_kept INTEGER CHECK (measure_ref_language_kept IS NULL OR measure_ref_language_kept >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_source_absent INTEGER CHECK (measure_source_absent IS NULL OR measure_source_absent >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_same_rank_conflict INTEGER CHECK (measure_same_rank_conflict IS NULL OR measure_same_rank_conflict >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_agreement_stale INTEGER CHECK (measure_agreement_stale IS NULL OR measure_agreement_stale >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_provenance_mismatch INTEGER CHECK (measure_provenance_mismatch IS NULL OR measure_provenance_mismatch >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_history INTEGER CHECK (measure_history IS NULL OR measure_history >= 0);
ALTER TABLE canonical_write_receipt ADD COLUMN measure_owner_actions INTEGER CHECK (measure_owner_actions IS NULL OR measure_owner_actions >= 0);

-- 2. The request-id witness on the entity revision. Both columns are NULL until a witness BUMP writes them (together: the pair CHECK), and the revision they name never exceeds the row's own revision.
ALTER TABLE canonical_revision ADD COLUMN last_request_id TEXT CHECK (last_request_id IS NULL OR (length(last_request_id) BETWEEN 1 AND 200 AND last_request_id NOT GLOB '*[^A-Za-z0-9:._/=+@-]*'));
ALTER TABLE canonical_revision ADD COLUMN last_request_revision INTEGER CHECK (
 (last_request_revision IS NULL AND last_request_id IS NULL) OR (last_request_revision IS NOT NULL AND last_request_id IS NOT NULL AND last_request_revision >= 1 AND last_request_revision <= revision)
);

-- 3. The reversible measurement gate on the provenance control row. NOT NULL with a constant default: the one existing row becomes gate `off`, gate revision 1.
ALTER TABLE film_metadata_provenance_control ADD COLUMN measure_gate TEXT NOT NULL DEFAULT 'off' CHECK (measure_gate IN ('off', 'require'));
ALTER TABLE film_metadata_provenance_control ADD COLUMN measure_gate_revision INTEGER NOT NULL DEFAULT 1 CHECK (measure_gate_revision >= 1);

-- The gate is flipped in both directions and every flip raises measure_gate_revision by exactly one; an update that does not change the gate leaves it alone. (The 0049 triggers still require `revision` to rise by one on EVERY update.)
CREATE TRIGGER film_metadata_provenance_measure_gate BEFORE UPDATE ON film_metadata_provenance_control
WHEN (NEW.measure_gate <> OLD.measure_gate AND NEW.measure_gate_revision <> OLD.measure_gate_revision + 1)
 OR (NEW.measure_gate = OLD.measure_gate AND NEW.measure_gate_revision <> OLD.measure_gate_revision)
BEGIN
 SELECT RAISE(ABORT, 'film_metadata_provenance_measure_gate');
END;

-- 4. Attribution indexes: applied receipts of the scoped operations only (a pending receipt carries no measurement). NULL keys are indexed, so the unattributed bucket and the unknown-coverage bucket (measure_state IS NULL)
-- are index searches too. A query must repeat the partial predicate (state = 'applied' and the scope) to use them.
CREATE INDEX canonical_write_receipt_measure_run ON canonical_write_receipt (origin, measure_run_key, measure_state)
WHERE state = 'applied' AND origin IN ('epg', 'catalog_enrichment', 'metadata_sync', 'dictionary') AND operation IN ('film_facts', 'film_metadata');
CREATE INDEX canonical_write_receipt_measure_gen ON canonical_write_receipt (origin, measure_gen, measure_state)
WHERE state = 'applied' AND origin IN ('epg', 'catalog_enrichment', 'metadata_sync', 'dictionary') AND operation IN ('film_facts', 'film_metadata');

-- 5. Triggers on the receipt table. They fire on a receipt update whatever its kind, and their conditions are evaluated against NEW and OLD only, so a receipt of another kind with NULL measurement is untouched.
-- A receipt insert is always `pending`: it carries no measurement.
CREATE TRIGGER canonical_write_receipt_measure_insert BEFORE INSERT ON canonical_write_receipt
FOR EACH ROW
WHEN NEW.measure_state IS NOT NULL
 OR NEW.measure_reason IS NOT NULL
 OR NEW.measure_mode IS NOT NULL
 OR NEW.measure_control_revision IS NOT NULL
 OR NEW.measure_run_key IS NOT NULL
 OR NEW.measure_gen IS NOT NULL
 OR NEW.measure_fills IS NOT NULL
 OR NEW.measure_adoptions IS NOT NULL
 OR NEW.measure_replacements IS NOT NULL
 OR NEW.measure_agreed IS NOT NULL
 OR NEW.measure_ref_owner_kept IS NOT NULL
 OR NEW.measure_ref_stored_differs IS NOT NULL
 OR NEW.measure_ref_disagreement IS NOT NULL
 OR NEW.measure_ref_anchor_changed IS NOT NULL
 OR NEW.measure_ref_attributed_kept IS NOT NULL
 OR NEW.measure_ref_hold IS NOT NULL
 OR NEW.measure_ref_language_kept IS NOT NULL
 OR NEW.measure_source_absent IS NOT NULL
 OR NEW.measure_same_rank_conflict IS NOT NULL
 OR NEW.measure_agreement_stale IS NOT NULL
 OR NEW.measure_provenance_mismatch IS NOT NULL
 OR NEW.measure_history IS NOT NULL
 OR NEW.measure_owner_actions IS NOT NULL
BEGIN
 SELECT RAISE(ABORT, 'canonical_receipt_measure_shape');
END;

-- SHAPE, IMMUTABILITY and SCOPE. NULL measurement: every measure column NULL. Otherwise the receipt is applied, in the measured scope, and exactly one of the three shapes holds. Once measure_state is set no measure column ever changes.
CREATE TRIGGER canonical_write_receipt_measure_shape BEFORE UPDATE ON canonical_write_receipt
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'canonical_receipt_measure_immutable') WHERE OLD.measure_state IS NOT NULL AND (
   NEW.measure_state IS NOT OLD.measure_state
   OR NEW.measure_reason IS NOT OLD.measure_reason
   OR NEW.measure_mode IS NOT OLD.measure_mode
   OR NEW.measure_control_revision IS NOT OLD.measure_control_revision
   OR NEW.measure_run_key IS NOT OLD.measure_run_key
   OR NEW.measure_gen IS NOT OLD.measure_gen
   OR NEW.measure_fills IS NOT OLD.measure_fills
   OR NEW.measure_adoptions IS NOT OLD.measure_adoptions
   OR NEW.measure_replacements IS NOT OLD.measure_replacements
   OR NEW.measure_agreed IS NOT OLD.measure_agreed
   OR NEW.measure_ref_owner_kept IS NOT OLD.measure_ref_owner_kept
   OR NEW.measure_ref_stored_differs IS NOT OLD.measure_ref_stored_differs
   OR NEW.measure_ref_disagreement IS NOT OLD.measure_ref_disagreement
   OR NEW.measure_ref_anchor_changed IS NOT OLD.measure_ref_anchor_changed
   OR NEW.measure_ref_attributed_kept IS NOT OLD.measure_ref_attributed_kept
   OR NEW.measure_ref_hold IS NOT OLD.measure_ref_hold
   OR NEW.measure_ref_language_kept IS NOT OLD.measure_ref_language_kept
   OR NEW.measure_source_absent IS NOT OLD.measure_source_absent
   OR NEW.measure_same_rank_conflict IS NOT OLD.measure_same_rank_conflict
   OR NEW.measure_agreement_stale IS NOT OLD.measure_agreement_stale
   OR NEW.measure_provenance_mismatch IS NOT OLD.measure_provenance_mismatch
   OR NEW.measure_history IS NOT OLD.measure_history
   OR NEW.measure_owner_actions IS NOT OLD.measure_owner_actions
 );
 SELECT RAISE(ABORT, 'canonical_receipt_measure_shape') WHERE NEW.measure_state IS NULL AND (
   NEW.measure_state IS NOT NULL
   OR NEW.measure_reason IS NOT NULL
   OR NEW.measure_mode IS NOT NULL
   OR NEW.measure_control_revision IS NOT NULL
   OR NEW.measure_run_key IS NOT NULL
   OR NEW.measure_gen IS NOT NULL
   OR NEW.measure_fills IS NOT NULL
   OR NEW.measure_adoptions IS NOT NULL
   OR NEW.measure_replacements IS NOT NULL
   OR NEW.measure_agreed IS NOT NULL
   OR NEW.measure_ref_owner_kept IS NOT NULL
   OR NEW.measure_ref_stored_differs IS NOT NULL
   OR NEW.measure_ref_disagreement IS NOT NULL
   OR NEW.measure_ref_anchor_changed IS NOT NULL
   OR NEW.measure_ref_attributed_kept IS NOT NULL
   OR NEW.measure_ref_hold IS NOT NULL
   OR NEW.measure_ref_language_kept IS NOT NULL
   OR NEW.measure_source_absent IS NOT NULL
   OR NEW.measure_same_rank_conflict IS NOT NULL
   OR NEW.measure_agreement_stale IS NOT NULL
   OR NEW.measure_provenance_mismatch IS NOT NULL
   OR NEW.measure_history IS NOT NULL
   OR NEW.measure_owner_actions IS NOT NULL
 );
 SELECT RAISE(ABORT, 'canonical_receipt_measure_shape') WHERE NEW.measure_state IS NOT NULL AND NEW.state <> 'applied';
 SELECT RAISE(ABORT, 'canonical_receipt_measure_scope') WHERE NEW.measure_state IS NOT NULL AND COALESCE((NEW.origin IN ('epg', 'catalog_enrichment', 'metadata_sync', 'dictionary') AND NEW.operation IN ('film_facts', 'film_metadata')), 0) = 0;
 SELECT RAISE(ABORT, 'canonical_receipt_measure_shape') WHERE NEW.measure_state = 'measured' AND COALESCE((
  (NEW.measure_fills IS NOT NULL
   AND NEW.measure_adoptions IS NOT NULL
   AND NEW.measure_replacements IS NOT NULL
   AND NEW.measure_agreed IS NOT NULL
   AND NEW.measure_ref_owner_kept IS NOT NULL
   AND NEW.measure_ref_stored_differs IS NOT NULL
   AND NEW.measure_ref_disagreement IS NOT NULL
   AND NEW.measure_ref_anchor_changed IS NOT NULL
   AND NEW.measure_ref_attributed_kept IS NOT NULL
   AND NEW.measure_ref_hold IS NOT NULL
   AND NEW.measure_ref_language_kept IS NOT NULL
   AND NEW.measure_source_absent IS NOT NULL
   AND NEW.measure_same_rank_conflict IS NOT NULL
   AND NEW.measure_agreement_stale IS NOT NULL
   AND NEW.measure_provenance_mismatch IS NOT NULL
   AND NEW.measure_history IS NOT NULL
   AND NEW.measure_owner_actions IS NOT NULL)
  AND NEW.measure_mode IN ('enforce', 'hold') AND NEW.measure_control_revision IS NOT NULL AND (NEW.measure_reason IS NULL OR NEW.measure_reason = 'no_metadata')
 ), 0) = 0;
 SELECT RAISE(ABORT, 'canonical_receipt_measure_shape') WHERE NEW.measure_state = 'settled' AND COALESCE((
  (NEW.measure_fills = 0
   AND NEW.measure_adoptions = 0
   AND NEW.measure_replacements = 0
   AND NEW.measure_agreed = 0
   AND NEW.measure_ref_owner_kept = 0
   AND NEW.measure_ref_stored_differs = 0
   AND NEW.measure_ref_disagreement = 0
   AND NEW.measure_ref_anchor_changed = 0
   AND NEW.measure_ref_attributed_kept = 0
   AND NEW.measure_ref_hold = 0
   AND NEW.measure_ref_language_kept = 0
   AND NEW.measure_source_absent = 0
   AND NEW.measure_same_rank_conflict = 0
   AND NEW.measure_agreement_stale = 0
   AND NEW.measure_provenance_mismatch = 0
   AND NEW.measure_history = 0
   AND NEW.measure_owner_actions = 0)
  AND NEW.measure_mode IS NULL AND NEW.measure_control_revision IS NULL AND NEW.measure_run_key IS NULL AND NEW.measure_gen IS NULL AND NEW.measure_reason IS NULL
 ), 0) = 0;
 SELECT RAISE(ABORT, 'canonical_receipt_measure_shape') WHERE NEW.measure_state = 'unmeasured' AND COALESCE((
  (NEW.measure_fills IS NULL
   AND NEW.measure_adoptions IS NULL
   AND NEW.measure_replacements IS NULL
   AND NEW.measure_agreed IS NULL
   AND NEW.measure_ref_owner_kept IS NULL
   AND NEW.measure_ref_stored_differs IS NULL
   AND NEW.measure_ref_disagreement IS NULL
   AND NEW.measure_ref_anchor_changed IS NULL
   AND NEW.measure_ref_attributed_kept IS NULL
   AND NEW.measure_ref_hold IS NULL
   AND NEW.measure_ref_language_kept IS NULL
   AND NEW.measure_source_absent IS NULL
   AND NEW.measure_same_rank_conflict IS NULL
   AND NEW.measure_agreement_stale IS NULL
   AND NEW.measure_provenance_mismatch IS NULL
   AND NEW.measure_history IS NULL
   AND NEW.measure_owner_actions IS NULL)
  AND NEW.measure_reason = 'mode_off' AND NEW.measure_mode = 'off' AND NEW.measure_control_revision IS NOT NULL
 ), 0) = 0;
END;

-- WITNESS, SETTLE, FENCE and GATE. Only a move to `applied` is looked at.
CREATE TRIGGER canonical_write_receipt_measure_witness BEFORE UPDATE ON canonical_write_receipt
FOR EACH ROW
WHEN NEW.state = 'applied' AND OLD.state <> 'applied'
BEGIN
 -- The gate: while `require`, a scoped receipt may not become applied without a measurement (an older Worker's applied UPDATE).
 SELECT RAISE(ABORT, 'canonical_receipt_measure_required') WHERE NEW.measure_state IS NULL AND NEW.origin IN ('epg', 'catalog_enrichment', 'metadata_sync', 'dictionary') AND NEW.operation IN ('film_facts', 'film_metadata')
  AND EXISTS (SELECT 1 FROM film_metadata_provenance_control WHERE id = 1 AND measure_gate = 'require');
 -- A mutation classification: the receipt was pending, its own batch produced exactly the next revision, and the witness names this request at that revision.
 SELECT RAISE(ABORT, 'canonical_receipt_measure_witness') WHERE NEW.measure_state IN ('measured', 'unmeasured') AND COALESCE((
  OLD.state = 'pending' AND NEW.applied_revision = NEW.planned_revision + 1
  AND EXISTS (
   SELECT 1 FROM canonical_revision r
   WHERE r.kind = NEW.target_kind AND r.id = NEW.target_id AND r.revision = NEW.applied_revision
    AND r.last_request_id = NEW.request_id AND r.last_request_revision = NEW.applied_revision
  )
 ), 0) = 0;
 -- A historical settle: no own effect, so it is never a move from `pending`, the planned effect's revision must exist on the target, and a live witness of THIS request at exactly that revision is a real mutation record, never a settle (a stale or unrelated witness is not proof either way).
 SELECT RAISE(ABORT, 'canonical_receipt_measure_settle') WHERE NEW.measure_state = 'settled' AND COALESCE((
  OLD.state IN ('failed', 'unknown') AND NEW.applied_revision = NEW.planned_revision + 1
  AND EXISTS (SELECT 1 FROM canonical_revision r WHERE r.kind = NEW.target_kind AND r.id = NEW.target_id AND r.revision >= NEW.applied_revision)
  AND NOT EXISTS (SELECT 1 FROM canonical_revision w WHERE w.kind = NEW.target_kind AND w.id = NEW.target_id AND w.last_request_id = NEW.request_id AND w.last_request_revision = NEW.applied_revision)
 ), 0) = 0;
 -- The live mode and control revision of the same transaction (the zero vector of a call without metadata included).
 SELECT RAISE(ABORT, 'canonical_receipt_measure_fence') WHERE NEW.measure_state = 'measured' AND NOT EXISTS (
  SELECT 1 FROM film_metadata_provenance_control c WHERE c.id = 1 AND c.mode <> 'off' AND c.mode = NEW.measure_mode AND c.revision = NEW.measure_control_revision
 );
 SELECT RAISE(ABORT, 'canonical_receipt_measure_fence') WHERE NEW.measure_state = 'unmeasured' AND NOT EXISTS (
  SELECT 1 FROM film_metadata_provenance_control c WHERE c.id = 1 AND c.mode = 'off' AND c.mode = NEW.measure_mode AND c.revision = NEW.measure_control_revision
 );
END;

CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade
BEFORE UPDATE OF version ON schema_contract
FOR EACH ROW
WHEN NEW.id = 1 AND NEW.version < OLD.version
BEGIN
 SELECT RAISE(ABORT, 'schema_contract_downgrade');
END;

UPDATE schema_contract
SET version = 62,
    note = 'Schema v62: the inert receipt effect-measurement columns, the revision witness and the reversible measurement gate (all NULL or off until the D3 writer and the D4 gate). Follows a complete version 61.'
WHERE id = 1 AND version = 61;
