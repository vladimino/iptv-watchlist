-- Schema v83 (AIR-951): the Letterboxd resource-class cooldown carrier (ADR 0260, Accepted, option B; dormant).
-- The Product Owner assigned the number 0083 on 16 Dec 2026 (https://github.com/vladimino/iptv-watchlist/pull/1662#issuecomment-7776531359); assignment authorizes no apply and no activation.
-- It follows a complete version 82. It refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check rejects, unless the contract
-- is exactly version 82, the no-downgrade trigger exists, upstream_cooldown, both of its triggers and upstream_coordination match their legacy definitions (whitespace-collapsed), nothing else is attached
-- to either table (index, trigger, view or foreign key), and no rebuild table or resource_isolation column exists. A deploy does not apply it.
-- Applying it widens the upstream_cooldown scope CHECK by the two Letterboxd cooldown keys (rows copied unchanged, both triggers recreated) and adds upstream_coordination.resource_isolation, default 'off'. It creates no class row
-- and turns nothing on: the owner switch is a separate operation that cites a dated passive evidence report. The version becomes 83 and never goes back.
-- The statements after the guard are migrations/staged/upstream-cooldown-resource-class.sql with comments removed, byte for byte.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 82)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND trim(replace(replace(replace(replace(replace(replace((SELECT sql FROM sqlite_master WHERE name = 'upstream_cooldown'), char(13), ' '), char(10), ' '), char(9), ' '), '  ', ' '), '  ', ' '), '  ', ' ')) = 'CREATE TABLE upstream_cooldown ( scope TEXT PRIMARY KEY CHECK (scope IN (''tmdb'', ''letterboxd'', ''wikidata'')), until_at INTEGER NOT NULL CHECK (until_at >= 0), reason TEXT NOT NULL CHECK (reason IN (''rate_limited'', ''challenge'', ''forbidden'')), retry_after_s INTEGER CHECK (retry_after_s IS NULL OR retry_after_s >= 0), set_by TEXT NOT NULL, updated_at INTEGER NOT NULL CHECK (updated_at >= 0) )'
 AND trim(replace(replace(replace(replace(replace(replace((SELECT sql FROM sqlite_master WHERE name = 'upstream_cooldown_monotonic'), char(13), ' '), char(10), ' '), char(9), ' '), '  ', ' '), '  ', ' '), '  ', ' ')) = 'CREATE TRIGGER upstream_cooldown_monotonic BEFORE UPDATE ON upstream_cooldown WHEN NEW.until_at < OLD.until_at BEGIN SELECT RAISE(ABORT, ''upstream_cooldown_shortened''); END'
 AND trim(replace(replace(replace(replace(replace(replace((SELECT sql FROM sqlite_master WHERE name = 'upstream_cooldown_no_delete'), char(13), ' '), char(10), ' '), char(9), ' '), '  ', ' '), '  ', ' '), '  ', ' ')) = 'CREATE TRIGGER upstream_cooldown_no_delete BEFORE DELETE ON upstream_cooldown BEGIN SELECT RAISE(ABORT, ''upstream_cooldown_no_delete''); END'
 AND trim(replace(replace(replace(replace(replace(replace((SELECT sql FROM sqlite_master WHERE name = 'upstream_coordination'), char(13), ' '), char(10), ' '), char(9), ' '), '  ', ' '), '  ', ' '), '  ', ' ')) = 'CREATE TABLE upstream_coordination ( id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN (''off'', ''observe'', ''enforce'')), revision INTEGER NOT NULL CHECK (revision >= 1), updated_at INTEGER NOT NULL CHECK (updated_at >= 0) )'
 AND (SELECT COUNT(*) FROM sqlite_master WHERE tbl_name = 'upstream_cooldown') = 4
 AND (SELECT COUNT(*) FROM sqlite_master WHERE tbl_name = 'upstream_coordination') = 1
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'upstream_cooldown_next')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE tbl_name NOT IN ('upstream_cooldown', 'upstream_coordination') AND (type IN ('trigger', 'view', 'index') OR sql LIKE '%REFERENCES%upstream_co%') AND (sql LIKE '%upstream_cooldown%' OR sql LIKE '%upstream_coordination%'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master m WHERE m.type = 'table' AND m.tbl_name NOT IN ('upstream_cooldown', 'upstream_coordination') AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f WHERE lower(f."table") IN ('upstream_cooldown', 'upstream_coordination')))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'view' AND (sql LIKE '%upstream_cooldown%' OR sql LIKE '%upstream_coordination%'))
);

CREATE TABLE upstream_cooldown_next (
 scope TEXT PRIMARY KEY CHECK (scope IN ('tmdb', 'letterboxd', 'letterboxd:diary', 'letterboxd:watchlist', 'wikidata')),
 until_at INTEGER NOT NULL CHECK (until_at >= 0),
 reason TEXT NOT NULL CHECK (reason IN ('rate_limited', 'challenge', 'forbidden')),
 retry_after_s INTEGER CHECK (retry_after_s IS NULL OR retry_after_s >= 0),
 set_by TEXT NOT NULL,
 updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

INSERT INTO upstream_cooldown_next (scope, until_at, reason, retry_after_s, set_by, updated_at)
SELECT scope, until_at, reason, retry_after_s, set_by, updated_at FROM upstream_cooldown;

DROP TABLE upstream_cooldown;
ALTER TABLE upstream_cooldown_next RENAME TO upstream_cooldown;

CREATE TRIGGER upstream_cooldown_monotonic BEFORE UPDATE ON upstream_cooldown
WHEN NEW.until_at < OLD.until_at
BEGIN
 SELECT RAISE(ABORT, 'upstream_cooldown_shortened');
END;

CREATE TRIGGER upstream_cooldown_no_delete BEFORE DELETE ON upstream_cooldown
BEGIN
 SELECT RAISE(ABORT, 'upstream_cooldown_no_delete');
END;

ALTER TABLE upstream_coordination ADD COLUMN resource_isolation TEXT NOT NULL DEFAULT 'off' CHECK (resource_isolation IN ('off', 'on'));

UPDATE schema_contract
SET version = 83,
    note = 'Schema v83: Letterboxd resource-class cooldown carrier (upstream_cooldown scope CHECK widened by letterboxd:diary and letterboxd:watchlist, upstream_coordination.resource_isolation default off). Inert: no class row exists and the switch is off. Follows a complete version 82.'
WHERE id = 1 AND version = 82;
