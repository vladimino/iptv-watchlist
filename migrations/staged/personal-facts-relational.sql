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
--  9. `personal_viewing` (AIR-839, ADR 0246 node I4): Diary viewings keyed by `(film_id, viewing_key)`; the holder `film_id` changes only with a ledgered reassignment.
-- 10. `personal_diary_cursor`: the one-row Diary cursor of Stage B (progress joined, diagnostics last-writer-wins, committed last).
-- 11. `personal_removal_control`, `personal_removal_lookup`, `personal_removal_ref`: the removal-rating lookup queue of Stage B and its event references.
-- Every table is created EMPTY. Triggers only abort a write that breaks a stated invariant; none of them writes a row. No existing row changes and no existing object is touched.
-- Not in this file (other inert nodes): control and import state (I5b), listing evidence (I7). Stage B Diary objects (item 9-11) are AIR-839 (node I4), same staged file, same unnumbered apply.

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

-- snapshot_json / row_json hold a whole moved or displaced row; the bound covers a viewing row, whose three JSON
-- texts are each capped at 4000 by the viewing writer, so a lossless whole-row snapshot always fits.
CREATE TABLE personal_reassignment_item (
 reassignment_id TEXT NOT NULL REFERENCES personal_reassignment(reassignment_id),
 item_kind TEXT NOT NULL CHECK (item_kind IN ('fact', 'floor', 'history', 'viewing', 'lineage', 'source_observation')),
 item_key TEXT NOT NULL CHECK (length(item_key) BETWEEN 1 AND 400),
 moved_rev INTEGER CHECK (moved_rev IS NULL OR moved_rev >= 1),
 snapshot_json TEXT CHECK (snapshot_json IS NULL OR length(snapshot_json) <= 20000),
 PRIMARY KEY (reassignment_id, item_kind, item_key)
) STRICT;
CREATE INDEX personal_reassignment_item_history ON personal_reassignment_item(item_kind, item_key);

CREATE TABLE personal_displaced (
 reassignment_id TEXT NOT NULL REFERENCES personal_reassignment(reassignment_id),
 item_kind TEXT NOT NULL CHECK (item_kind IN ('fact', 'floor', 'viewing')),
 item_key TEXT NOT NULL CHECK (length(item_key) BETWEEN 1 AND 400),
 film_id TEXT NOT NULL REFERENCES film(id),
 row_json TEXT NOT NULL CHECK (length(row_json) <= 20000),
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

-- ---------------------------------------------------------------------------
-- Stage B (AIR-839, ADR 0246 node I4): Diary viewings, the Diary cursor and the removal queue. Same staged,
-- unnumbered apply as the objects above; `personal_stage` row B opens this slice and no writer here runs before it.
-- The viewing key is the stable entry key the legacy Diary history already uses (`viewing:<id>` for a row with a
-- viewing id, `day:<identity>|<date>` for id-less rows of one film and day, which collapse to one entry that counts
-- its viewings). The film is the authority; the lid/slug inside a day key and in `aliases_json` is provenance kept
-- from the first read, never identity resolution. Facts are never derived from viewing rows (ADR 0246 decision 8).

CREATE TABLE personal_viewing (
 film_id TEXT NOT NULL REFERENCES film(id),
 viewing_key TEXT NOT NULL CHECK (length(viewing_key) BETWEEN 1 AND 400),
 key_basis TEXT NOT NULL CHECK (key_basis IN ('viewing_id', 'identity_date')),
 viewing_id TEXT CHECK (viewing_id IS NULL OR (length(viewing_id) BETWEEN 1 AND 20 AND viewing_id NOT GLOB '*[^0-9]*')),
 watched_date TEXT CHECK (watched_date IS NULL OR length(watched_date) = 10),
 viewings INTEGER NOT NULL CHECK (viewings >= 1),
 viewings_certain INTEGER NOT NULL CHECK (viewings_certain IN (0, 1)),
 rating_at_entry REAL CHECK (rating_at_entry IS NULL OR (rating_at_entry >= 0.5 AND rating_at_entry <= 5 AND rating_at_entry * 2 = round(rating_at_entry * 2))),
 ratings_at_entry_json TEXT NOT NULL CHECK (length(ratings_at_entry_json) BETWEEN 2 AND 4000 AND ratings_at_entry_json GLOB '[[]*'),
 rewatch TEXT NOT NULL CHECK (rewatch IN ('true', 'false', 'unknown')),
 rewatch_rows INTEGER CHECK (rewatch_rows IS NULL OR rewatch_rows >= 0),
 rewatch_unknown_rows INTEGER CHECK (rewatch_unknown_rows IS NULL OR rewatch_unknown_rows >= 0),
 identity_lid TEXT CHECK (identity_lid IS NULL OR length(identity_lid) BETWEEN 1 AND 80),
 aliases_json TEXT NOT NULL CHECK (length(aliases_json) BETWEEN 2 AND 4000 AND aliases_json GLOB '[[]*'),
 changes_json TEXT NOT NULL CHECK (length(changes_json) BETWEEN 2 AND 4000 AND changes_json GLOB '[[]*'),
 first_observed_at TEXT NOT NULL CHECK (length(first_observed_at) IN (20, 24)),
 observed_at TEXT NOT NULL CHECK (length(observed_at) IN (20, 24)),
 page INTEGER NOT NULL CHECK (page >= 1),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 PRIMARY KEY (film_id, viewing_key),
 CHECK (key_basis <> 'viewing_id' OR viewing_id IS NOT NULL),
 CHECK (key_basis <> 'identity_date' OR (viewing_id IS NULL AND watched_date IS NOT NULL AND rewatch_rows IS NOT NULL AND rewatch_unknown_rows IS NOT NULL))
) STRICT;
CREATE INDEX personal_viewing_film_date ON personal_viewing(film_id, watched_date DESC, viewing_key);
-- The holder changes only through an audited reassignment, exactly as for rating history (ADR 0246 decision 11).
CREATE TRIGGER personal_viewing_holder_needs_ledger BEFORE UPDATE OF film_id ON personal_viewing
WHEN NEW.film_id IS NOT OLD.film_id AND NOT EXISTS (
 SELECT 1 FROM personal_reassignment_item i JOIN personal_reassignment r ON r.reassignment_id = i.reassignment_id
 WHERE i.item_kind = 'viewing' AND i.item_key = OLD.viewing_key AND r.state = 'applied' AND r.from_film_id = OLD.film_id AND r.to_film_id = NEW.film_id)
BEGIN
 SELECT RAISE(ABORT, 'personal_viewing_holder_needs_ledger');
END;

-- The Diary cursor: progress (the join of ADR 0060 decision 6) and diagnostics (last writer wins) in one row,
-- merged by the retained `mergeCursor` and committed last, only after the page's fact effects (ADR 0246 decisions
-- 6.1/8). An absent row is a cursor that was never committed on this authority.
CREATE TABLE personal_diary_cursor (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 newest_watched_date TEXT CHECK (newest_watched_date IS NULL OR length(newest_watched_date) = 10),
 oldest_watched_date TEXT CHECK (oldest_watched_date IS NULL OR length(oldest_watched_date) = 10),
 reached_end INTEGER NOT NULL CHECK (reached_end IN (0, 1)),
 resume_page INTEGER CHECK (resume_page IS NULL OR resume_page >= 2),
 window_recent INTEGER NOT NULL CHECK (window_recent IN (0, 1)),
 last_attempt_at TEXT CHECK (last_attempt_at IS NULL OR length(last_attempt_at) IN (20, 24)),
 last_success_at TEXT CHECK (last_success_at IS NULL OR length(last_success_at) IN (20, 24)),
 last_failure_at TEXT CHECK (last_failure_at IS NULL OR length(last_failure_at) IN (20, 24)),
 last_outcome TEXT CHECK (last_outcome IS NULL OR length(last_outcome) BETWEEN 1 AND 40),
 stop_reason TEXT CHECK (stop_reason IS NULL OR length(stop_reason) BETWEEN 1 AND 200),
 counts_json TEXT CHECK (counts_json IS NULL OR length(counts_json) BETWEEN 2 AND 4000),
 writer_run_id TEXT CHECK (writer_run_id IS NULL OR length(writer_run_id) BETWEEN 1 AND 100),
 writer_step TEXT CHECK (writer_step IS NULL OR length(writer_step) BETWEEN 1 AND 100),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24))
) STRICT;

-- The removal-rating lookup queue (legacy `removal-rating-lookups.json`, ADR 0060/0077): one entry per Letterboxd
-- film id, its event references, the claim that fences a lookup attempt and the bounded-retry outcome. `film_id` is
-- the attribution when the Film domain has resolved one; the queue itself never mints or resolves a Film.
CREATE TABLE personal_removal_control (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 dropped_refs INTEGER NOT NULL CHECK (dropped_refs >= 0),
 paused_until TEXT CHECK (paused_until IS NULL OR length(paused_until) IN (20, 24)),
 paused_by TEXT CHECK (paused_by IS NULL OR paused_by IN ('blocked', 'rate_limited', 'upstream_cooldown')),
 legacy_link_json TEXT CHECK (legacy_link_json IS NULL OR length(legacy_link_json) BETWEEN 2 AND 4000),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24))
) STRICT;
INSERT INTO personal_removal_control (id, rev, dropped_refs, paused_until, paused_by, legacy_link_json, updated_at) VALUES (1, 1, 0, NULL, NULL, NULL, '1970-01-01T00:00:00.000Z');

CREATE TABLE personal_removal_lookup (
 lid TEXT PRIMARY KEY CHECK (length(lid) BETWEEN 1 AND 80),
 film_id TEXT REFERENCES film(id),
 url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 300),
 state TEXT NOT NULL CHECK (state IN ('pending', 'rated', 'not_rated', 'gave_up', 'expired', 'conflict', 'not_found')),
 attempts INTEGER NOT NULL CHECK (attempts >= 0),
 enqueued_at TEXT NOT NULL CHECK (length(enqueued_at) IN (20, 24)),
 next_attempt_at TEXT CHECK (next_attempt_at IS NULL OR length(next_attempt_at) IN (20, 24)),
 last_attempt_at TEXT CHECK (last_attempt_at IS NULL OR length(last_attempt_at) IN (20, 24)),
 last_result TEXT CHECK (last_result IS NULL OR length(last_result) BETWEEN 1 AND 40),
 last_error TEXT CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 120),
 rating REAL CHECK (rating IS NULL OR (rating >= 0.5 AND rating <= 5 AND rating * 2 = round(rating * 2))),
 checked_at TEXT CHECK (checked_at IS NULL OR length(checked_at) IN (20, 24)),
 claim_token TEXT CHECK (claim_token IS NULL OR length(claim_token) BETWEEN 1 AND 100),
 claim_at TEXT CHECK (claim_at IS NULL OR length(claim_at) IN (20, 24)),
 legacy INTEGER NOT NULL CHECK (legacy IN (0, 1)),
 legacy_link_json TEXT CHECK (legacy_link_json IS NULL OR length(legacy_link_json) BETWEEN 2 AND 4000),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24))
) STRICT;
CREATE INDEX personal_removal_lookup_due ON personal_removal_lookup(enqueued_at, lid) WHERE state = 'pending';

CREATE TABLE personal_removal_ref (
 lid TEXT NOT NULL REFERENCES personal_removal_lookup(lid) ON DELETE CASCADE,
 event_key TEXT NOT NULL CHECK (length(event_key) BETWEEN 1 AND 200),
 source_run_id TEXT CHECK (source_run_id IS NULL OR length(source_run_id) BETWEEN 1 AND 100),
 at TEXT CHECK (at IS NULL OR length(at) IN (20, 24)),
 resolved INTEGER NOT NULL CHECK (resolved IN (0, 1)),
 checked_at TEXT CHECK (checked_at IS NULL OR length(checked_at) IN (20, 24)),
 issue TEXT CHECK (issue IS NULL OR issue IN ('event_missing', 'film_not_in_event', 'event_unrated', 'event_identity')),
 PRIMARY KEY (lid, event_key)
) STRICT;
CREATE INDEX personal_removal_ref_event ON personal_removal_ref(event_key);
