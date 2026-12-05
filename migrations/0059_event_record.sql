-- Schema v59: the inert D1-owned Event schema (ADR 0240, Accepted, option A; decisions 1 to 4 and 6 to 7; AIR-776).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO. It writes no Event, no child row and no alias. The only
-- row it writes is the schema_contract version. It does not touch `event_publication` (0057) or the three `pub_mode` columns: those stay the
-- compatible-stage publication index until the retirement slice of ADR 0240 decision 10, so the merged reader and its schema probe keep
-- working unchanged whether or not this file is applied (absent, partial or applied, the legacy runtime paths behave the same).
-- Nothing reads or writes the new tables yet: `src/event-record-store.js` is the shared publisher, no producer or reader calls it.
-- Five tables, all STRICT:
--   event_record      one row per Event: stable id, type, origin (live or archive), the three times, the immutable legacy-equivalent
--                     sort_key, the admission digest `gen`, the current revision (`rev`, `rev_digest`, `phase`, `details`), `child_count`.
--   event_ref         typed references (child rows) keyed by (event_id, gen, role, ord): the source reference as written (admission
--                     evidence) apart from the resolved canonical `film_id` (a later or verified resolution, fill-once).
--   event_source      typed source relationships (writer, run, slot, tick, generation ...) keyed by (event_id, gen, kind, ord).
--   event_legacy_key  the legacy R2 keys naming an Event id (an alias table: several keys may name one id).
--   event_assert      a write-only assertion sink: an INSERT whose `ok` is 0 aborts the whole batch with a fixed code, and no row is ever stored.
--                     The shared publisher uses it to classify and acknowledge INSIDE the batch (ADR 0240 decision 4).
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
  'event_record', 'event_ref', 'event_source', 'event_legacy_key', 'event_assert', 'event_record_type_feed', 'event_record_live_seq',
  'event_ref_by_film', 'event_source_by_ref', 'event_record_insert_guard', 'event_record_update_guard', 'event_record_no_delete',
  'event_ref_insert_guard', 'event_ref_update_guard', 'event_ref_no_delete', 'event_source_insert_guard', 'event_source_no_update',
  'event_source_no_delete', 'event_legacy_key_insert_guard', 'event_legacy_key_no_update', 'event_legacy_key_no_delete', 'event_assert_insert'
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
 source_count INTEGER NOT NULL DEFAULT 0 CHECK (source_count >= 0),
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
  OR NEW.sort_key IS NOT OLD.sort_key OR NEW.gen IS NOT OLD.gen OR NEW.child_count IS NOT OLD.child_count OR NEW.source_count IS NOT OLD.source_count;
 SELECT RAISE(ABORT, 'event_record_rev') WHERE NEW.rev <> OLD.rev + 1;
 -- The hourly report graph only: report_failed (0) -> provisional (1) -> final (2), upward. A row with no phase never gains one, and the
 -- details of a row change only together with a phase step (the watchlist mutation changes child rating columns, never details).
 SELECT RAISE(ABORT, 'event_record_phase') WHERE NEW.phase IS NOT OLD.phase AND (
  OLD.phase IS NULL OR NEW.phase IS NULL
  OR (CASE NEW.phase WHEN 'report_failed' THEN 0 WHEN 'provisional' THEN 1 ELSE 2 END) <= (CASE OLD.phase WHEN 'report_failed' THEN 0 WHEN 'provisional' THEN 1 ELSE 2 END));
 SELECT RAISE(ABORT, 'event_record_details') WHERE NEW.details IS NOT OLD.details AND NEW.phase IS OLD.phase;
END;

CREATE TRIGGER event_record_no_delete
BEFORE DELETE ON event_record
BEGIN
 SELECT RAISE(ABORT, 'event_record_no_delete');
END;

-- Child rows. The key (event_id, gen, role, ord) binds a child to the admission generation of its parent; a reader sees a child only
-- through a parent with the same gen. `role` is the group of the owning type's writer, a token: the known shapes are watchlist `added` and
-- `removed`; ratings `added`, `updated`, `rated` and `resolved` (the CHANGE_GROUPS of the Ratings run); `film` for a plain film relation.
-- source_kind and source_ref are the reference as written (admission evidence); film_id is the resolved canonical film.id, apart from it.
-- No field has a product cap: the uncapped EPG watchlist title and id are stored whole. The only bound is the 80,000-byte transport bound
-- of one text value (the publisher refuses a larger one before any write; it is far below the 2,000,000-byte row limit). `year` is ANY
-- because the writers pass it through (an integer, or null). The rating tuple of a removed film is filled once.
CREATE TABLE event_ref (
 event_id TEXT NOT NULL,
 gen TEXT NOT NULL CHECK (length(gen) = 64 AND gen NOT GLOB '*[^0-9a-f]*'),
 role TEXT NOT NULL CHECK (length(role) BETWEEN 1 AND 40 AND role GLOB '[a-z]*' AND role NOT GLOB '*[^a-z0-9_]*'),
 ord INTEGER NOT NULL CHECK (ord >= 0),
 source_kind TEXT NOT NULL CHECK (source_kind IN ('letterboxd', 'tmdb', 'film_id', 'other')),
 source_ref TEXT NOT NULL CHECK (length(CAST(source_ref AS BLOB)) BETWEEN 1 AND 80000),
 title TEXT CHECK (title IS NULL OR length(CAST(title AS BLOB)) <= 80000),
 year ANY,
 tmdb TEXT CHECK (tmdb IS NULL OR length(CAST(tmdb AS BLOB)) <= 80000),
 rating REAL,
 previous_rating REAL,
 rating_observed_at TEXT CHECK (rating_observed_at IS NULL OR length(CAST(rating_observed_at AS BLOB)) <= 80000),
 explained_by TEXT CHECK (explained_by IS NULL OR (json_valid(explained_by) AND length(CAST(explained_by AS BLOB)) <= 80000)),
 film_id TEXT REFERENCES film (id),
 PRIMARY KEY (event_id, gen, role, ord)
) STRICT, WITHOUT ROWID;

-- "Events of this Film": the covering index of the distinct events of a film, joined to each parent by (id, gen).
CREATE INDEX event_ref_by_film ON event_ref (film_id, event_id, gen) WHERE film_id IS NOT NULL;

-- A child appends only under an existing parent of the same gen (a parent inserted earlier in the same batch counts). A row with the same
-- key and the same ADMISSION columns is a replay (ignored). The columns a legitimate revision may fill (rating, rating_observed_at,
-- explained_by, film_id) are NOT compared: the parent's gen already binds the whole admission body, and an original replay must stay a
-- replay after a revision. Another admission body under the same key is a conflict. After the parent is visible its set is complete
-- (child_count), so a NEW ordinal is refused.
CREATE TRIGGER event_ref_insert_guard
BEFORE INSERT ON event_ref
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (
  SELECT 1 FROM event_ref c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.role = NEW.role AND c.ord = NEW.ord
   AND c.source_kind = NEW.source_kind AND c.source_ref = NEW.source_ref AND c.title IS NEW.title AND c.year IS NEW.year AND c.tmdb IS NEW.tmdb
   AND c.previous_rating IS NEW.previous_rating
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
  OR NEW.year IS NOT OLD.year OR NEW.tmdb IS NOT OLD.tmdb OR NEW.previous_rating IS NOT OLD.previous_rating;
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

-- Typed source relationships (decision 1: "the writer, the run or slot and the other source keys are typed references"): kind is a token
-- (`run`, `slot`, `tick`, `generation`, `writer`, `programme_run` ...), ref the source key as written. Bound to the generation like a child.
CREATE TABLE event_source (
 event_id TEXT NOT NULL,
 gen TEXT NOT NULL CHECK (length(gen) = 64 AND gen NOT GLOB '*[^0-9a-f]*'),
 kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 40 AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z0-9_]*'),
 ord INTEGER NOT NULL CHECK (ord >= 0),
 ref TEXT NOT NULL CHECK (length(CAST(ref AS BLOB)) BETWEEN 1 AND 80000),
 PRIMARY KEY (event_id, gen, kind, ord)
) STRICT, WITHOUT ROWID;

-- "The Event of this run / slot": an indexed read by the source key.
CREATE INDEX event_source_by_ref ON event_source (kind, ref, event_id);

CREATE TRIGGER event_source_insert_guard
BEFORE INSERT ON event_source
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_source c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.kind = NEW.kind AND c.ord = NEW.ord AND c.ref = NEW.ref);
 SELECT RAISE(ABORT, 'event_source_conflict') WHERE EXISTS (SELECT 1 FROM event_source c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen AND c.kind = NEW.kind AND c.ord = NEW.ord);
 SELECT RAISE(ABORT, 'event_source_orphan') WHERE NOT EXISTS (SELECT 1 FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen);
 SELECT RAISE(ABORT, 'event_source_sealed') WHERE (SELECT count(*) FROM event_source c WHERE c.event_id = NEW.event_id AND c.gen = NEW.gen)
  >= (SELECT source_count FROM event_record e WHERE e.id = NEW.event_id AND e.gen = NEW.gen);
END;

CREATE TRIGGER event_source_no_update
BEFORE UPDATE ON event_source
BEGIN
 SELECT RAISE(ABORT, 'event_source_immutable');
END;

CREATE TRIGGER event_source_no_delete
BEFORE DELETE ON event_source
BEGIN
 SELECT RAISE(ABORT, 'event_source_no_delete');
END;

-- The assertion sink. `INSERT INTO event_assert (ok, code) SELECT <condition>, '<code>'` stores nothing; a false condition aborts the whole
-- D1 batch (every earlier statement of it rolls back) with the message of the code. Fixed codes only: a RAISE message is a literal.
CREATE TABLE event_assert (
 ok INTEGER NOT NULL,
 code TEXT NOT NULL CHECK (code IN ('conflict', 'moved', 'incomplete', 'witness'))
) STRICT;

CREATE TRIGGER event_assert_insert
BEFORE INSERT ON event_assert
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'event_identity_conflict') WHERE NEW.ok IS NOT 1 AND NEW.code = 'conflict';
 SELECT RAISE(ABORT, 'event_revision_moved') WHERE NEW.ok IS NOT 1 AND NEW.code = 'moved';
 SELECT RAISE(ABORT, 'event_incomplete') WHERE NEW.ok IS NOT 1 AND NEW.code = 'incomplete';
 SELECT RAISE(ABORT, 'event_witness_unmatched') WHERE NEW.ok IS NOT 1 AND NEW.code = 'witness';
 SELECT RAISE(IGNORE);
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
    note = 'Schema v59: inert D1-owned Event tables event_record, event_ref, event_source, event_legacy_key and the event_assert sink (ADR 0240). Empty, no backfill, event_publication untouched. Follows a complete version 58.'
WHERE id = 1 AND version = 58;
