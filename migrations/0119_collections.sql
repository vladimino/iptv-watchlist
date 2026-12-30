-- Schema v119: the relational objects of the Collections domain (AIR-1258; ADR 0321).
-- The owner assigned number 0119 on 30 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- The Controller applies the whole file as one batch (docs/runbooks/collections-schema-apply.md).
-- It follows a complete version 118 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 118, the no-downgrade
-- trigger, the index person_record_alias_original of 0118 and the table film exist and no object whose name starts with
-- "collection" exists. The version becomes 119 and never goes back.
-- Compatible additive: eleven new empty STRICT tables with their indexes and triggers. No existing object or row is touched,
-- and no code reads or writes them yet.
-- Composition is derived (ADR 0321, decision 2): there is no membership table and no progress counter. Rows that name a Film
-- reference film WITHOUT cascade, so a merge path that forgets them fails instead of losing them. Rows a collection owns
-- follow it by ON DELETE CASCADE; a source and a global exclusion belong to no collection and stay.
-- film_tmdb_collection (a TMDB franchise, 0117) is unrelated.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 118)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'person_record_alias_original')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE substr(name, 1, 10) = 'collection')
);

CREATE TABLE collection (
 id TEXT PRIMARY KEY CHECK (id GLOB 'collection:?*' AND length(id) <= 200),
 name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT, WITHOUT ROWID;

-- One logical publication, whatever its editions.
CREATE TABLE collection_source (
 source_key TEXT PRIMARY KEY CHECK (length(source_key) BETWEEN 1 AND 200),
 name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 300),
 url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2000),
 created_at TEXT NOT NULL CHECK (length(created_at) = 24)
) STRICT, WITHOUT ROWID;

-- A source put a Film into a collection. No rank. Only a Film merge changes film_id; nothing else changes a row.
CREATE TABLE collection_recommendation (
 collection_id TEXT NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
 film_id TEXT NOT NULL REFERENCES film(id),
 source_key TEXT NOT NULL REFERENCES collection_source(source_key),
 added_at TEXT NOT NULL CHECK (length(added_at) = 24),
 PRIMARY KEY (collection_id, film_id, source_key)
) STRICT, WITHOUT ROWID;
CREATE INDEX collection_recommendation_by_film ON collection_recommendation (film_id, collection_id);

-- The owner added a Film. It is not a source and does not count as one.
CREATE TABLE collection_manual_addition (
 collection_id TEXT NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
 film_id TEXT NOT NULL REFERENCES film(id),
 origin TEXT NOT NULL CHECK (origin IN ('site', 'mcp')),
 added_at TEXT NOT NULL CHECK (length(added_at) = 24),
 PRIMARY KEY (collection_id, film_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX collection_manual_addition_by_film ON collection_manual_addition (film_id, collection_id);

-- An exclusion hides a Film and keeps its recommendations and additions. The owner's restore deletes the exclusion row.
CREATE TABLE collection_exclusion (
 collection_id TEXT NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
 film_id TEXT NOT NULL REFERENCES film(id),
 origin TEXT NOT NULL CHECK (origin IN ('site', 'mcp')),
 excluded_at TEXT NOT NULL CHECK (length(excluded_at) = 24),
 PRIMARY KEY (collection_id, film_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX collection_exclusion_by_film ON collection_exclusion (film_id, collection_id);

CREATE TABLE collection_global_exclusion (
 film_id TEXT PRIMARY KEY REFERENCES film(id),
 origin TEXT NOT NULL CHECK (origin IN ('site', 'mcp')),
 excluded_at TEXT NOT NULL CHECK (length(excluded_at) = 24)
) STRICT, WITHOUT ROWID;

-- One import: one idempotency key, one collection, one source. 'processed' and 'closed' are final.
CREATE TABLE collection_import (
 import_key TEXT PRIMARY KEY CHECK (length(import_key) BETWEEN 1 AND 200),
 collection_id TEXT NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
 source_key TEXT NOT NULL REFERENCES collection_source(source_key),
 content_digest TEXT NOT NULL CHECK (length(content_digest) = 64 AND content_digest NOT GLOB '*[^0-9a-f]*'),
 state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'processed', 'closed')),
 started_at TEXT NOT NULL CHECK (length(started_at) = 24),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24)
) STRICT, WITHOUT ROWID;
CREATE INDEX collection_import_by_collection ON collection_import (collection_id, state, started_at);

-- What the client supplied (never changed) and how the item ended. outcome 'pending' is "not yet processed".
-- supplied_film_id is what was sent and may name no Film; film_id is the resolved Film.
-- (import_key, item_key, tmdb_id) with the import's source are the facts the admission proof of an unknown film binds.
CREATE TABLE collection_import_item (
 import_key TEXT NOT NULL REFERENCES collection_import(import_key) ON DELETE CASCADE,
 item_key TEXT NOT NULL CHECK (length(item_key) BETWEEN 1 AND 200),
 supplied_film_id TEXT CHECK (supplied_film_id IS NULL OR length(supplied_film_id) BETWEEN 1 AND 300),
 tmdb_id TEXT CHECK (tmdb_id IS NULL OR (tmdb_id GLOB '[1-9]*' AND tmdb_id NOT GLOB '*[^0-9]*' AND length(tmdb_id) <= 12)),
 external_scheme TEXT CHECK (external_scheme IS NULL OR length(external_scheme) BETWEEN 1 AND 40),
 external_value TEXT CHECK (external_value IS NULL OR length(external_value) BETWEEN 1 AND 200),
 title TEXT CHECK (title IS NULL OR length(title) BETWEEN 1 AND 500),
 year INTEGER CHECK (year IS NULL OR year BETWEEN 1870 AND 2200),
 film_id TEXT REFERENCES film(id),
 outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'added', 'already_member', 'excluded_local',
  'excluded_global', 'hidden_removed', 'unresolved', 'refused')),
 source_is_new INTEGER CHECK (source_is_new IN (0, 1)),
 reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
 PRIMARY KEY (import_key, item_key),
 CHECK ((external_scheme IS NULL) = (external_value IS NULL)),
 CHECK (outcome NOT IN ('added', 'already_member', 'excluded_local', 'excluded_global', 'hidden_removed') OR film_id IS NOT NULL),
 CHECK (outcome <> 'pending' OR film_id IS NULL),
 CHECK ((outcome = 'already_member') = (source_is_new IS NOT NULL)),
 CHECK ((outcome IN ('unresolved', 'refused')) = (reason IS NOT NULL))
) STRICT, WITHOUT ROWID;
CREATE INDEX collection_import_item_by_outcome ON collection_import_item (import_key, outcome, item_key);
CREATE INDEX collection_import_item_by_film ON collection_import_item (film_id) WHERE film_id IS NOT NULL;

-- The milestone baseline of the last successful evaluation (ADR 0321, decision 8). Only for transition detection:
-- progress shown to anyone is computed live. revision is the compare-and-swap token.
CREATE TABLE collection_baseline (
 collection_id TEXT PRIMARY KEY REFERENCES collection(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL CHECK (revision >= 1),
 half_emitted INTEGER NOT NULL DEFAULT 0 CHECK (half_emitted IN (0, 1)),
 three_quarters_emitted INTEGER NOT NULL DEFAULT 0 CHECK (three_quarters_emitted IN (0, 1)),
 completion_outstanding INTEGER NOT NULL DEFAULT 0 CHECK (completion_outstanding IN (0, 1)),
 import_processed INTEGER NOT NULL DEFAULT 0 CHECK (import_processed IN (0, 1)),
 evaluated_at TEXT NOT NULL CHECK (length(evaluated_at) = 24)
) STRICT, WITHOUT ROWID;

CREATE TABLE collection_baseline_member (
 collection_id TEXT NOT NULL REFERENCES collection_baseline(collection_id) ON DELETE CASCADE,
 film_id TEXT NOT NULL REFERENCES film(id),
 watched INTEGER NOT NULL CHECK (watched IN (0, 1)),
 PRIMARY KEY (collection_id, film_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX collection_baseline_member_by_film ON collection_baseline_member (film_id);

-- Where the hourly evaluation of all collections continues. Control state, no domain fact.
CREATE TABLE collection_evaluation_cursor (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 after_collection_id TEXT NOT NULL
) STRICT;

CREATE TRIGGER collection_recommendation_fixed
BEFORE UPDATE OF collection_id, source_key, added_at ON collection_recommendation
BEGIN
 SELECT RAISE(ABORT, 'collection_recommendation_fixed');
END;

CREATE TRIGGER collection_import_fixed
BEFORE UPDATE OF import_key, collection_id, source_key, content_digest, started_at ON collection_import
BEGIN
 SELECT RAISE(ABORT, 'collection_import_fixed');
END;

CREATE TRIGGER collection_import_final
BEFORE UPDATE OF state ON collection_import
WHEN OLD.state <> 'open' AND NEW.state <> OLD.state
BEGIN
 SELECT RAISE(ABORT, 'collection_import_final');
END;

CREATE TRIGGER collection_import_item_fixed
BEFORE UPDATE OF import_key, item_key, supplied_film_id, tmdb_id, external_scheme, external_value, title, year ON collection_import_item
BEGIN
 SELECT RAISE(ABORT, 'collection_import_item_fixed');
END;

UPDATE schema_contract
SET version = 119,
    note = 'Schema v119: the Collections domain tables. Follows a complete version 118.'
WHERE id = 1 AND version = 118;
