-- Schema v65: ONE additive partial expression index that makes the owed per-tick Catalog Enrichment delivery indexed (AIR-737 slice (a), ADR 0240 decision 2 "indexed pending reachability").
-- INERT: this file is in the repository and is NOT applied to any database by a deploy. Applying it to production D1 is a separate owner GO (see the deployment runbook section on per-tick delivery).
-- It follows a complete version 64 and refuses anything else before the index is created: the first statement inserts a schema_contract row with id 0, which the id check rejects, and so aborts the file.
-- The version becomes 65 and never goes down. The number is the next free one on main at the time of writing; an open file that also uses 0065 is renumbered by whichever lands second.
--
-- Nothing is written to any table: no row, no marker, no trigger and no table changes. The only new object is the index; the only row that changes is the single schema_contract row.
-- No query text of the Worker changes. deliverTicks (src/catalog-enrichment-store.js) already reads
--   WHERE state IN ('finished','stopped') AND delivered_at IS NULL AND finished_at IS NOT NULL AND <due> <= ? ORDER BY <due>, tick_id LIMIT ?
-- and the planner starts to SEARCH this index instead of scanning and sorting the whole retained tick table. <due> is the due time in epoch milliseconds: the finish instant plus
-- delivery_attempts times the one-hour retry back-off (DELIVERY_RETRY_MS = 3600000). The index is PARTIAL on exactly the terminal, undelivered, finished predicate, so a delivered row leaves it
-- (every index entry is a D1 rows_written) and the indexed set is the set of rows that still owe an Event. The index expression must stay equal to DUE_MS in the Worker; the test pins both.
-- Identifiers and bounded integers only. No LIKE or GLOB pattern (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 64)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_tick')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'catalog_enrichment_tick_pending_due')
);

CREATE INDEX catalog_enrichment_tick_pending_due ON catalog_enrichment_tick (
 (CAST(strftime('%s', finished_at) AS INTEGER) * 1000 + CAST(substr(finished_at, 21, 3) AS INTEGER) + delivery_attempts * 3600000),
 tick_id
) WHERE state IN ('finished', 'stopped') AND delivered_at IS NULL AND finished_at IS NOT NULL;

UPDATE schema_contract
SET version = 65,
    note = 'Schema v65: catalog_enrichment_tick_pending_due, a partial expression index over the due time of owed per-tick deliveries, no data change. Version 65 follows a complete version 64.'
WHERE id = 1 AND version = 64;
