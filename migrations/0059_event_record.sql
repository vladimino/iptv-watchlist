-- Schema v59: the inert D1-owned Event schema (ADR 0240, Accepted, option A; decisions 1 to 4 and 6 to 7; AIR-776).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO. It writes no Event, no child row and no alias. The only
-- row it writes is the schema_contract version. It does not touch `event_publication` (0057) or the three `pub_mode` columns: those stay the
-- compatible-stage publication index until the retirement slice of ADR 0240 decision 10, so the merged reader and its schema probe keep
-- working unchanged whether or not this file is applied (absent, partial or applied, the legacy runtime paths behave the same).
-- Nothing reads or writes the new tables yet: `src/event-record-store.js` is the shared publisher, no producer or reader calls it.
-- Three tables, all STRICT:
--   event_record      one row per Event: stable id, type, origin (live or archive), the three times, the immutable legacy-equivalent
--                     sort_key, the admission digest `gen`, the current revision (`rev`, `rev_digest`, `phase`, `details`), `child_count`.
--   event_ref         typed references (child rows) keyed by (event_id, gen, role, ord): the source reference as written (admission
--                     evidence) apart from the resolved canonical `film_id` (a later or verified resolution, fill-once).
--   event_legacy_key  the legacy R2 keys naming an Event id (an alias table: several keys may name one id).
-- No staging table exists: ADR 0240 decision 7's sealed generation protocol is deferred and gated (docs/reference/domain/events.md).
-- It follows a complete version 58 and refuses anything else before it creates an object. The version becomes 59 and never goes down.
-- If another change takes 59 first, this file is renumbered at merge. Every GLOB pattern is far below the 50-byte D1 limit (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 58)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('film', 'event_publication', 'canonical_person_authority')) = 3
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'event_record', 'event_ref', 'event_legacy_key', 'event_record_type_feed', 'event_record_live_seq', 'event_ref_by_film',
  'event_record_insert_guard', 'event_record_update_guard', 'event_record_no_delete', 'event_ref_insert_guard', 'event_ref_update_guard',
  'event_ref_no_delete', 'event_legacy_key_insert_guard', 'event_legacy_key_no_update', 'event_legacy_key_no_delete'
 ))
);

-- The parent. seq is the monotonic order of first visibility (the toast watermark, over origin = 'live' only); archive rows draw from the
-- same counter, which only leaves gaps in the live numbering (a gap is not a defect, ADR 0240 decision 3). sort_key is computed once at
-- admission and is the feed order and the keyset cursor:
--   reverse13(display time) || rank || tie    reverse13 = 9999999999999 - epoch ms
--   live:    display time = published_at, rank '0', tie = 9999999999999999 - seq, zero padded to 16 (later seq first, live before archive)
--   archive: display time = occurred_at = published_at = the legacy `at`, rank '1', tie = the legacy id (exactly the legacy key order)
-- The CHECK recomputes it from the row, so a wrong or later-changed key cannot be stored.
CREATE TABLE event_record (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT NOT NULL UNIQUE CHECK (length(id) BETWEEN 1 AND 160 AND id NOT GLOB '*[^a-zA-Z0-9_.:-]*'),
 type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 40 AND type GLOB '[a-z]*' AND type NOT GLOB '*[^a-z0-9_]*'),
 origin TEXT NOT NULL CHECK (origin IN ('live', 'archive')),
 origin_rank INTEGER NOT NULL CHECK (origin_rank IN (0, 1)),
 occurred_at TEXT NOT NULL CHECK (
  length(occurred_at) = 24
  AND substr(occurred_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(occurred_at, 11, 1) = 'T'
  AND substr(occurred_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(occurred_at, 20, 1) = '.'
  AND substr(occurred_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(occurred_at, 24, 1) = 'Z'
 ),
 published_at TEXT NOT NULL CHECK (
  length(published_at) = 24
  AND substr(published_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(published_at, 11, 1) = 'T'
  AND substr(published_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(published_at, 20, 1) = '.'
  AND substr(published_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(published_at, 24, 1) = 'Z'
 ),
 sort_key TEXT NOT NULL UNIQUE,
 gen TEXT NOT NULL CHECK (length(gen) = 64 AND gen NOT GLOB '*[^0-9a-f]*'),
 rev INTEGER NOT NULL DEFAULT 0 CHECK (rev >= 0),
 rev_digest TEXT NOT NULL CHECK (length(rev_digest) = 64 AND rev_digest NOT GLOB '*[^0-9a-f]*'),
 phase TEXT CHECK (phase IS NULL OR phase IN ('report_failed', 'provisional', 'final')),
 details TEXT NOT NULL CHECK (json_valid(details) AND length(CAST(details AS BLOB)) <= 2000000),
 child_count INTEGER NOT NULL DEFAULT 0 CHECK (child_count >= 0),
 CHECK ((origin = 'live' AND origin_rank = 1 AND length(id) <= 120) OR (origin = 'archive' AND origin_rank = 0)),
 CHECK (rev > 0 OR rev_digest = gen),
 CHECK (
  substr(sort_key, 1, 13) = printf('%013d', 9999999999999 - (CAST(strftime('%s', substr(published_at, 1, 19)) AS INTEGER) * 1000 + CAST(substr(published_at, 21, 3) AS INTEGER)))
  AND substr(sort_key, 14, 1) = CASE origin WHEN 'live' THEN '0' ELSE '1' END
  AND substr(sort_key, 15) = CASE origin WHEN 'live' THEN printf('%016d', 9999999999999999 - seq) ELSE id END
 ),
 CHECK (origin = 'live' OR (occurred_at = published_at))
) STRICT;

-- The feed and type page search sort_key (the unique index serves the feed). The partial index serves head.seq and ?after over live rows.
CREATE INDEX event_record_type_feed ON event_record (type, sort_key);
CREATE INDEX event_record_live_seq ON event_record (seq) WHERE origin = 'live';

-- Same id and same admission digest (gen): a replay, ignored with no new row, no new seq and no new published_at. Same id and another gen:
-- event_identity_conflict, which aborts the whole batch, parent and children. A replay of the CURRENT revision is also a no-op (a
-- publication that carries rev_digest). The guard fires BEFORE any conflict policy, as the 0057 trigger does, and refuses a seq that is
-- not above every stored one (the publisher computes the next seq inside its statement; a replay inserts nothing and consumes none).
CREATE TRIGGER event_record_insert_guard
BEFORE INSERT ON event_record
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_record WHERE id = NEW.id AND (gen = NEW.gen OR rev_digest = NEW.gen));
 SELECT RAISE(ABORT, 'event_identity_conflict') WHERE EXISTS (SELECT 1 FROM event_record WHERE id = NEW.id);
 SELECT RAISE(ABORT, 'event_record_seq') WHERE NEW.seq IS NULL OR NEW.seq <= coalesce((SELECT max(seq) FROM event_record), 0);
 SELECT RAISE(ABORT, 'event_record_rev') WHERE NEW.rev <> 0;
END;

-- Immutable admission: identity, type, origin, the times, sort_key, gen and child_count never change. The current revision (rev, rev_digest,
-- details, phase) moves only by one compare-and-swap step (rev + 1).
CREATE TRIGGER event_record_update_guard
BEFORE UPDATE ON event_record
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_record_immutable') WHERE
  NEW.seq IS NOT OLD.seq OR NEW.id IS NOT OLD.id OR NEW.type IS NOT OLD.type OR NEW.origin IS NOT OLD.origin
  OR NEW.origin_rank IS NOT OLD.origin_rank OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.published_at IS NOT OLD.published_at
  OR NEW.sort_key IS NOT OLD.sort_key OR NEW.gen IS NOT OLD.gen OR NEW.child_count IS NOT OLD.child_count;
 SELECT RAISE(ABORT, 'event_record_rev') WHERE NEW.rev <> OLD.rev + 1;
END;

CREATE TRIGGER event_record_no_delete
BEFORE DELETE ON event_record
BEGIN
 SELECT RAISE(ABORT, 'event_record_no_delete');
END;

-- Child rows. The key (event_id, gen, role, ord) binds a child to the admission generation of its parent; a reader sees a child only
-- through a parent with the same gen. source_kind and source_ref are the reference as written (admission evidence); film_id is the
-- resolved canonical film.id, apart from it. The rating tuple is the current tuple of a removed film: its value is filled once and the
-- metadata (rating_observed_at, explained_by) is filled when absent, never changed once present (ADR 0240 decision 4).
CREATE TABLE event_ref (
 event_id TEXT NOT NULL,
 gen TEXT NOT NULL CHECK (length(gen) = 64 AND gen NOT GLOB '*[^0-9a-f]*'),
 role TEXT NOT NULL CHECK (role IN ('added', 'removed', 'film')),
 ord INTEGER NOT NULL CHECK (ord >= 0),
 source_kind TEXT NOT NULL CHECK (source_kind IN ('letterboxd', 'tmdb', 'film_id', 'other')),
 source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 160),
 title TEXT CHECK (title IS NULL OR length(title) <= 200),
 year INTEGER,
 tmdb TEXT CHECK (tmdb IS NULL OR length(tmdb) <= 20),
 rating REAL,
 rating_observed_at TEXT CHECK (rating_observed_at IS NULL OR length(rating_observed_at) <= 40),
 explained_by TEXT CHECK (explained_by IS NULL OR (json_valid(explained_by) AND length(explained_by) <= 40)),
 film_id TEXT REFERENCES film (id),
 PRIMARY KEY (event_id, gen, role, ord)
) STRICT, WITHOUT ROWID;

-- "Events of this Film": the covering index of the distinct events of a film, joined to each parent by (id, gen).
CREATE INDEX event_ref_by_film ON event_ref (film_id, event_id, gen) WHERE film_id IS NOT NULL;

-- A child appends only under an existing parent of the same gen (a parent inserted earlier in the same batch counts). An identical row is a
-- replay (ignored); another body under the same key is a conflict. A child of a sealed generation cannot be added later: after the parent
-- is visible its set is complete (child_count), so a NEW ordinal under an existing parent is refused.
CREATE TRIGGER event_ref_insert_guard
BEFORE INSERT ON event_ref
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (
  SELECT 1 FROM event_ref c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.role = NEW.role AND c.ord = NEW.ord
   AND c.source_kind = NEW.source_kind AND c.source_ref = NEW.source_ref AND c.title IS NEW.title AND c.year IS NEW.year AND c.tmdb IS NEW.tmdb
   AND c.rating IS NEW.rating AND c.rating_observed_at IS NEW.rating_observed_at AND c.explained_by IS NEW.explained_by
 );
 SELECT RAISE(ABORT, 'event_ref_conflict') WHERE EXISTS (SELECT 1 FROM event_ref c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.role = NEW.role AND c.ord = NEW.ord);
 SELECT RAISE(ABORT, 'event_ref_orphan') WHERE NOT EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen);
 SELECT RAISE(ABORT, 'event_ref_sealed') WHERE (SELECT count(*) FROM event_ref c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen)
  >= (SELECT child_count FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen);
END;

-- Only three things may change on a child: film_id (once, NULL to a value), the rating value (once, NULL to a value, never cleared or
-- changed) and the rating metadata (filled when absent, never changed once present), and only on a removed film.
CREATE TRIGGER event_ref_update_guard
BEFORE UPDATE ON event_ref
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_ref_immutable') WHERE
  NEW.event_id IS NOT OLD.event_id OR NEW.gen IS NOT OLD.gen OR NEW.role IS NOT OLD.role OR NEW.ord IS NOT OLD.ord
  OR NEW.source_kind IS NOT OLD.source_kind OR NEW.source_ref IS NOT OLD.source_ref OR NEW.title IS NOT OLD.title
  OR NEW.year IS NOT OLD.year OR NEW.tmdb IS NOT OLD.tmdb;
 SELECT RAISE(ABORT, 'event_ref_film_id') WHERE OLD.film_id IS NOT NULL AND NEW.film_id IS NOT OLD.film_id;
 SELECT RAISE(ABORT, 'event_ref_rating') WHERE (OLD.rating IS NOT NULL AND NEW.rating IS NOT OLD.rating)
  OR (OLD.rating_observed_at IS NOT NULL AND NEW.rating_observed_at IS NOT OLD.rating_observed_at)
  OR (OLD.explained_by IS NOT NULL AND NEW.explained_by IS NOT OLD.explained_by)
  OR (OLD.role <> 'removed' AND (NEW.rating IS NOT OLD.rating OR NEW.rating_observed_at IS NOT OLD.rating_observed_at OR NEW.explained_by IS NOT OLD.explained_by));
END;

CREATE TRIGGER event_ref_no_delete
BEFORE DELETE ON event_ref
BEGIN
 SELECT RAISE(ABORT, 'event_ref_no_delete');
END;

-- Legacy keys. One id may have several keys (aliases); a key names exactly one id. etag and uploaded_at are the legacy object's evidence.
CREATE TABLE event_legacy_key (
 legacy_key TEXT PRIMARY KEY CHECK (legacy_key GLOB 'events/items/*.json' AND length(legacy_key) BETWEEN 20 AND 240),
 event_id TEXT NOT NULL REFERENCES event_record (id),
 etag TEXT CHECK (etag IS NULL OR length(etag) <= 200),
 uploaded_at TEXT CHECK (uploaded_at IS NULL OR length(uploaded_at) <= 40)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER event_legacy_key_insert_guard
BEFORE INSERT ON event_legacy_key
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_legacy_key WHERE legacy_key = NEW.legacy_key AND event_id = NEW.event_id);
 SELECT RAISE(ABORT, 'event_legacy_key_conflict') WHERE EXISTS (SELECT 1 FROM event_legacy_key WHERE legacy_key = NEW.legacy_key);
END;

CREATE TRIGGER event_legacy_key_no_update
BEFORE UPDATE ON event_legacy_key
BEGIN
 SELECT RAISE(ABORT, 'event_legacy_key_immutable');
END;

CREATE TRIGGER event_legacy_key_no_delete
BEFORE DELETE ON event_legacy_key
BEGIN
 SELECT RAISE(ABORT, 'event_legacy_key_no_delete');
END;

UPDATE schema_contract
SET version = 59,
    note = 'Schema v59: inert D1-owned Event tables event_record, event_ref and event_legacy_key (ADR 0240). Empty, no backfill, event_publication untouched. Follows a complete version 58.'
WHERE id = 1 AND version = 58;
