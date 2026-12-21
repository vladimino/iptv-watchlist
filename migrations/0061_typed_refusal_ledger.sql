-- Schema v61: the typed refusal ledger schema, slice S3b of ADR 0241 (Accepted; AIR-830; follows S3a, AIR-823, which delivered the dormant typed readers and the refusal contract).
-- ONE forward migration, INERT: it is in the repository and is NOT applied to any database by a deploy. Applying it to production D1 is a separate, owner-scoped L3 GO. No Worker
-- code reads or writes any object it adds (the typed refusal writer and reader are S3c, AIR-831), nothing is backfilled, and no proof rule is enabled (`proven_absent` stays
-- modelled with an empty rule set). It adds NO table: the refusal family lives in the existing ledger (ADR 0241 decision 2), not in a sibling table.
-- WHAT IT ADDS to `film_identity_evidence` (ADR 0213, 0215):
--  1. One unary relation `lookup_answer` on ONE deterministic source proposition: `(tmdb_movie | letterboxd_lid, id)`. It has no object and NO Film (`film_id` IS NULL): a refusal is
--     what upstream answered for an id, not a claim that anything exists and not a second id. The table CHECK `(relation = 'exists') = (object_kind IS NULL)` becomes
--     `(relation IN ('exists', 'lookup_answer')) = (object_kind IS NULL)`.
--  2. Two nullable columns, `answer_class` and `rule_version`. The answer digest is `source_root` (64 hex), the observation time `observed_at`, the coverage epoch `source_scope`.
--     `scope_evidence_key` and `supersedes_key` keep their meaning (a scoped withdrawal; a same-`source_scope`, same-`rule_version` supersession of an answer, never of a withdrawal).
--  3. The closed vocabulary, exactly: relation `lookup_answer`; method `upstream_lookup` (only for that relation); answer class `refused` only (an explicit, documented policy refusal;
--     a timeout, 429, 403, challenge, 5xx, transport, import-pending or unclassified answer is NOT a row, ADR 0241 decision 4). An ANSWER row is `restricts`, live (never
--     reconstructed), by one of the six admission-source routes, with a rule version, a digest, an observation time and a coverage epoch. Its only other row kind is a scoped
--     WITHDRAWAL: `refutes` by `owner_statement` or `page_check` (route `owner_action` or an admission-source route) naming an existing row of the same proposition (no forward reference).
--     `proven_absent` is not a value of any column here: no rule is enabled.
--  4. `film_identity_evidence_lookup_open`: a `lookup_answer` row is written only while the Film/Person marker is `d1`/`open`, as every Film-bound row is. The admission generation and
--     the attempt's own S2 reservation remain the fence of the writer's batch (S3c); no control table is added or rebuilt.
-- WHAT IT PRESERVES (re-proved by tests/migration-0061-refusal-ledger.mjs and the pinned older tests): every existing row with every value and its explicit `seq`, the `sqlite_sequence`
-- high-water mark, every v1 evidence key, the unique key, the five indexes, the ten ledger triggers (append-only, exact-key replay, supersession and scope targets, the v42 unbound
-- Discovery rows, the v42 `source_order` rule) and the byte-identical definitions of the two 0056 witness triggers that read the ledger (they are the `identity_evidence_fence_pin`
-- definitions, which the activation gate compares). It does not touch the v44 reconstruction import tables (a reconstructed row cannot be a `lookup_answer`), the writer control tables or any
-- other table.
-- WHY A REBUILD: SQLite cannot alter a CHECK. The ledger is rebuilt in one transaction: the two 0056 triggers that name the ledger are dropped (ALTER TABLE ... RENAME re-parses every
-- trigger and refuses while one names a table that does not exist), the new table is created and filled, the file ABORTS unless the copy is row-for-row identical (count, MAX(seq), the whole
-- column set in both directions, the sequence high-water mark), the old table is dropped (no foreign key references it; DROP TABLE fires no trigger), the new one takes its name, and the
-- indexes, the triggers and the two 0056 triggers are created again. A D1 batch is one transaction: a failed step rolls back the whole file and the schema stays at version 60.
-- It follows a complete version 60 and refuses anything else before an object is touched: the first statement inserts a second schema_contract row and so aborts the file. The version
-- becomes 61 and never goes down. Numbering: 0061 is the next free number on main at the time of writing; whichever of two open files lands second is renumbered at merge.
-- Identifiers, digests, versions and ISO-8601 UTC times only: no title, name, payload or personal data. D1 evaluates a LIKE or GLOB pattern of at most 50 bytes, so every time CHECK
-- is split into short GLOB and substr() tests.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 60)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_search_term')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_search_sort')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_identity_evidence' AND sql LIKE '%source_order%' AND sql NOT LIKE '%answer_class%')
 AND (
  SELECT COUNT(*) FROM sqlite_master
  WHERE type = 'trigger' AND tbl_name = 'film_identity_evidence' AND name IN (
   'film_identity_evidence_insert_open', 'film_identity_evidence_insert_conflict', 'film_identity_evidence_no_update', 'film_identity_evidence_no_delete',
   'film_identity_evidence_insert_shape', 'film_identity_evidence_film_bound', 'film_identity_evidence_scope_target', 'film_identity_evidence_supersedes_target',
   'film_identity_evidence_source_order', 'film_identity_evidence_scope_arrival'
  )
 ) = 10
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'film_identity_evidence') = 10
 AND (
  SELECT COUNT(*) FROM sqlite_master
  WHERE type = 'index' AND tbl_name = 'film_identity_evidence' AND name IN (
   'film_identity_evidence_subject', 'film_identity_evidence_object', 'film_identity_evidence_scope', 'film_identity_evidence_superseded_once', 'film_identity_evidence_scope_ref'
  )
 ) = 5
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'film_identity_evidence' AND name NOT LIKE 'sqlite_autoindex%') = 5
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM identity_evidence_fence_pin) = 5
 AND (
  SELECT COUNT(*) FROM sqlite_master AS m
  JOIN identity_evidence_fence_pin AS p ON p.name = m.name AND p.definition = m.sql
  WHERE m.type = 'trigger'
 ) = 5
 AND (SELECT COUNT(*) FROM sqlite_master WHERE sql LIKE '%film_identity_evidence%' AND type = 'trigger' AND tbl_name <> 'film_identity_evidence') = 2
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('film_identity_evidence_v61', 'film_identity_evidence_lookup_open'))
);

-- 1. The two 0056 triggers that name the ledger. They are created again, byte for byte, in step 6 (the activation gate compares them with identity_evidence_fence_pin).
DROP TRIGGER discovery_decision_history_commit_fence;
DROP TRIGGER film_external_id_bridge_claim_commit_fence;

-- 2. The new ledger. Columns and their order are those of 0041 plus `source_order` (0042), then the two new ones. Every CHECK of 0041/0042 is kept; two are widened or added.
CREATE TABLE film_identity_evidence_v61 (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 evidence_key TEXT NOT NULL UNIQUE CHECK (length(evidence_key) = 64 AND evidence_key NOT GLOB '*[^0-9a-f]*'),
 film_id TEXT CHECK (film_id IS NULL OR (length(film_id) BETWEEN 6 AND 300 AND substr(film_id, 1, 5) = 'film:')),
 subject_kind TEXT NOT NULL,
 subject_value TEXT NOT NULL CHECK (length(subject_value) BETWEEN 1 AND 300),
 relation TEXT NOT NULL,
 object_kind TEXT,
 object_value TEXT CHECK (object_value IS NULL OR length(object_value) BETWEEN 1 AND 300),
 polarity TEXT NOT NULL CHECK (polarity IN ('asserts', 'restricts', 'refutes')),
 route TEXT NOT NULL,
 method TEXT NOT NULL,
 source_root TEXT CHECK (source_root IS NULL OR length(source_root) BETWEEN 1 AND 300),
 source_ref TEXT CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 300),
 source_scope TEXT CHECK (source_scope IS NULL OR length(source_scope) BETWEEN 1 AND 300),
 scope_evidence_key TEXT CHECK (scope_evidence_key IS NULL OR (length(scope_evidence_key) = 64 AND scope_evidence_key NOT GLOB '*[^0-9a-f]*')),
 supersedes_key TEXT CHECK (supersedes_key IS NULL OR (length(supersedes_key) = 64 AND supersedes_key NOT GLOB '*[^0-9a-f]*')),
 observed_at TEXT CHECK (observed_at IS NULL OR (length(observed_at) BETWEEN 20 AND 32 AND substr(observed_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(observed_at, 11, 1) = 'T' AND substr(observed_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(observed_at, -1) = 'Z' AND observed_at NOT GLOB '*[^0-9TZ:.-]*')),
 origin TEXT NOT NULL CHECK (origin IN ('live', 'reconstruction')),
 reconstruction_run TEXT CHECK (reconstruction_run IS NULL OR length(reconstruction_run) BETWEEN 1 AND 200),
 reconstructed_from TEXT CHECK (reconstructed_from IS NULL OR length(reconstructed_from) BETWEEN 1 AND 300),
 request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 200),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) BETWEEN 20 AND 32 AND substr(recorded_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND substr(recorded_at, 11, 1) = 'T' AND substr(recorded_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND substr(recorded_at, -1) = 'Z' AND recorded_at NOT GLOB '*[^0-9TZ:.-]*'),
 source_order INTEGER CHECK (source_order IS NULL OR source_order >= 1),
 -- Only a `lookup_answer` row carries them (the CHECK below). `refused` is the only class a row may hold; the rule version is printable ASCII, as the reader contract validates it.
 answer_class TEXT CHECK (answer_class IS NULL OR answer_class = 'refused'),
 rule_version TEXT CHECK (rule_version IS NULL OR (length(rule_version) BETWEEN 1 AND 80 AND rule_version NOT GLOB '*[^!-~]*')),
 CHECK ((object_kind IS NULL) = (object_value IS NULL)),
 CHECK ((relation IN ('exists', 'lookup_answer')) = (object_kind IS NULL)),
 CHECK (origin = 'reconstruction' OR (reconstruction_run IS NULL AND reconstructed_from IS NULL)),
 CHECK (origin = 'live' OR (reconstruction_run IS NOT NULL AND reconstructed_from IS NOT NULL)),
 CHECK (origin = 'reconstruction' OR (route <> 'unknown' AND source_root IS NOT NULL AND observed_at IS NOT NULL)),
 CHECK (method <> 'title_year_search' OR polarity = 'restricts'),
 CHECK (polarity <> 'refutes' OR method IN ('owner_statement', 'page_check')),
 CHECK (scope_evidence_key IS NULL OR (polarity = 'refutes' AND scope_evidence_key <> evidence_key)),
 CHECK (supersedes_key IS NULL OR supersedes_key <> evidence_key),
 -- The refusal family (ADR 0241 decisions 2, 4 and 6), a backstop of the shape trigger: no columns outside it, and inside it exactly two row kinds.
 CHECK (relation = 'lookup_answer' OR (answer_class IS NULL AND rule_version IS NULL)),
 -- NULL-safe: a CHECK passes on NULL, so a missing class or digest must evaluate to false, not NULL.
 CHECK (relation <> 'lookup_answer' OR COALESCE((
  film_id IS NULL AND source_order IS NULL AND origin = 'live' AND subject_kind IN ('tmdb_movie', 'letterboxd_lid')
  AND (subject_kind <> 'tmdb_movie' OR (length(subject_value) <= 12 AND subject_value NOT GLOB '*[^0-9]*' AND substr(subject_value, 1, 1) <> '0'))
  AND (subject_kind <> 'letterboxd_lid' OR (length(subject_value) <= 80 AND subject_value NOT GLOB '*[^A-Za-z0-9_-]*'))
  AND (
   (polarity = 'restricts' AND method = 'upstream_lookup' AND route IN ('epg_programme', 'discovery_scan', 'letterboxd_export_import', 'letterboxd_rated_archive', 'ratings_diary', 'watchlist_admission')
    AND answer_class = 'refused' AND rule_version IS NOT NULL AND length(source_root) = 64 AND source_root NOT GLOB '*[^0-9a-f]*'
    AND observed_at IS NOT NULL AND source_scope IS NOT NULL AND scope_evidence_key IS NULL)
   OR (polarity = 'refutes' AND method IN ('owner_statement', 'page_check') AND route IN ('epg_programme', 'discovery_scan', 'letterboxd_export_import', 'letterboxd_rated_archive', 'ratings_diary', 'watchlist_admission', 'owner_action')
    AND scope_evidence_key IS NOT NULL AND answer_class IS NULL AND rule_version IS NULL AND supersedes_key IS NULL)
  )
 ), 0))
) STRICT;

-- 3. Copy every row, in order, with its explicit seq. The old triggers still guard the old table; the new one has none yet, so nothing fires. The new columns stay NULL.
INSERT INTO film_identity_evidence_v61 (seq, evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_root, source_ref, source_scope, scope_evidence_key, supersedes_key, observed_at, origin, reconstruction_run, reconstructed_from, request_id, recorded_at, source_order)
SELECT seq, evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_root, source_ref, source_scope, scope_evidence_key, supersedes_key, observed_at, origin, reconstruction_run, reconstructed_from, request_id, recorded_at, source_order FROM film_identity_evidence ORDER BY seq;

-- The AUTOINCREMENT high-water mark of the old table, which can exceed MAX(seq): the next seq must not reuse a number the old ledger once issued.
DELETE FROM sqlite_sequence WHERE name = 'film_identity_evidence_v61';
INSERT INTO sqlite_sequence (name, seq) SELECT 'film_identity_evidence_v61', seq FROM sqlite_sequence WHERE name = 'film_identity_evidence';

-- 4. ABORT unless the copy is row for row identical (any mismatch aborts the file and rolls the transaction back).
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM film_identity_evidence) = (SELECT COUNT(*) FROM film_identity_evidence_v61)
 AND COALESCE((SELECT MAX(seq) FROM film_identity_evidence), 0) = COALESCE((SELECT MAX(seq) FROM film_identity_evidence_v61), 0)
 AND COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'film_identity_evidence'), 0) = COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'film_identity_evidence_v61'), 0)
 AND NOT EXISTS (SELECT seq, evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_root, source_ref, source_scope, scope_evidence_key, supersedes_key, observed_at, origin, reconstruction_run, reconstructed_from, request_id, recorded_at, source_order FROM film_identity_evidence EXCEPT SELECT seq, evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_root, source_ref, source_scope, scope_evidence_key, supersedes_key, observed_at, origin, reconstruction_run, reconstructed_from, request_id, recorded_at, source_order FROM film_identity_evidence_v61)
 AND NOT EXISTS (SELECT seq, evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_root, source_ref, source_scope, scope_evidence_key, supersedes_key, observed_at, origin, reconstruction_run, reconstructed_from, request_id, recorded_at, source_order FROM film_identity_evidence_v61 EXCEPT SELECT seq, evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_root, source_ref, source_scope, scope_evidence_key, supersedes_key, observed_at, origin, reconstruction_run, reconstructed_from, request_id, recorded_at, source_order FROM film_identity_evidence)
 AND NOT EXISTS (SELECT 1 FROM film_identity_evidence_v61 WHERE answer_class IS NOT NULL OR rule_version IS NOT NULL)
);

-- 5. Replace the table. Dropping it drops its indexes and triggers; the name is then free for the new table, whose sqlite_sequence entry follows the rename.
DROP TABLE film_identity_evidence;
ALTER TABLE film_identity_evidence_v61 RENAME TO film_identity_evidence;

CREATE INDEX film_identity_evidence_subject ON film_identity_evidence (subject_kind, subject_value);
CREATE INDEX film_identity_evidence_object ON film_identity_evidence (object_kind, object_value) WHERE object_kind IS NOT NULL;
CREATE INDEX film_identity_evidence_scope ON film_identity_evidence (source_scope) WHERE source_scope IS NOT NULL;
CREATE UNIQUE INDEX film_identity_evidence_superseded_once ON film_identity_evidence (supersedes_key) WHERE supersedes_key IS NOT NULL;
CREATE INDEX film_identity_evidence_scope_ref ON film_identity_evidence (scope_evidence_key) WHERE scope_evidence_key IS NOT NULL;

-- The ledger triggers of 0041 and 0042, unchanged except where marked.
CREATE TRIGGER film_identity_evidence_insert_open
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN NEW.film_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_not_open');
END;

-- NEW in 0061: the same marker fence for the one unbound row kind that is not a Discovery observation.
CREATE TRIGGER film_identity_evidence_lookup_open
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN NEW.relation = 'lookup_answer' AND NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_not_open');
END;

CREATE TRIGGER film_identity_evidence_insert_conflict
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
BEGIN
 SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM film_identity_evidence WHERE evidence_key = NEW.evidence_key);
 SELECT RAISE(ABORT, 'film_identity_evidence_seq_taken') WHERE NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM film_identity_evidence WHERE seq = NEW.seq);
 SELECT RAISE(ABORT, 'film_identity_evidence_superseded_once')
 WHERE NEW.supersedes_key IS NOT NULL AND EXISTS (SELECT 1 FROM film_identity_evidence WHERE supersedes_key = NEW.supersedes_key);
END;

CREATE TRIGGER film_identity_evidence_no_update
BEFORE UPDATE ON film_identity_evidence
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_append_only');
END;

CREATE TRIGGER film_identity_evidence_no_delete
BEFORE DELETE ON film_identity_evidence
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_append_only');
END;

-- Widened in 0061: relation `lookup_answer` and method `upstream_lookup`, with the subject, object, Film, route and method rules of the refusal family.
CREATE TRIGGER film_identity_evidence_insert_shape
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN NEW.subject_kind NOT IN ('letterboxd_lid', 'letterboxd_short_code', 'tmdb_movie', 'tmdb_tv', 'discovery_observation', 'film')
 OR (NEW.object_kind IS NOT NULL AND NEW.object_kind NOT IN ('letterboxd_lid', 'letterboxd_short_code', 'tmdb_movie', 'tmdb_tv'))
 OR NEW.relation NOT IN ('same_work', 'film_has_id', 'candidate_for', 'exists', 'lookup_answer')
 OR NEW.route NOT IN ('epg_programme', 'discovery_scan', 'letterboxd_export_import', 'letterboxd_rated_archive', 'ratings_diary', 'watchlist_admission', 'ratings_alias_bridge', 'owner_action', 'unknown')
 OR NEW.method NOT IN ('title_only', 'title_year', 'title_year_search', 'tmdb_detail_check', 'page_check', 'alias_bridge', 'owner_statement', 'known_alias', 'upstream_lookup')
 OR (NEW.relation = 'same_work' AND (NEW.subject_kind NOT IN ('letterboxd_lid', 'letterboxd_short_code', 'tmdb_movie', 'tmdb_tv') OR NEW.subject_kind || ':' || NEW.subject_value >= NEW.object_kind || ':' || NEW.object_value))
 OR (NEW.relation = 'film_has_id' AND NEW.subject_kind <> 'film')
 OR (NEW.relation <> 'film_has_id' AND NEW.subject_kind = 'film')
 OR (NEW.relation = 'candidate_for' AND (NEW.subject_kind <> 'discovery_observation' OR NEW.object_kind NOT IN ('tmdb_movie', 'tmdb_tv')))
 OR (NEW.relation = 'lookup_answer' AND (NEW.subject_kind NOT IN ('tmdb_movie', 'letterboxd_lid') OR NEW.object_kind IS NOT NULL OR NEW.film_id IS NOT NULL))
 OR (NEW.relation = 'lookup_answer' AND NEW.route NOT IN ('epg_programme', 'discovery_scan', 'letterboxd_export_import', 'letterboxd_rated_archive', 'ratings_diary', 'watchlist_admission', 'owner_action'))
 OR (NEW.method = 'upstream_lookup' AND NEW.relation <> 'lookup_answer')
 OR (NEW.subject_kind = 'film' AND (length(NEW.subject_value) < 6 OR substr(NEW.subject_value, 1, 5) <> 'film:'))
 OR (NEW.subject_kind IN ('tmdb_movie', 'tmdb_tv') AND (NEW.subject_value GLOB '*[^0-9]*' OR substr(NEW.subject_value, 1, 1) = '0'))
 OR (NEW.object_kind IN ('tmdb_movie', 'tmdb_tv') AND (NEW.object_value GLOB '*[^0-9]*' OR substr(NEW.object_value, 1, 1) = '0'))
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_shape');
END;

CREATE TRIGGER film_identity_evidence_source_order
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN NEW.source_order IS NOT NULL AND NEW.route <> 'owner_action'
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_source_order');
END;

-- Widened in 0061: an unbound row is also admitted as a `lookup_answer` (a refusal names no Film).
CREATE TRIGGER film_identity_evidence_film_bound
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN NEW.film_id IS NULL AND NOT (NEW.relation = 'candidate_for' AND NEW.subject_kind = 'discovery_observation' AND NEW.route IN ('discovery_scan', 'owner_action'))
 AND NEW.relation <> 'lookup_answer'
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_unbound');
END;

-- Narrowed in 0061 for the new relation only: a forward withdrawal (a target that does not exist yet) stays a Discovery owner-row privilege; a refusal withdrawal names an existing row.
CREATE TRIGGER film_identity_evidence_scope_target
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN NEW.scope_evidence_key IS NOT NULL AND (
 (EXISTS (SELECT 1 FROM film_identity_evidence AS p WHERE p.evidence_key = NEW.scope_evidence_key)
  AND NOT EXISTS (
   SELECT 1 FROM film_identity_evidence AS p
   WHERE p.evidence_key = NEW.scope_evidence_key
   AND p.subject_kind = NEW.subject_kind AND p.subject_value = NEW.subject_value AND p.relation = NEW.relation
   AND p.object_kind IS NEW.object_kind AND p.object_value IS NEW.object_value
  ))
 OR (NOT EXISTS (SELECT 1 FROM film_identity_evidence AS p WHERE p.evidence_key = NEW.scope_evidence_key)
  AND NOT (NEW.film_id IS NULL AND NEW.route = 'owner_action' AND NEW.relation <> 'lookup_answer'))
)
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_scope');
END;

-- Narrowed in 0061 for the new relation only: a `lookup_answer` supersedes only a refusal ANSWER (restricts, refused) of the SAME rule version, besides the unchanged proposition, route and
-- source_scope. A different rule version (or epoch) is an independent observation, never a replacement, and an answer never supersedes a withdrawal. Every other relation is unchanged.
CREATE TRIGGER film_identity_evidence_supersedes_target
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN NEW.supersedes_key IS NOT NULL AND (NOT EXISTS (
 SELECT 1 FROM film_identity_evidence AS p
 WHERE p.evidence_key = NEW.supersedes_key
 AND p.subject_kind = NEW.subject_kind AND p.subject_value = NEW.subject_value AND p.relation = NEW.relation
 AND p.object_kind IS NEW.object_kind AND p.object_value IS NEW.object_value
 AND p.route = NEW.route AND p.source_scope IS NEW.source_scope
) OR (NEW.relation = 'lookup_answer' AND NOT EXISTS (
 SELECT 1 FROM film_identity_evidence AS p
 WHERE p.evidence_key = NEW.supersedes_key AND p.polarity = 'restricts' AND p.answer_class = 'refused' AND p.rule_version IS NEW.rule_version
)))
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_supersedes');
END;

CREATE TRIGGER film_identity_evidence_scope_arrival
BEFORE INSERT ON film_identity_evidence
FOR EACH ROW
WHEN EXISTS (
 SELECT 1 FROM film_identity_evidence AS w
 WHERE w.scope_evidence_key = NEW.evidence_key
 AND NOT (w.subject_kind = NEW.subject_kind AND w.subject_value = NEW.subject_value AND w.relation = NEW.relation
  AND w.object_kind IS NEW.object_kind AND w.object_value IS NEW.object_value)
)
BEGIN
 SELECT RAISE(ABORT, 'film_identity_evidence_scope');
END;

-- 6. The two 0056 witness triggers, byte for byte as in 0056 (the definitions pinned in identity_evidence_fence_pin).
CREATE TRIGGER discovery_decision_history_commit_fence
BEFORE INSERT ON discovery_decision_history
FOR EACH ROW
WHEN NEW.writer IN ('resolver_chunk', 'owner', 'discovery_identity_correct', 'discovery_identity_revoke', 'discovery_reconsider')
 AND EXISTS (
  SELECT 1 FROM identity_evidence_writer AS control
  WHERE control.state IN ('pending', 'on')
   AND control.writer = CASE NEW.writer WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner' END
 )
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')
 WHERE NOT EXISTS (
  SELECT 1 FROM identity_evidence_commit_witness AS w
  JOIN identity_evidence_writer AS control ON control.writer = w.writer
  WHERE w.effect_kind = 'history' AND w.ref1 = NEW.observation_key AND w.ref2 = CAST(NEW.revision AS TEXT) AND w.ref3 = NEW.writer AND w.payload = NEW.payload_json
   AND w.writer = CASE NEW.writer WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner' END
   AND w.control_generation = control.generation
   AND (w.mode = 'exempt' OR (
    EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key1)
    AND (w.key2 IS NULL OR EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key2))
   ))
 );
 DELETE FROM identity_evidence_commit_witness
 WHERE effect_kind = 'history' AND ref1 = NEW.observation_key AND ref2 = CAST(NEW.revision AS TEXT) AND ref3 = NEW.writer;
END;

CREATE TRIGGER film_external_id_bridge_claim_commit_fence
BEFORE INSERT ON film_external_id
FOR EACH ROW
WHEN NEW.scheme = 'letterboxd' AND NEW.trusted = 1 AND NEW.conflicting = 0
 AND CASE WHEN json_valid(NEW.provenance_json) THEN json_extract(NEW.provenance_json, '$.source') END = 'ratings_alias_bridge'
 AND CASE WHEN json_valid(NEW.provenance_json) THEN json_extract(NEW.provenance_json, '$.adr') END = '0184'
 AND EXISTS (SELECT 1 FROM identity_evidence_writer AS control WHERE control.writer = 'claim_alias_bridge' AND control.state IN ('pending', 'on'))
BEGIN
 SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')
 WHERE NOT EXISTS (
  SELECT 1 FROM identity_evidence_commit_witness AS w
  JOIN identity_evidence_writer AS control ON control.writer = w.writer
  WHERE w.effect_kind = 'claim' AND w.ref1 = NEW.film_id AND w.ref2 = NEW.value
   AND w.ref3 = CASE WHEN json_valid(NEW.provenance_json) THEN CAST(json_extract(NEW.provenance_json, '$.tmdb') AS TEXT) END
   AND w.payload = '' AND w.writer = 'claim_alias_bridge' AND w.control_generation = control.generation
   AND (w.mode = 'exempt' OR EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key1))
 );
 DELETE FROM identity_evidence_commit_witness
 WHERE effect_kind = 'claim' AND ref1 = NEW.film_id AND ref2 = NEW.value
  AND ref3 = CASE WHEN json_valid(NEW.provenance_json) THEN CAST(json_extract(NEW.provenance_json, '$.tmdb') AS TEXT) END;
END;

-- 7. ABORT unless the 0056 pins still equal the live definitions and every object is back (a rebuilt table that lost a dependent would otherwise go unnoticed).
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM identity_evidence_fence_pin) = 5
 AND (
  SELECT COUNT(*) FROM sqlite_master AS m
  JOIN identity_evidence_fence_pin AS p ON p.name = m.name AND p.definition = m.sql
  WHERE m.type = 'trigger'
 ) = 5
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'film_identity_evidence') = 11
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'film_identity_evidence' AND name NOT LIKE 'sqlite_autoindex%') = 5
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'film_identity_evidence_v61')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_identity_evidence' AND sql LIKE '%answer_class%')
);

CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade
BEFORE UPDATE OF version ON schema_contract
FOR EACH ROW
WHEN NEW.id = 1 AND NEW.version < OLD.version
BEGIN
 SELECT RAISE(ABORT, 'schema_contract_downgrade');
END;

UPDATE schema_contract
SET version = 61,
    note = 'Schema v61: the typed refusal family of the identity evidence ledger (relation lookup_answer, answer_class, rule_version; the ledger rebuilt with every row, seq and trigger kept; inert until S3c writes it). Follows a complete version 60.'
WHERE id = 1 AND version = 60;
