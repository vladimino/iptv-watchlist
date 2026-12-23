-- Schema v93: nullable Stage C row fields of the rated-archive candidate and the Diary identity entry (AIR-1007; ADR 0246 Accepted).
-- Number 0093 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO.
-- It follows a complete version 92 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 92, the no-downgrade
-- trigger and both tables exist, and none of the thirteen columns of this file exists. The version becomes 93 and never goes back.
-- The statements between the guard and the version update are migrations/staged/personal-stage-c-fields.sql with comments removed, byte for byte.
-- Compatible additive for data: thirteen nullable columns with CHECKs; no row written, no backfill, index or trigger.
-- With the columns present the already delivered code uses them: the Stage C route reads and writes the fields, and the
-- rated-archive identity step can start a candidate once Stage C is open. A code rollback does not drop a column. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 92)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_rated_candidate')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_diary_identity')
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('personal_rated_candidate') WHERE name IN ('unified_proof_json', 'scheme', 'source_retry_at', 'evidence_due', 'pending_evidence_json', 'retry_of', 'retried_at', 'reasons_json'))
 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('personal_diary_identity') WHERE name IN ('intent_tmdb', 'evidence_due', 'pending_evidence_json', 'admission_envelope_json', 'lid_proof_digest'))
);

ALTER TABLE personal_rated_candidate ADD COLUMN unified_proof_json TEXT CHECK (unified_proof_json IS NULL OR (length(unified_proof_json) BETWEEN 1 AND 4000));
ALTER TABLE personal_rated_candidate ADD COLUMN scheme TEXT CHECK (scheme IS NULL OR scheme IN ('tmdb', 'tmdb_tv'));
ALTER TABLE personal_rated_candidate ADD COLUMN source_retry_at TEXT CHECK (source_retry_at IS NULL OR length(source_retry_at) IN (20, 24));
ALTER TABLE personal_rated_candidate ADD COLUMN evidence_due INTEGER CHECK (evidence_due IS NULL OR evidence_due IN (0, 1));
ALTER TABLE personal_rated_candidate ADD COLUMN pending_evidence_json TEXT CHECK (pending_evidence_json IS NULL OR (length(pending_evidence_json) BETWEEN 1 AND 16000));
ALTER TABLE personal_rated_candidate ADD COLUMN retry_of TEXT CHECK (retry_of IS NULL OR length(retry_of) BETWEEN 1 AND 200);
ALTER TABLE personal_rated_candidate ADD COLUMN retried_at TEXT CHECK (retried_at IS NULL OR length(retried_at) IN (20, 24));
ALTER TABLE personal_rated_candidate ADD COLUMN reasons_json TEXT CHECK (reasons_json IS NULL OR (length(reasons_json) BETWEEN 1 AND 1000));

ALTER TABLE personal_diary_identity ADD COLUMN intent_tmdb TEXT CHECK (intent_tmdb IS NULL OR (length(intent_tmdb) BETWEEN 1 AND 12 AND intent_tmdb GLOB '[1-9]*' AND intent_tmdb NOT GLOB '*[^0-9]*'));
ALTER TABLE personal_diary_identity ADD COLUMN evidence_due INTEGER CHECK (evidence_due IS NULL OR evidence_due IN (0, 1));
ALTER TABLE personal_diary_identity ADD COLUMN pending_evidence_json TEXT CHECK (pending_evidence_json IS NULL OR (length(pending_evidence_json) BETWEEN 1 AND 16000));
ALTER TABLE personal_diary_identity ADD COLUMN admission_envelope_json TEXT CHECK (admission_envelope_json IS NULL OR (length(admission_envelope_json) BETWEEN 1 AND 16000));
ALTER TABLE personal_diary_identity ADD COLUMN lid_proof_digest TEXT CHECK (lid_proof_digest IS NULL OR (length(lid_proof_digest) = 64 AND lid_proof_digest NOT GLOB '*[^0-9a-f]*'));

UPDATE schema_contract
SET version = 93,
    note = 'Schema v93: nullable Stage C row fields of personal_rated_candidate and personal_diary_identity. Follows a complete version 92.'
WHERE id = 1 AND version = 92;
