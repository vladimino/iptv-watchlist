-- Schema v104: retirement of the legacy enrichment projector residue (AIR-1065; AIR-872 step F3; ADR 0155, ADR 0237 decision 8, ADR 0289).
-- Drops projector_window (0018), projection_state and projection_fence (0004) and deletes the row projection='enrichment' of
-- projection_run. The table projection_run is live shared infrastructure and stays, with every other row.
-- The owner assigned number 0104 on 24 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- It follows a complete version 103 and refuses anything else before anything changes: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects. The refusal covers: a version other than 103, a missing
-- no-downgrade trigger, a missing table or column of the predecessor shape (a partial or repeated apply), a projector_window
-- that is not exactly one row or whose row is requested or held and not yet expired, any row in projection_fence, a live
-- enrichment lease (a lease_id whose lease_until is in the future or unreadable), an explicit index or trigger on a dropped
-- table, and any other object whose SQL names a dropped table in any letter case (a view, a trigger or a foreign key).
-- The rows of projection_state are deliberately not counted against a pin: nothing reads them (AIR-1063).
-- The version becomes 104 and never goes back.
-- Destructive: three tables, the implicit primary key index of projection_state, all their rows and at most one
-- projection_run row are removed. Recreating the objects (a new numbered file, never a downgrade) gives back empty tables.
-- No LIKE or GLOB pattern and no pragma table function (see 0054).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 103)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('projector_window', 'projection_state', 'projection_fence', 'projection_run')) = 4
 AND (SELECT COUNT(*) FROM (SELECT projection, kind, id, change_key, projected_at FROM projection_state LIMIT 0)) = 0
 AND (SELECT COUNT(*) FROM (SELECT projection, lease_id, lease_until, attempt_gen FROM projection_run LIMIT 0)) = 0
 AND (SELECT COUNT(*) FROM projector_window) = 1
 AND NOT EXISTS (
  SELECT 1 FROM projector_window
  WHERE state <> 'idle' AND expires_at > CAST(strftime('%s', 'now') AS INTEGER) * 1000
 )
 AND (SELECT COUNT(held) FROM projection_fence) = 0
 AND NOT EXISTS (
  SELECT 1 FROM projection_run
  WHERE projection = 'enrichment' AND lease_id IS NOT NULL
    AND (julianday(lease_until) IS NULL OR julianday(lease_until) > julianday('now'))
 )
 AND NOT EXISTS (
  SELECT 1 FROM sqlite_master
  WHERE (
    (tbl_name IN ('projector_window', 'projection_state', 'projection_fence') AND type <> 'table' AND sql IS NOT NULL)
    OR (tbl_name NOT IN ('projector_window', 'projection_state', 'projection_fence')
        AND (instr(lower(sql), 'projector_window') > 0 OR instr(lower(sql), 'projection_state') > 0 OR instr(lower(sql), 'projection_fence') > 0))
  )
 )
);

DELETE FROM projection_run WHERE projection = 'enrichment';

DROP TABLE projector_window;
DROP TABLE projection_state;
DROP TABLE projection_fence;

UPDATE schema_contract
SET version = 104,
    note = 'Schema v104: the legacy projector tables and the enrichment row of projection_run are retired. Follows a complete version 103.'
WHERE id = 1 AND version = 103;
