-- Schema v99: the five stage 1 Notification Center tables (AIR-1068; ADR 0291 Accepted, section 7).
-- Number 0099 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 98 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 98, the no-downgrade
-- trigger exists, the index of 0098 exists and no object with one of the new names exists.
-- The version becomes 99 and never goes back.
-- Compatible additive: five new empty STRICT tables and two indexes; no existing object or row is touched. No backfill.
-- No foreign key to film or person (ADR 0291: merges are resolved through redirects). kind has no CHECK list, so stage 2
-- alters none of these tables. person_subscription is stage 2 and is not here. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 98)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'person_key_claim_by_person')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('film_show_episode', 'notification', 'notification_reason', 'notification_setting', 'notification_pass', 'notification_feed', 'notification_unread'))
);

CREATE TABLE film_show_episode (
 film_id TEXT PRIMARY KEY CHECK (length(film_id) > 0),
 episode_at TEXT NOT NULL CHECK (length(episode_at) = 24),
 silent INTEGER NOT NULL CHECK (silent IN (0, 1)),
 last_show_start_ms INTEGER NOT NULL CHECK (last_show_start_ms >= 0),
 merged_episode_ats TEXT CHECK (merged_episode_ats IS NULL OR (json_valid(merged_episode_ats) AND json_type(merged_episode_ats) = 'array'))
) STRICT;

CREATE TABLE notification (
 id INTEGER PRIMARY KEY,
 film_id TEXT NOT NULL CHECK (length(film_id) > 0),
 episode_at TEXT NOT NULL CHECK (length(episode_at) = 24),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24),
 read_at TEXT CHECK (read_at IS NULL OR length(read_at) = 24),
 UNIQUE (film_id, episode_at)
) STRICT;

CREATE INDEX notification_feed ON notification (created_at, id);

CREATE INDEX notification_unread ON notification (id) WHERE read_at IS NULL;

CREATE TABLE notification_reason (
 notification_id INTEGER NOT NULL REFERENCES notification(id),
 kind TEXT NOT NULL CHECK (length(kind) > 0),
 subject_id TEXT NOT NULL,
 added_at TEXT NOT NULL CHECK (length(added_at) = 24),
 details_json TEXT NOT NULL CHECK (json_valid(details_json)),
 PRIMARY KEY (notification_id, kind, subject_id)
) STRICT;

CREATE TABLE notification_setting (
 kind TEXT PRIMARY KEY CHECK (length(kind) > 0),
 enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
 enabled_at TEXT CHECK (enabled_at IS NULL OR length(enabled_at) = 24)
) STRICT;

CREATE TABLE notification_pass (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 baseline_at TEXT NOT NULL CHECK (length(baseline_at) = 24),
 last_success_at TEXT NOT NULL CHECK (length(last_success_at) = 24)
) STRICT;

UPDATE schema_contract
SET version = 99,
    note = 'Schema v99: the five stage 1 Notification Center tables of ADR 0291. Follows a complete version 98.'
WHERE id = 1 AND version = 98;
