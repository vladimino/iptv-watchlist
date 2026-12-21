-- Schema v91: nullable published_epg_generation.discovery_replayed_at (AIR-976; ADR 0267 Accepted, option A).
-- Number 0091 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO.
-- Predecessor 0090 is already applied to production D1 and independently Controller-accepted.
-- It follows a complete version 90 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 90, the no-downgrade
-- trigger and published_epg_generation exist, and discovery_replayed_at is absent. The version becomes 91 and never goes back.
-- The statement below is migrations/staged/discovery-replayed-mark.sql with comments removed, byte for byte.
-- Compatible additive: one nullable column. Writes no row, adds no index, CHECK or trigger, and backfills nothing. No quiet window.
-- With the column present the already delivered code starts to behave as ADR 0267 describes: Discovery can write the write-once mark
-- under its lease after a real replay lap, and a later pin with a marked predecessor carries that predecessor's slots until it replays.
-- A code rollback does not drop the column or clear a mark. Identifiers and the short LIKE pattern of this guard only (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 90)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_generation')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_generation' AND sql LIKE '%discovery_replayed_at%')
);

ALTER TABLE published_epg_generation ADD COLUMN discovery_replayed_at TEXT;

UPDATE schema_contract
SET version = 91,
    note = 'Schema v91: nullable published_epg_generation.discovery_replayed_at, the write-once mark that the pinned programme run completed its Discovery replay. Follows a complete version 90.'
WHERE id = 1 AND version = 90;
