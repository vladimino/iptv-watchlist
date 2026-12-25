-- Schema v106: the airing history of ADR 0298 (Accepted; AIR-1132): one compact row per broadcast slot.
-- The owner assigned number 0106 on 25 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval.
-- It follows a complete version 105 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 105, the no-downgrade
-- trigger exists, the table person_subscription of 0105 and the table published_epg_show exist and none of the new names
-- is taken.
-- The version becomes 106 and never goes back.
-- Compatible additive: one new empty STRICT table and two indexes; no existing object or row is touched. No backfill.
-- No CHECK constraint on purpose: a refused history row must never read as a refused publication fence.
-- No foreign key to film: reads resolve canonical_film_id through film_redirect. Nothing deletes from the table.
-- Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 105)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person_subscription')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_show')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('airing_history', 'airing_history_by_film', 'airing_history_by_start'))
);

CREATE TABLE airing_history (
 channel_id TEXT NOT NULL,
 start_ms INTEGER NOT NULL,
 end_ms INTEGER,
 channel TEXT,
 epg_title TEXT,
 basis TEXT,
 film_id TEXT NOT NULL,
 source_lid TEXT,
 source_tmdb TEXT,
 canonical_film_id TEXT,
 PRIMARY KEY (channel_id, start_ms)
) STRICT, WITHOUT ROWID;

CREATE INDEX airing_history_by_film ON airing_history (canonical_film_id, start_ms);

CREATE INDEX airing_history_by_start ON airing_history (start_ms);

UPDATE schema_contract
SET version = 106,
    note = 'Schema v106: the airing history of ADR 0298. Follows a complete version 105.'
WHERE id = 1 AND version = 105;
