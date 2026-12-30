-- Schema v122: the derived "Airing Rarity" projection (AIR-1269; ADR 0322).
-- The owner assigned number 0122 on 30 Dec 2026. Assignment is not an apply. Not applied. NEVER applied by a deploy.
-- The Controller applies the whole file as one batch (docs/runbooks/airing-rarity-schema-apply.md).
-- It follows a complete version 121 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 121, the no-downgrade
-- trigger exists, the view retired by 0121 is gone and none of the three object names is taken. The version becomes 122
-- and never goes back.
-- From the first CREATE TABLE to the version step the text is migrations/staged/film-airing-rarity.sql without its
-- header comment, byte for byte.
-- Compatible additive: two new empty STRICT tables and one index. No existing object or row is touched and nothing is
-- backfilled. The delivered readers and the maintenance step stay inert until the owner-approved fill.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 121)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'published_film_show')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE lower(name) IN ('film_airing_rarity', 'film_airing_rarity_state', 'film_airing_rarity_by_latest_day'))
);

CREATE TABLE film_airing_rarity (
 film_id TEXT NOT NULL PRIMARY KEY CHECK (length(film_id) > 0),
 recent_days TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(recent_days) AND json_type(recent_days) = 'array'),
 latest_day TEXT CHECK (latest_day IS NULL OR date(latest_day, '+0 days') IS latest_day),
 rare_from TEXT CHECK (rare_from IS NULL OR date(rare_from, '+0 days') IS rare_from),
 stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
 held_episode_at TEXT CHECK (held_episode_at IS NULL OR length(held_episode_at) = 24),
 held_state TEXT CHECK (held_state IS NULL OR held_state IN ('rare', 'not_rare', 'unknown')),
 held_until TEXT CHECK (held_until IS NULL OR date(held_until, '+0 days') IS held_until),
 held_from_day TEXT CHECK (held_from_day IS NULL OR date(held_from_day, '+0 days') IS held_from_day),
 held_previous_day TEXT CHECK (held_previous_day IS NULL OR date(held_previous_day, '+0 days') IS held_previous_day),
 revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
 CHECK (latest_day IS json_extract(recent_days, '$[0]')),
 CHECK (rare_from IS NULL OR latest_day IS NOT NULL),
 CHECK ((held_episode_at IS NULL) = (held_state IS NULL)),
 CHECK (held_state IS NOT NULL OR (held_from_day IS NULL AND held_until IS NULL AND held_previous_day IS NULL)),
 CHECK (held_state IS NULL OR held_state = 'unknown' OR held_from_day IS NOT NULL),
 CHECK ((held_state IS 'rare') = (held_until IS NOT NULL)),
 CHECK (held_previous_day IS NULL OR (held_from_day IS NOT NULL AND held_previous_day < held_from_day))
) STRICT, WITHOUT ROWID;

CREATE INDEX film_airing_rarity_by_latest_day ON film_airing_rarity (latest_day);

CREATE TABLE film_airing_rarity_state (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 fill_started_at TEXT CHECK (fill_started_at IS NULL OR length(fill_started_at) = 24),
 fill_cursor TEXT,
 fill_paged_at TEXT CHECK (fill_paged_at IS NULL OR length(fill_paged_at) = 24),
 fill_completed_at TEXT CHECK (fill_completed_at IS NULL OR length(fill_completed_at) = 24),
 activated_at TEXT CHECK (activated_at IS NULL OR length(activated_at) = 24),
 history_since TEXT CHECK (history_since IS NULL OR date(history_since, '+0 days') IS history_since),
 last_success_at TEXT CHECK (last_success_at IS NULL OR length(last_success_at) = 24),
 maintained_published_at TEXT CHECK (maintained_published_at IS NULL OR length(maintained_published_at) = 24),
 target_published_at TEXT CHECK (target_published_at IS NULL OR length(target_published_at) = 24),
 detect_phase TEXT CHECK (detect_phase IS NULL OR detect_phase IN ('history', 'pinned', 'latest_day', 'stale')),
 detect_cursor TEXT CHECK (detect_cursor IS NULL OR json_valid(detect_cursor)),
 needs_refill INTEGER NOT NULL DEFAULT 0 CHECK (needs_refill IN (0, 1)),
 repair_run TEXT CHECK (repair_run IS NULL OR length(repair_run) > 0),
 repair_epoch INTEGER NOT NULL DEFAULT 0 CHECK (repair_epoch >= 0),
 strict_from_day TEXT CHECK (strict_from_day IS NULL OR date(strict_from_day, '+0 days') IS strict_from_day),
 early_covered_days TEXT CHECK (early_covered_days IS NULL OR (json_valid(early_covered_days) AND json_type(early_covered_days) = 'array')),
 CHECK ((strict_from_day IS NULL) = (early_covered_days IS NULL)),
 CHECK (fill_completed_at IS NULL OR (fill_started_at IS NOT NULL AND fill_paged_at IS NOT NULL AND strict_from_day IS NOT NULL AND history_since IS NOT NULL AND maintained_published_at IS NOT NULL)),
 CHECK (detect_cursor IS NULL OR detect_phase IS NOT NULL),
 CHECK (detect_phase IS NULL OR target_published_at IS NOT NULL)
) STRICT;

UPDATE schema_contract
SET version = 122,
    note = 'Schema v122: the Airing Rarity projection tables. Follows a complete version 121.'
WHERE id = 1 AND version = 121;
