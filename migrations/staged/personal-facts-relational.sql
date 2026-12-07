-- STAGED, UNNUMBERED, INERT (AIR-836, ADR 0246 node I1). The relational Personal facts schema: the stage marker, the current facts and scan floors keyed by `film.id`, the append-only rating history with
-- immutable provenance, source observations, lineage and the audited reassignment ledger. This file is NOT part of the active chain: every reader of `migrations/NNNN_*.sql` (the migration-window operator,
-- `migrationHead()`, the fixtures that build the full chain, every apply path) reads only the top-level directory and never this one. It reserves NO migration number (the schema-delivery gate of
-- docs/process/agent-workflow.md: a number is chosen only against the then-actual main and queue). The apply is owner-gated G1 of ADR 0246: only then is a number assigned, the predecessor guard written for the
-- then-actual schema version, the `schema_contract` version raised and the file moved into the chain. Until then `src/personal-facts.js` is compatible with the current schema and is imported by nothing.
-- Contents, in order (ADR 0246 decisions 2, 3, 5, 6 and 11):
--  1. `personal_stage`: the stage marker. Created EMPTY: an absent row is a stage that was never opened, so every writer refuses and every reader answers `unavailable`.
--  2. `personal_guard`: the one-row CHECK target of the batch guards (the pattern of `ratings_domain_cas`): a guard statement sets `ok` to 0 and the CHECK aborts the whole batch.
--  3. `personal_fact`: the current fact of `(film_id, kind)`, kind `rating` or `watched`. A NULL rating value is the explicit "owner cleared / no rating"; a watched row is 0 or 1; an unknown fact has NO row.
--  4. `personal_floor`: the full scan observation of `(film_id, kind)`. A floor row requires a fact row of the same key (trigger): effective state is materialized (ADR 0246 decision 3).
--  5. `personal_rating_history`: append-only; provenance never changes, the holder `film_id` changes only with a ledgered reassignment (triggers).
--  6. `personal_source_observation`: evidence of an observation whose identity is not attributable yet; never read as a fact until attributed; indexed by the claimed external id while open.
--  7. `personal_lineage`: historical `tmdb-<n>` / `lb-<lid>` key to `film.id`, a reference only.
--  8. `personal_reassignment`, `personal_reassignment_item`, `personal_displaced`: the ledger of a merge or split, the moved items with their `rev` and snapshot, and the displaced rows.
-- Every table is created EMPTY. Triggers only abort a write that breaks a stated invariant; none of them writes a row. No existing row changes and no existing object is touched.
-- Not in this file (other inert nodes): Diary viewings (I4), control and import state (I5b), listing evidence (I7).

CREATE TABLE personal_stage (
 stage TEXT PRIMARY KEY CHECK (stage IN ('A', 'B', 'C')),
 state TEXT NOT NULL CHECK (state IN ('closed', 'open', 'held')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 flip_generation INTEGER CHECK (flip_generation IS NULL OR flip_generation >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 CHECK (state <> 'open' OR flip_generation IS NOT NULL)
) STRICT;

CREATE TABLE personal_guard (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 ok INTEGER NOT NULL CHECK (ok >= 1)
) STRICT;
INSERT INTO personal_guard (id, ok) VALUES (1, 1);

CREATE TABLE personal_fact (
 film_id TEXT NOT NULL REFERENCES film(id),
 kind TEXT NOT NULL CHECK (kind IN ('rating', 'watched')),
 value REAL,
 observed_at TEXT NOT NULL CHECK (length(observed_at) IN (20, 24)),
 source TEXT NOT NULL CHECK (source IN ('owner', 'letterboxd_films_list', 'letterboxd_film_page', 'letterboxd_watchlist', 'letterboxd_export', 'letterboxd_diary')),
 source_ref TEXT CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 200),
 source_key TEXT NOT NULL CHECK (length(source_key) BETWEEN 1 AND 200),
 ingested_at TEXT CHECK (ingested_at IS NULL OR (source = 'letterboxd_diary' AND length(ingested_at) IN (20, 24))),
 observation_id TEXT NOT NULL CHECK (length(observation_id) = 64),
 effective_on TEXT CHECK (effective_on IS NULL OR length(effective_on) BETWEEN 1 AND 40),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 PRIMARY KEY (film_id, kind),
 CHECK (kind <> 'watched' OR (value IS NOT NULL AND value IN (0, 1))),
 CHECK (kind <> 'rating' OR value IS NULL OR (value >= 0.5 AND value <= 5 AND value * 2 = round(value * 2)))
) STRICT;
CREATE INDEX personal_fact_observation ON personal_fact(observation_id);

CREATE TABLE personal_floor (
 film_id TEXT NOT NULL REFERENCES film(id),
 kind TEXT NOT NULL CHECK (kind IN ('rating', 'watched')),
 value REAL,
 observed_at TEXT NOT NULL CHECK (length(observed_at) IN (20, 24)),
 source TEXT NOT NULL CHECK (source IN ('owner', 'letterboxd_films_list', 'letterboxd_film_page', 'letterboxd_watchlist', 'letterboxd_export', 'letterboxd_diary')),
 source_ref TEXT CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 200),
 source_key TEXT NOT NULL CHECK (length(source_key) BETWEEN 1 AND 200),
 observation_id TEXT NOT NULL CHECK (length(observation_id) = 64),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 PRIMARY KEY (film_id, kind),
 CHECK (kind <> 'watched' OR (value IS NOT NULL AND value IN (0, 1))),
 CHECK (kind <> 'rating' OR value IS NULL OR (value >= 0.5 AND value <= 5 AND value * 2 = round(value * 2)))
) STRICT;

-- The materialization invariant of ADR 0246 decision 3: a floor is ordering and provenance evidence, never the only place a value lives, so a floor row cannot be created or re-keyed without the fact row of the same key.
-- ("Not older than the floor" needs the retained comparator, so the writer decides it and the parity checker counts it; this trigger enforces the part SQL can.)
CREATE TRIGGER personal_floor_needs_fact_insert BEFORE INSERT ON personal_floor
WHEN NOT EXISTS (SELECT 1 FROM personal_fact WHERE film_id = NEW.film_id AND kind = NEW.kind)
BEGIN
 SELECT RAISE(ABORT, 'personal_floor_without_fact');
END;
CREATE TRIGGER personal_floor_needs_fact_update BEFORE UPDATE ON personal_floor
WHEN NOT EXISTS (SELECT 1 FROM personal_fact WHERE film_id = NEW.film_id AND kind = NEW.kind)
BEGIN
 SELECT RAISE(ABORT, 'personal_floor_without_fact');
END;

CREATE TABLE personal_rating_history (
 event_id TEXT PRIMARY KEY CHECK (length(event_id) BETWEEN 1 AND 400),
 origin_film_id TEXT NOT NULL REFERENCES film(id),
 film_id TEXT NOT NULL REFERENCES film(id),
 entry_kind TEXT NOT NULL CHECK (entry_kind IN ('first_observed', 'changed', 'rolled_back')),
 occurrence INTEGER NOT NULL CHECK (occurrence >= 0),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) IN (20, 24)),
 value REAL CHECK (value IS NULL OR (value >= 0.5 AND value <= 5 AND value * 2 = round(value * 2))),
 observed_at TEXT NOT NULL CHECK (length(observed_at) IN (20, 24)),
 source TEXT NOT NULL CHECK (source IN ('owner', 'letterboxd_films_list', 'letterboxd_film_page', 'letterboxd_watchlist', 'letterboxd_export', 'letterboxd_diary')),
 source_ref TEXT CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 200),
 observation_id TEXT NOT NULL CHECK (length(observation_id) = 64),
 prev_present INTEGER NOT NULL CHECK (prev_present IN (0, 1)),
 prev_value REAL CHECK (prev_value IS NULL OR (prev_value >= 0.5 AND prev_value <= 5 AND prev_value * 2 = round(prev_value * 2))),
 prev_observed_at TEXT CHECK (prev_observed_at IS NULL OR length(prev_observed_at) IN (20, 24)),
 prev_source TEXT CHECK (prev_source IS NULL OR prev_source IN ('owner', 'letterboxd_films_list', 'letterboxd_film_page', 'letterboxd_watchlist', 'letterboxd_export', 'letterboxd_diary')),
 prev_observation_id TEXT CHECK (prev_observation_id IS NULL OR length(prev_observation_id) = 64),
 CHECK (prev_present = 1 OR (prev_value IS NULL AND prev_observed_at IS NULL AND prev_source IS NULL AND prev_observation_id IS NULL)),
 CHECK (entry_kind <> 'first_observed' OR prev_present = 0),
 CHECK (entry_kind = 'first_observed' OR prev_present = 1)
) STRICT;
CREATE INDEX personal_rating_history_holder ON personal_rating_history(film_id, recorded_at, event_id);
CREATE UNIQUE INDEX personal_rating_history_identity ON personal_rating_history(origin_film_id, (entry_kind = 'rolled_back'), observation_id, occurrence);

CREATE TABLE personal_source_observation (
 source_key TEXT NOT NULL CHECK (length(source_key) BETWEEN 1 AND 200),
 kind TEXT NOT NULL CHECK (kind IN ('rating', 'watched')),
 observation_id TEXT NOT NULL CHECK (length(observation_id) = 64),
 claimed_scheme TEXT NOT NULL CHECK (claimed_scheme IN ('letterboxd', 'tmdb')),
 claimed_value TEXT NOT NULL CHECK (length(claimed_value) BETWEEN 1 AND 100),
 status TEXT NOT NULL CHECK (status IN ('pending', 'conflict', 'attributed', 'duplicate', 'excluded')),
 reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
 film_id TEXT REFERENCES film(id),
 manifest_id TEXT CHECK (manifest_id IS NULL OR length(manifest_id) BETWEEN 1 AND 200),
 value REAL,
 observed_at TEXT NOT NULL CHECK (length(observed_at) IN (20, 24)),
 source TEXT NOT NULL CHECK (source IN ('owner', 'letterboxd_films_list', 'letterboxd_film_page', 'letterboxd_watchlist', 'letterboxd_export', 'letterboxd_diary')),
 source_ref TEXT CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 200),
 ingested_at TEXT CHECK (ingested_at IS NULL OR (source = 'letterboxd_diary' AND length(ingested_at) IN (20, 24))),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) IN (20, 24)),
 PRIMARY KEY (source_key, kind, observation_id),
 CHECK (status <> 'attributed' OR film_id IS NOT NULL),
 CHECK (status IN ('attributed', 'duplicate') OR film_id IS NULL),
 CHECK (status NOT IN ('conflict', 'excluded') OR reason IS NOT NULL),
 CHECK (kind <> 'watched' OR (value IS NOT NULL AND value IN (0, 1))),
 CHECK (kind <> 'rating' OR value IS NULL OR (value >= 0.5 AND value <= 5 AND value * 2 = round(value * 2)))
) STRICT;
-- The open observations of a claimed external id: the indexed lookup behind the `complete` coverage of ADR 0246 decision 5. Closed rows are not in it.
CREATE INDEX personal_source_observation_open ON personal_source_observation(claimed_scheme, claimed_value) WHERE status IN ('pending', 'conflict');
CREATE INDEX personal_source_observation_film ON personal_source_observation(film_id) WHERE film_id IS NOT NULL;

CREATE TABLE personal_lineage (
 legacy_key TEXT PRIMARY KEY CHECK (length(legacy_key) BETWEEN 4 AND 100 AND (legacy_key GLOB 'tmdb-[1-9]*' OR legacy_key GLOB 'lb-[A-Za-z0-9_-]*')),
 film_id TEXT NOT NULL REFERENCES film(id),
 manifest_id TEXT CHECK (manifest_id IS NULL OR length(manifest_id) BETWEEN 1 AND 200),
 created_at TEXT NOT NULL CHECK (length(created_at) IN (20, 24))
) STRICT;
CREATE INDEX personal_lineage_film ON personal_lineage(film_id);

CREATE TABLE personal_reassignment (
 reassignment_id TEXT PRIMARY KEY CHECK (length(reassignment_id) BETWEEN 1 AND 200),
 kind TEXT NOT NULL CHECK (kind IN ('merge', 'split')),
 from_film_id TEXT NOT NULL REFERENCES film(id),
 to_film_id TEXT NOT NULL REFERENCES film(id),
 reverses TEXT REFERENCES personal_reassignment(reassignment_id),
 state TEXT NOT NULL CHECK (state IN ('applied', 'reversed')),
 created_at TEXT NOT NULL CHECK (length(created_at) IN (20, 24)),
 CHECK (from_film_id <> to_film_id),
 CHECK ((kind = 'split') = (reverses IS NOT NULL))
) STRICT;
-- At most one split reverses a merge.
CREATE UNIQUE INDEX personal_reassignment_reverses ON personal_reassignment(reverses) WHERE reverses IS NOT NULL;

CREATE TABLE personal_reassignment_item (
 reassignment_id TEXT NOT NULL REFERENCES personal_reassignment(reassignment_id),
 item_kind TEXT NOT NULL CHECK (item_kind IN ('fact', 'floor', 'history', 'viewing', 'lineage', 'source_observation')),
 item_key TEXT NOT NULL CHECK (length(item_key) BETWEEN 1 AND 400),
 moved_rev INTEGER CHECK (moved_rev IS NULL OR moved_rev >= 1),
 snapshot_json TEXT CHECK (snapshot_json IS NULL OR length(snapshot_json) <= 4000),
 PRIMARY KEY (reassignment_id, item_kind, item_key)
) STRICT;
CREATE INDEX personal_reassignment_item_history ON personal_reassignment_item(item_kind, item_key);

CREATE TABLE personal_displaced (
 reassignment_id TEXT NOT NULL REFERENCES personal_reassignment(reassignment_id),
 item_kind TEXT NOT NULL CHECK (item_kind IN ('fact', 'floor')),
 item_key TEXT NOT NULL CHECK (length(item_key) BETWEEN 1 AND 400),
 film_id TEXT NOT NULL REFERENCES film(id),
 row_json TEXT NOT NULL CHECK (length(row_json) <= 4000),
 PRIMARY KEY (reassignment_id, item_kind, item_key)
) STRICT;

-- Provenance never changes. Only the holder `film_id` may change, and only together with an applied ledger item that names this event, the film it leaves and the film it joins (ADR 0246 decision 11).
CREATE TRIGGER personal_rating_history_immutable BEFORE UPDATE ON personal_rating_history
WHEN NEW.event_id IS NOT OLD.event_id OR NEW.origin_film_id IS NOT OLD.origin_film_id OR NEW.entry_kind IS NOT OLD.entry_kind OR NEW.occurrence IS NOT OLD.occurrence
 OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.value IS NOT OLD.value OR NEW.observed_at IS NOT OLD.observed_at OR NEW.source IS NOT OLD.source
 OR NEW.source_ref IS NOT OLD.source_ref OR NEW.observation_id IS NOT OLD.observation_id OR NEW.prev_present IS NOT OLD.prev_present OR NEW.prev_value IS NOT OLD.prev_value
 OR NEW.prev_observed_at IS NOT OLD.prev_observed_at OR NEW.prev_source IS NOT OLD.prev_source OR NEW.prev_observation_id IS NOT OLD.prev_observation_id
BEGIN
 SELECT RAISE(ABORT, 'personal_history_provenance_immutable');
END;
CREATE TRIGGER personal_rating_history_holder_needs_ledger BEFORE UPDATE OF film_id ON personal_rating_history
WHEN NEW.film_id IS NOT OLD.film_id AND NOT EXISTS (
 SELECT 1 FROM personal_reassignment_item i JOIN personal_reassignment r ON r.reassignment_id = i.reassignment_id
 WHERE i.item_kind = 'history' AND i.item_key = OLD.event_id AND r.state = 'applied' AND r.from_film_id = OLD.film_id AND r.to_film_id = NEW.film_id)
BEGIN
 SELECT RAISE(ABORT, 'personal_history_holder_needs_ledger');
END;
CREATE TRIGGER personal_rating_history_no_delete BEFORE DELETE ON personal_rating_history
BEGIN
 SELECT RAISE(ABORT, 'personal_history_append_only');
END;
