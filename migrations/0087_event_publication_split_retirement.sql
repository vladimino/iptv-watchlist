-- Schema v87: physical DROP of the retired 0057 Events publication split (AIR-800; ADR 0240 decision 10).
-- Expected next number after applied 0086. The Product Owner assigns the number; assignment is not an apply GO.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO after the Worker that treats a proven
-- post-57 absence as `absent` (not `invalid`) is serving at 100%. A code rollback does not restore the objects.
--
-- Live L0 (20 Dec 2026): event_publication COUNT=0 (no sqlite_sequence row); pub_mode NULL on every
-- letterboxd_slot (112), canonical_producer_outcome (33) and catalog_enrichment_tick (12655) row;
-- R2 events/pub/ empty; EVENTS_PUBLICATION already absent from Worker iptv settings. The file re-checks
-- emptiness at apply time. No Cloudflare flag write, no R2 delete, no C2 reverse.
--
-- It follows a complete version 86 and refuses anything else before an object is dropped: the first
-- statement inserts a row that CHECK (id = 1) forbids and so aborts the file. The refusal also covers
-- any event_publication row, any non-NULL pub_mode, a missing expected 0057 object, a second apply,
-- and any extra sqlite_master object that names event_publication (a view, foreign key, extra index
-- or trigger). The three freeze triggers are dropped first so ALTER TABLE DROP COLUMN pub_mode is
-- not blocked by UPDATE OF pub_mode. DROP TABLE event_publication then removes the table, the type
-- index and the three table triggers. Version never goes down. Rollback is Time Travel of the whole
-- database under a separate GO, not a downgrade file. Identifiers only; no LIKE or GLOB pattern and
-- no pragma table function (D1 SQLITE_AUTH). AIR-801 keeps the Canonical Producer outcome transport
-- ack columns; this file does not touch them.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 86)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'event_publication') = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'event_publication_by_type' AND tbl_name = 'event_publication') = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'event_publication_insert_conflict' AND tbl_name = 'event_publication') = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'event_publication_no_update' AND tbl_name = 'event_publication') = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'event_publication_no_delete' AND tbl_name = 'event_publication') = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'letterboxd_slot_pub_mode_frozen' AND tbl_name = 'letterboxd_slot') = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'pub_mode_frozen_producer_outcome' AND tbl_name = 'canonical_producer_outcome') = 1
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'catalog_enrichment_tick_pub_mode_frozen' AND tbl_name = 'catalog_enrichment_tick') = 1
 AND (SELECT COUNT(*) FROM event_publication) = 0
 AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'event_publication')
 AND (SELECT COUNT(*) FROM letterboxd_slot WHERE pub_mode IS NOT NULL) = 0
 AND (SELECT COUNT(*) FROM canonical_producer_outcome WHERE pub_mode IS NOT NULL) = 0
 AND (SELECT COUNT(*) FROM catalog_enrichment_tick WHERE pub_mode IS NOT NULL) = 0
 AND instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'letterboxd_slot'), 'pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2)') > 0
 AND instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'canonical_producer_outcome'), 'pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2)') > 0
 AND instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_tick'), 'pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2)') > 0
 AND NOT EXISTS (
  SELECT 1 FROM sqlite_master
  WHERE (
    (tbl_name = 'event_publication' AND type <> 'table' AND sql IS NOT NULL
     AND name NOT IN ('event_publication_by_type', 'event_publication_insert_conflict', 'event_publication_no_update', 'event_publication_no_delete'))
    OR (NOT (name IN (
      'event_publication', 'event_publication_by_type',
      'event_publication_insert_conflict', 'event_publication_no_update', 'event_publication_no_delete'
    )) AND instr(lower(sql), 'event_publication') > 0)
  )
 )
);

DROP TRIGGER letterboxd_slot_pub_mode_frozen;
DROP TRIGGER pub_mode_frozen_producer_outcome;
DROP TRIGGER catalog_enrichment_tick_pub_mode_frozen;

ALTER TABLE letterboxd_slot DROP COLUMN pub_mode;
ALTER TABLE canonical_producer_outcome DROP COLUMN pub_mode;
ALTER TABLE catalog_enrichment_tick DROP COLUMN pub_mode;

DROP TABLE event_publication;

UPDATE schema_contract
SET version = 87,
    note = 'Schema v87: the retired 0057 event_publication split is dropped (empty table, empty pub_mode, empty events/pub). Version 87 follows a complete version 86.'
WHERE id = 1 AND version = 86;
