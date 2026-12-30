-- AIR-1269 (ADR 0322, Accepted): the derived per-Film "Airing Rarity" projection. STAGED: not part of the numbered chain, applied by no deploy. The numbered file
-- that admits it adds the version guard and the version raise; this file writes no schema_contract row, no row of its own tables and backfills nothing.
--  film_airing_rarity        one row per canonical Film with at least one airing day, or with an episode snapshot. No slot, channel or title is copied.
--  film_airing_rarity_state  at most one row: fill, detection, reliability, coverage and history-repair control. No row means the projection is not filled.
-- No foreign key to film: a merge does not touch this table (the maintenance step folds a retired id into its survivor afterwards). The window, the threshold and
-- the coverage minimum are not constraints here. Columns and invariants: docs/reference/data/d1-schema.md.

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
