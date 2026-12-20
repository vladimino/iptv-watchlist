-- STAGED, UNNUMBERED, NOT APPLIED (ADR 0246 Stage C). Additive in-flight payload of the live ratings run.
-- Typed `personal_sync_run` columns remain the control authority (state, lease, checkpoint, outcome).
-- `working_json` holds the remaining fields the live Letterboxd Sync still reads (`slotKey`, diary/removal
-- summaries, `pageChanges`, `recent`, `pendingEvents`). Isolation stays in `isolation_json` (4000).
-- This file reserves NO migration number and writes NO `schema_contract` row. Under the global D1 schema
-- delivery gate it enters the numbered chain only after the owner assigns the next free number; production
-- apply is a separate owner GO. A deploy does not apply it. A Stage C writer that finds the column absent
-- fails closed and never falls back to the fenced `letterboxd/ratings/run.json` document.

ALTER TABLE personal_sync_run ADD COLUMN working_json TEXT CHECK (working_json IS NULL OR (length(working_json) BETWEEN 1 AND 1500000));
