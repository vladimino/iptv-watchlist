-- Schema v101: the storage of the one-press Letterboxd archive import (AIR-1077; ADR 0292 Accepted, sections 2, 3 and 7).
-- Number 0101 is the next free number on 24 Dec 2026, proposed for the owner to assign with the numbered merge GO.
-- Assignment is not an apply GO. Not applied. NEVER applied by a deploy. Applying it is a separate owner operation approval.
-- It follows a complete version 100 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 100, the no-downgrade
-- trigger exists, the occupancy index of 0100 exists and no object with one of the new names exists.
-- The version becomes 101 and never goes back.
-- Compatible additive: five new STRICT tables, two indexes and one seed row; no existing object or row is touched.
-- No foreign key to film (film merges are resolved through film_redirect). phase, paused_reason, failure_code and reason
-- have no value list, so the writers can add values without a migration. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 100)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'catalog_enrichment_state_occupancy')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('letterboxd_import_job', 'letterboxd_import_film', 'letterboxd_import_unrecognised', 'letterboxd_film_code', 'letterboxd_import_watermark', 'letterboxd_import_job_active', 'letterboxd_import_film_pending'))
);

CREATE TABLE letterboxd_import_job (
 id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
 archive_sha256 TEXT NOT NULL CHECK (length(archive_sha256) = 64),
 generated_at TEXT NOT NULL CHECK (length(generated_at) = 24),
 state TEXT NOT NULL CHECK (state IN ('running', 'paused', 'completed', 'failed')),
 phase TEXT NOT NULL CHECK (length(phase) BETWEEN 1 AND 40),
 instance_id TEXT CHECK (instance_id IS NULL OR length(instance_id) BETWEEN 1 AND 100),
 instance_no INTEGER NOT NULL DEFAULT 0 CHECK (instance_no >= 0),
 d1_statements INTEGER NOT NULL DEFAULT 0 CHECK (d1_statements >= 0),
 paused_reason TEXT CHECK (paused_reason IS NULL OR length(paused_reason) BETWEEN 1 AND 100),
 resume_after TEXT CHECK (resume_after IS NULL OR length(resume_after) = 24),
 failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 100),
 films_total INTEGER NOT NULL DEFAULT 0 CHECK (films_total >= 0),
 new_films_total INTEGER NOT NULL DEFAULT 0 CHECK (new_films_total >= 0),
 new_films_done INTEGER NOT NULL DEFAULT 0 CHECK (new_films_done >= 0),
 new_films_added INTEGER NOT NULL DEFAULT 0 CHECK (new_films_added >= 0),
 ratings_added INTEGER NOT NULL DEFAULT 0 CHECK (ratings_added >= 0),
 ratings_changed INTEGER NOT NULL DEFAULT 0 CHECK (ratings_changed >= 0),
 ratings_removed INTEGER NOT NULL DEFAULT 0 CHECK (ratings_removed >= 0),
 watched_marked INTEGER NOT NULL DEFAULT 0 CHECK (watched_marked >= 0),
 viewings_added INTEGER NOT NULL DEFAULT 0 CHECK (viewings_added >= 0),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 write_started_at TEXT CHECK (write_started_at IS NULL OR length(write_started_at) = 24),
 finished_at TEXT CHECK (finished_at IS NULL OR length(finished_at) = 24),
 CHECK ((state IN ('completed', 'failed')) = (finished_at IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX letterboxd_import_job_active ON letterboxd_import_job ((state IN ('running', 'paused'))) WHERE state IN ('running', 'paused');

CREATE TABLE letterboxd_import_film (
 job_id TEXT NOT NULL REFERENCES letterboxd_import_job(id),
 code TEXT NOT NULL CHECK (length(code) > 0),
 uri TEXT NOT NULL,
 name TEXT NOT NULL,
 year INTEGER,
 watched INTEGER NOT NULL CHECK (watched IN (0, 1)),
 watched_date TEXT CHECK (watched_date IS NULL OR length(watched_date) = 10),
 rating REAL CHECK (rating IS NULL OR (rating >= 0.5 AND rating <= 5 AND rating * 2 = round(rating * 2))),
 viewings_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(viewings_json) AND json_type(viewings_json) = 'array'),
 state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'unrecognised')),
 film_id TEXT CHECK (film_id IS NULL OR length(film_id) > 0),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 identity_json TEXT CHECK (identity_json IS NULL OR (json_valid(identity_json) AND json_type(identity_json) = 'object' AND length(identity_json) <= 64000)),
 PRIMARY KEY (job_id, code)
) STRICT, WITHOUT ROWID;

CREATE INDEX letterboxd_import_film_pending ON letterboxd_import_film (job_id, film_id, code) WHERE state = 'pending';

CREATE TABLE letterboxd_import_unrecognised (
 job_id TEXT NOT NULL REFERENCES letterboxd_import_job(id),
 item_key TEXT NOT NULL CHECK (length(item_key) > 0),
 reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 100),
 file TEXT,
 record INTEGER,
 code TEXT,
 name TEXT,
 year INTEGER,
 PRIMARY KEY (job_id, item_key)
) STRICT, WITHOUT ROWID;

CREATE TABLE letterboxd_film_code (
 code TEXT PRIMARY KEY CHECK (length(code) > 0),
 film_id TEXT NOT NULL CHECK (length(film_id) > 0),
 proved_at TEXT NOT NULL CHECK (length(proved_at) = 24)
) STRICT, WITHOUT ROWID;

CREATE TABLE letterboxd_import_watermark (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 generated_at TEXT NOT NULL CHECK (length(generated_at) = 24)
) STRICT;

INSERT INTO letterboxd_import_watermark (id, generated_at) VALUES (1, '2026-11-08T13:55:00.000Z');

UPDATE schema_contract
SET version = 101,
    note = 'Schema v101: the Letterboxd archive import job, film rows, unrecognised list, code to film relation and last imported archive time. Follows a complete version 100.'
WHERE id = 1 AND version = 100;
