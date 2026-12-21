-- STAGED CARRIER of nullable personal_sync_run.working_json (ADR 0246 Stage C, AIR-913).
-- The owner assigned 0089 on 21 Dec 2026. The admission is migrations/0089_personal_sync_run_working.sql.
-- This file stays the byte source of the DDL and writes no schema_contract row. A deploy does not apply it.
-- Applying it to production D1 is a separate owner L3 GO. Additive in-flight payload of the live ratings run.
-- Typed `personal_sync_run` columns remain the control authority (state, lease, checkpoint, outcome).
-- `working_json` holds the remaining fields the live Letterboxd Sync still reads (`slotKey`, diary/removal
-- summaries, `pageChanges`, `recent`, `pendingEvents`). Isolation stays in `isolation_json` (4000).
-- A Stage C writer that finds the column absent fails closed and never falls back to the fenced
-- `letterboxd/ratings/run.json` document.

ALTER TABLE personal_sync_run ADD COLUMN working_json TEXT CHECK (working_json IS NULL OR (length(working_json) BETWEEN 1 AND 1500000));
