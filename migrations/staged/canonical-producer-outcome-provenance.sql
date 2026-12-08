-- STAGED, UNNUMBERED, NOT IN THE ACTIVE CHAIN (global D1 schema delivery policy from 0068). Additive payload carrier for the
-- measured EPG outcome freeze of ADR 0244 decision 20 (AIR-727 node D3, review P1.1): one nullable JSON column on the EXISTING
-- immutable outcome row, computed by SQL inside the outcome's own batch (`lineageProvenanceSql` in
-- src/canonical-receipt-measure.js) — no freeze, observation or accumulator table. It follows a complete version 71 and refuses
-- anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check
-- rejects, and so aborts the file. The provisional version becomes 72 and never goes down. This file reserves NO number: it enters the
-- numbered chain only through the cross-stream schema delivery Controller, after every earlier migration is reconciled and the
-- exact apply is owner-approved; the guard below (predecessor 71, provisional version 72) is then re-pinned to the then-actual predecessor (AIR-727 preparation, 8 Dec 2026).
-- INERT: not applied by any deploy. Until it is applied, outcome rows keep NULL payload = unknown coverage (never recomputed
-- from caller timestamps), and the outcome schema probe proves the legacy shape.
--
--  1. canonical_producer_outcome.provenance_json (nullable TEXT, valid JSON when present):
--     {"v":1,"cumulative":{buckets+counters},"previous":<prior cumulative>|null} — the lineage's cumulative measured freeze at
--     this outcome's batch, and the previous outcome's stored cumulative beside it. Written once by the INSERT ... SELECT that
--     creates the row; the immutability trigger below refuses every later change.
--  2. canonical_producer_outcome_lineage index on (programme_run_id, input_generation, at, id): the bounded lineage report window.
--  3. canonical_producer_outcome_provenance_immutable: the payload never changes after the insert (delivery moves only
--     state/attempts/next_attempt_at).
--
-- Nothing is written to any table: no row, no backfill. The only row that changes is the single schema_contract row.
-- Identifiers and bounded integers only. No LIKE or GLOB pattern beyond the short ones below (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 71)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_outcome' AND sql NOT LIKE '%provenance_json%')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'canonical_producer_outcome_lineage' OR name = 'canonical_producer_outcome_provenance_immutable')
);

ALTER TABLE canonical_producer_outcome ADD COLUMN provenance_json TEXT CHECK (provenance_json IS NULL OR json_valid(provenance_json) IS 1);

CREATE INDEX canonical_producer_outcome_lineage ON canonical_producer_outcome (programme_run_id, input_generation, at, id);

CREATE TRIGGER canonical_producer_outcome_provenance_immutable
BEFORE UPDATE OF provenance_json ON canonical_producer_outcome
FOR EACH ROW
WHEN NEW.provenance_json IS NOT OLD.provenance_json
BEGIN
 SELECT RAISE(ABORT, 'canonical_producer_outcome_provenance_immutable');
END;

UPDATE schema_contract
SET version = 72,
    note = 'Schema v72 (provisional staged): canonical_producer_outcome.provenance_json measured-freeze payload with its lineage index and immutability trigger; inert, no row written. Version 72 follows a complete version 71.'
WHERE id = 1 AND version = 71;
