-- Schema v124: retirement of the unread prediction tables prediction_current and prediction_history of 0001 and prediction_queue of 0007
-- (AIR-893; ADR 0245 decisions 10 and 12).
-- The owner assigned number 0124 on 31 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (docs/runbooks/v1-prediction-tables-retirement-0124-apply.md).
-- It follows a complete version 123 and refuses anything else before an object is dropped: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects. The refusal covers: a version other than 123, a missing
-- no-downgrade trigger, a missing table of the three (a partial or repeated apply), any index or trigger on them other than
-- the primary key indexes and the three 0109 closing triggers of prediction_queue, and any other object whose SQL names one of
-- them in any letter case (a view, a trigger or a foreign key).
-- Rows do NOT refuse the apply: they are dropped without an archive, and only a whole-database Time Travel restore brings them back.
-- The R2 objects the rows name are not touched.
-- The Worker must be at the AIR-893 code that no longer lists prediction_queue as required BEFORE this file is applied.
-- The version becomes 124 and never goes back.
-- No LIKE or GLOB pattern and no pragma table function (see 0054).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 123)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('prediction_current', 'prediction_history', 'prediction_queue')) = 3
 AND NOT EXISTS (
  SELECT 1 FROM sqlite_master
  WHERE name NOT IN ('prediction_current', 'prediction_history', 'prediction_queue', 'prediction_serving_closes_prediction_queue_insert', 'prediction_serving_closes_prediction_queue_update', 'prediction_serving_closes_prediction_queue_delete')
  AND sql IS NOT NULL
  AND (
   tbl_name IN ('prediction_current', 'prediction_history', 'prediction_queue')
   OR instr(lower(sql), 'prediction_current') > 0
   OR instr(lower(sql), 'prediction_history') > 0
   OR instr(lower(sql), 'prediction_queue') > 0
  )
 )
);

DROP TABLE prediction_current;
DROP TABLE prediction_history;
DROP TABLE prediction_queue;

UPDATE schema_contract
SET version = 124,
    note = 'Schema v124: the unread prediction_current, prediction_history and prediction_queue tables are retired. Follows a complete version 123.'
WHERE id = 1 AND version = 123;
