-- STAGED CARRIER of the nullable Stage C row fields of the rated-archive candidate and the Diary identity entry (ADR 0246 Stage C, AIR-1007):
-- the byte source of numbered migration 0093_personal_stage_c_fields.sql. NOT APPLIED.
-- The owner assigned 0093 on 22 Dec 2026. Assignment is not an apply GO. A deploy does not apply either file.
-- This file writes no schema_contract row; the numbered file adds the guard and the version step around exactly these statements.
-- Additive columns only: no backfill, no row written. While they are absent the Worker reads and writes the rows as before
-- and the rated-archive identity step starts no candidate.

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
