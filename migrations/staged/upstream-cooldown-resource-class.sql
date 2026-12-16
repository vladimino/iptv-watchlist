-- STAGED, UNNUMBERED, NOT APPLIED (AIR-951; ADR 0260, Accepted, option B). The schema carrier of the dormant Letterboxd resource-class cooldown. It reserves NO number and writes NO
-- schema_contract row: under the global D1 schema delivery gate (from migration 0068) it enters the numbered chain only after the owner assigns the next free number and approves
-- the exact apply; the responsible stream then adds the exact predecessor guard and the monotonic version raise. A deploy does not apply it.
--
-- 1. `upstream_cooldown` is rebuilt because SQLite cannot widen a CHECK: the scope CHECK adds the two Letterboxd cooldown keys `letterboxd:diary` and `letterboxd:watchlist` (ADR 0260
--    decision 1; the three access scopes are unchanged and `letterboxd` stays the GENERAL key). Every existing row is copied byte for byte; both triggers (monotonic, no delete) are
--    recreated; no class row is created.
-- 2. `upstream_coordination.resource_isolation` ('off' | 'on', default 'off') is the owner-controlled switch of decision 7. Existing rows (and an absent row) read as `off`.
--
-- INERT after apply: with the switch `off`, nothing writes a class row; reads enforce any class row that exists. Turning the switch on is a separate owner operation that cites a dated
-- passive evidence report (scripts/upstream-cooldown-evidence-report.mjs) and is not part of this file.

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
