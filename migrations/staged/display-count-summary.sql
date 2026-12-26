-- ADR 0315 decision 1: the one stored summary of display counts. Staged carrier of the DDL only: no version guard and no schema_contract row.
-- The owner assigned number 0115 on 26 Dec 2026. It enters the numbered chain only after 0114 (complete version 114), see migrations/README.md.
-- One row per group, replaced as a whole. Starts empty; the hourly writer fills it. Nothing reads it to choose, order, admit or write work.

CREATE TABLE display_count_summary (
 count_group TEXT PRIMARY KEY CHECK (count_group IN ('catalogue', 'queue')),
 computed_at TEXT NOT NULL CHECK (length(computed_at) = 24),
 profile_version INTEGER,
 counts_json TEXT NOT NULL CHECK (json_valid(counts_json) AND length(counts_json) <= 4000)
) STRICT, WITHOUT ROWID;
