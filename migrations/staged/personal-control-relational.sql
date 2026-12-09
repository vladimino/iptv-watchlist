-- STAGED, UNNUMBERED, INERT (AIR-841, ADR 0246 node I5b). The relational Stage C control and import state of Personal: the Diary-identity check reservation and backlog, the rated-candidate archive state, the baseline chunk intent / per-item application / terminal receipt, the documents-manifest that gates the moved coordination documents, and the sync run lease, executor mode and orchestration control record. This file is NOT part of the active chain: every reader of `migrations/NNNN_*.sql` reads only the top-level directory and never this one. It reserves NO migration number (the schema-delivery gate of docs/process/agent-workflow.md: a number is chosen only against the then-actual main and queue). The apply is owner-gated G1 of ADR 0246, shared with the I1 file below: only then is a number assigned, the predecessor guard written for the then-actual schema version, the `schema_contract` version raised and the file moved into the chain. Until then `src/personal-control.js` is compatible with the current schema and is imported by nothing.
-- Applies AFTER migrations/staged/personal-facts-relational.sql (AIR-836, node I1): it reuses that file's `personal_stage` marker (the Stage C row) and `personal_guard` one-row CHECK target, and adds no second marker, scheduler or guard table. Ownership boundary with AIR-840 (node I5a): this file owns the Stage C ROWS; I5a owns porting the guard SHAPES (reservation, admissionGuards, sync epoch, executor fence) into the new fact batch builder and the legacy slice fences. The reservation predicate over these rows is exported by `src/personal-control.js` for I5a to consume; no guard shape is duplicated here.
-- Contents, in order (ADR 0246 decisions 6.1 C, 6.2, 6.3, 10 and 14):
--  1. `personal_diary_identity`: one row per Diary id of the shared identity check (the former `films` map of `scans/diary-identity.json`): slug, reason, retained class, charged attempts and transport streak, queue and retry times, the exclusive check reservation (`reservation_check_id` / `reservation_until`, at most one live holder) and the entry `rev` compare-and-swap token that replaces the document's JSON-equality `expect`.
--  2. `personal_diary_backlog`: ids the full identity document could not take (the former `backlog` map, cap 2 000 against the identity cap 200). An id is in exactly one of the two tables; triggers refuse an overlap, and a move is one writer batch (delete from one, insert into the other).
--  3. `personal_rated_archive`: the head of one archive's rated-candidates document (the former `rated-candidates.json`): generated time, the mutation `revision` that rises inside every compare-and-swap, and the scan checkpoint (cursor code and the stopped evidence).
--  4. `personal_rated_candidate`: one candidate row of an archive, keyed `(archive_sha256, code)`: state (`pending`, `admitting`, `verified`, `needs_review`, `removed`), reason, rating, names, claimed and intended movie ids, the resolving `film_id` when admission has proved one (evidence, never a second resolver here), chunk, source attempts (the retained budget of 6 is a CHECK bound) and evidence JSON bounded at 4 000 bytes.
--  5. `personal_import_intent`: the durable intent of one baseline chunk, written before any per-item effect: the items hash, the origin, the item count. The legacy intent's `viewBefore` projection before-image is NOT carried: it belongs to the Stage A `ratings_view` projection and retires with it.
--  6. `personal_import_chunk_item` and `personal_import_chunk_item_fact`: the per-item application of a chunk, committed SEPARATELY from the terminal receipt (ADR 0246 decision 10): each item pins its planned facts and normalized digest (the intent hash is derived by the module from the retained normalized items, never caller-supplied), each item is `planned`, `applied` or `conflict`, and each fact it wrote is one row with its observation id and outcome, so the receipt can assert unwritten items instead of containing them.
--  7. `personal_import_receipt`: the terminal receipt of one chunk, immutable. Triggers refuse a receipt without the matching intent/items hash and a receipt whose counts disagree with the item rows; the sealing batch itself asserts the operation-history fingerprints (a refused batch writes no receipt).
--  8. `personal_documents_manifest` and `personal_documents_manifest_key`: the complete-import manifest of the moved coordination documents (ADR 0222 mechanism, relational form): schema version, completeness, the listed key count and inventory SHA-256, and the listed keys themselves as rows. A manifest row whose count or hash disagrees with its key rows is inconsistent and fails closed in the reader, exactly as the document form does.
--  9. `personal_sync_run`: one Ratings run record (the former `run.json`): state, phase, the step lease (`lease_step` / `lease_expires_at`, at most one live step), checkpoint, outcome and the executor `epoch` every write is fenced by.
-- 10. `personal_executor`: the singleton executor mode row (the former `executor.json`): mode, from/target, epoch, drain state. An absent row means `external` at epoch 0, exactly as the absent document does.
-- 11. `personal_orchestration`: the singleton last-control record (the former `orchestration.json`): run key, instance, phase, checkpoint evidence, the persisted retry budget (consecutive and total, capped by the retained orchestration policy in code) with cooldown and quarantine. An absent row means the empty control record.
-- Every table is created EMPTY. Triggers only abort a write that breaks a stated invariant; none of them writes a row. No existing row changes and no existing object is touched. The Stage A fact rows, the Diary viewings (I4) and the listing evidence (I7) are not in this file.

CREATE TABLE personal_diary_identity (
 lid TEXT PRIMARY KEY CHECK (length(lid) BETWEEN 1 AND 80 AND lid NOT GLOB '*[^A-Za-z0-9_-]*'),
 slug TEXT CHECK (slug IS NULL OR (length(slug) BETWEEN 1 AND 200 AND slug NOT GLOB '*[^a-z0-9-]*')),
 tmdb TEXT CHECK (tmdb IS NULL OR (length(tmdb) BETWEEN 1 AND 12 AND tmdb GLOB '[1-9]*' AND tmdb NOT GLOB '*[^0-9]*')),
 reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
 class TEXT NOT NULL CHECK (class IN ('transport', 'not_now', 'gone', 'definite', 'settled', 'intent')),
 attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 6),
 streak INTEGER NOT NULL CHECK (streak >= 0),
 queued_at TEXT NOT NULL CHECK (length(queued_at) IN (20, 24)),
 next_attempt_at TEXT CHECK (next_attempt_at IS NULL OR length(next_attempt_at) IN (20, 24)),
 last_attempt_at TEXT CHECK (last_attempt_at IS NULL OR length(last_attempt_at) IN (20, 24)),
 route TEXT CHECK (route IS NULL OR route IN ('ratings_diary', 'watchlist_admission')),
 requeued_by TEXT CHECK (requeued_by IS NULL OR length(requeued_by) BETWEEN 1 AND 100),
 requeued_at TEXT CHECK (requeued_at IS NULL OR length(requeued_at) IN (20, 24)),
 requeued_why TEXT CHECK (requeued_why IS NULL OR length(requeued_why) BETWEEN 1 AND 200),
 check_id TEXT CHECK (check_id IS NULL OR (length(check_id) BETWEEN 1 AND 80 AND check_id NOT GLOB '*[^A-Za-z0-9_-]*')),
 reservation_check_id TEXT CHECK (reservation_check_id IS NULL OR (length(reservation_check_id) BETWEEN 1 AND 80 AND reservation_check_id NOT GLOB '*[^A-Za-z0-9_-]*')),
 reservation_until TEXT CHECK (reservation_until IS NULL OR length(reservation_until) IN (20, 24)),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 CHECK ((reservation_check_id IS NULL) = (reservation_until IS NULL))
) STRICT;
CREATE INDEX personal_diary_identity_due ON personal_diary_identity(next_attempt_at, queued_at, lid);

CREATE TABLE personal_diary_backlog (
 lid TEXT PRIMARY KEY CHECK (length(lid) BETWEEN 1 AND 80 AND lid NOT GLOB '*[^A-Za-z0-9_-]*'),
 slug TEXT CHECK (slug IS NULL OR (length(slug) BETWEEN 1 AND 200 AND slug NOT GLOB '*[^a-z0-9-]*')),
 queued_at TEXT NOT NULL CHECK (length(queued_at) IN (20, 24)),
 attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 6),
 requeued_by TEXT CHECK (requeued_by IS NULL OR length(requeued_by) BETWEEN 1 AND 100),
 requeued_at TEXT CHECK (requeued_at IS NULL OR length(requeued_at) IN (20, 24)),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24))
) STRICT;
CREATE INDEX personal_diary_backlog_queue ON personal_diary_backlog(queued_at, lid);

-- An id is in exactly one of the identity document's two maps (ADR 0207 decision 4b, retained). The writer moves an id between them inside one batch (delete, then insert); these triggers refuse a direct insert that would hold it in both.
CREATE TRIGGER personal_diary_identity_not_backlogged BEFORE INSERT ON personal_diary_identity
WHEN EXISTS (SELECT 1 FROM personal_diary_backlog WHERE lid = NEW.lid)
BEGIN
 SELECT RAISE(ABORT, 'personal_diary_identity_overlap');
END;
CREATE TRIGGER personal_diary_backlog_not_entry BEFORE INSERT ON personal_diary_backlog
WHEN EXISTS (SELECT 1 FROM personal_diary_identity WHERE lid = NEW.lid)
BEGIN
 SELECT RAISE(ABORT, 'personal_diary_backlog_overlap');
END;

CREATE TABLE personal_rated_archive (
 archive_sha256 TEXT PRIMARY KEY CHECK (length(archive_sha256) = 64 AND archive_sha256 NOT GLOB '*[^0-9a-f]*'),
 generated_at TEXT NOT NULL CHECK (length(generated_at) IN (20, 24)),
 revision INTEGER NOT NULL CHECK (revision >= 0),
 checkpoint_cursor TEXT CHECK (checkpoint_cursor IS NULL OR (length(checkpoint_cursor) BETWEEN 1 AND 80 AND checkpoint_cursor NOT GLOB '*[^A-Za-z0-9_-]*')),
 checkpoint_stopped_json TEXT CHECK (checkpoint_stopped_json IS NULL OR length(checkpoint_stopped_json) BETWEEN 1 AND 4000),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24))
) STRICT;

CREATE TABLE personal_rated_candidate (
 archive_sha256 TEXT NOT NULL REFERENCES personal_rated_archive(archive_sha256),
 code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 80 AND code NOT GLOB '*[^A-Za-z0-9_-]*'),
 state TEXT NOT NULL CHECK (state IN ('pending', 'admitting', 'verified', 'needs_review', 'removed')),
 reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
 rating REAL CHECK (rating IS NULL OR (rating >= 0.5 AND rating <= 5 AND rating * 2 = round(rating * 2))),
 observed_at TEXT NOT NULL CHECK (length(observed_at) IN (20, 24)),
 name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 300),
 year INTEGER CHECK (year IS NULL OR year >= 0),
 historical_tmdb TEXT CHECK (historical_tmdb IS NULL OR (length(historical_tmdb) BETWEEN 1 AND 12 AND historical_tmdb GLOB '[1-9]*' AND historical_tmdb NOT GLOB '*[^0-9]*')),
 tmdb TEXT CHECK (tmdb IS NULL OR (length(tmdb) BETWEEN 1 AND 12 AND tmdb GLOB '[1-9]*' AND tmdb NOT GLOB '*[^0-9]*')),
 intended_tmdb TEXT CHECK (intended_tmdb IS NULL OR (length(intended_tmdb) BETWEEN 1 AND 12 AND intended_tmdb GLOB '[1-9]*' AND intended_tmdb NOT GLOB '*[^0-9]*')),
 film_id TEXT REFERENCES film(id),
 film_path TEXT CHECK (film_path IS NULL OR length(film_path) BETWEEN 1 AND 400),
 kind TEXT CHECK (kind IS NULL OR length(kind) BETWEEN 1 AND 40),
 proof_digest TEXT CHECK (proof_digest IS NULL OR (length(proof_digest) = 64 AND proof_digest NOT GLOB '*[^0-9a-f]*')),
 chunk INTEGER CHECK (chunk IS NULL OR chunk >= 0),
 registered_at TEXT NOT NULL CHECK (length(registered_at) IN (20, 24)),
 source_attempts INTEGER NOT NULL CHECK (source_attempts BETWEEN 0 AND 6),
 source_reason TEXT CHECK (source_reason IS NULL OR length(source_reason) BETWEEN 1 AND 60),
 enrichment_json TEXT CHECK (enrichment_json IS NULL OR length(enrichment_json) BETWEEN 1 AND 4000),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 PRIMARY KEY (archive_sha256, code),
 CHECK (state <> 'verified' OR tmdb IS NOT NULL OR film_id IS NOT NULL)
) STRICT;
CREATE INDEX personal_rated_candidate_state ON personal_rated_candidate(archive_sha256, state, code);
CREATE INDEX personal_rated_candidate_tmdb ON personal_rated_candidate(tmdb) WHERE tmdb IS NOT NULL;
CREATE INDEX personal_rated_candidate_film ON personal_rated_candidate(film_id) WHERE film_id IS NOT NULL;

CREATE TABLE personal_import_intent (
 archive_sha256 TEXT NOT NULL CHECK (length(archive_sha256) = 64 AND archive_sha256 NOT GLOB '*[^0-9a-f]*'),
 chunk_no INTEGER NOT NULL CHECK (chunk_no BETWEEN 0 AND 10000),
 items_hash TEXT NOT NULL CHECK (length(items_hash) = 64 AND items_hash NOT GLOB '*[^0-9a-f]*'),
 origin_generated_at TEXT NOT NULL CHECK (length(origin_generated_at) IN (20, 24)),
 origin_generated_source TEXT NOT NULL CHECK (origin_generated_source IN ('archive_name', 'owner_declared')),
 item_count INTEGER NOT NULL CHECK (item_count BETWEEN 1 AND 200),
 opened_at TEXT NOT NULL CHECK (length(opened_at) IN (20, 24)),
 PRIMARY KEY (archive_sha256, chunk_no)
) STRICT;

CREATE TABLE personal_import_chunk_item (
 archive_sha256 TEXT NOT NULL,
 chunk_no INTEGER NOT NULL,
 lid TEXT NOT NULL CHECK (length(lid) BETWEEN 1 AND 80 AND lid NOT GLOB '*[^A-Za-z0-9_-]*'),
 tmdb TEXT CHECK (tmdb IS NULL OR (length(tmdb) BETWEEN 1 AND 12 AND tmdb GLOB '[1-9]*' AND tmdb NOT GLOB '*[^0-9]*')),
 identity_kind TEXT CHECK (identity_kind IS NULL OR identity_kind = 'inferred'),
 admit INTEGER NOT NULL CHECK (admit IN (0, 1)),
 film_id TEXT REFERENCES film(id),
 verdict TEXT CHECK (verdict IS NULL OR verdict IN ('admitted', 'present', 'other_code', 'conflict')),
 planned_json TEXT NOT NULL CHECK (length(planned_json) BETWEEN 1 AND 4000),
 item_digest TEXT NOT NULL CHECK (length(item_digest) = 64 AND item_digest NOT GLOB '*[^0-9a-f]*'),
 state TEXT NOT NULL CHECK (state IN ('planned', 'applied', 'conflict')),
 outcome TEXT CHECK (outcome IS NULL OR length(outcome) BETWEEN 1 AND 40),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 PRIMARY KEY (archive_sha256, chunk_no, lid),
 FOREIGN KEY (archive_sha256, chunk_no) REFERENCES personal_import_intent(archive_sha256, chunk_no)
) STRICT;

CREATE TABLE personal_import_chunk_item_fact (
 archive_sha256 TEXT NOT NULL,
 chunk_no INTEGER NOT NULL,
 lid TEXT NOT NULL CHECK (length(lid) BETWEEN 1 AND 80 AND lid NOT GLOB '*[^A-Za-z0-9_-]*'),
 fact_kind TEXT NOT NULL CHECK (fact_kind IN ('rating', 'watched')),
 observation_id TEXT NOT NULL CHECK (length(observation_id) = 64 AND observation_id NOT GLOB '*[^0-9a-f]*'),
 outcome TEXT NOT NULL CHECK (outcome IN ('new', 'replaces', 'unchanged', 'older')),
 PRIMARY KEY (archive_sha256, chunk_no, lid, fact_kind),
 FOREIGN KEY (archive_sha256, chunk_no, lid) REFERENCES personal_import_chunk_item(archive_sha256, chunk_no, lid)
) STRICT;

CREATE TABLE personal_import_receipt (
 archive_sha256 TEXT NOT NULL,
 chunk_no INTEGER NOT NULL,
 items_hash TEXT NOT NULL CHECK (length(items_hash) = 64 AND items_hash NOT GLOB '*[^0-9a-f]*'),
 committed_at TEXT NOT NULL CHECK (length(committed_at) IN (20, 24)),
 item_count INTEGER NOT NULL CHECK (item_count >= 1),
 conflict_count INTEGER NOT NULL CHECK (conflict_count >= 0),
 PRIMARY KEY (archive_sha256, chunk_no),
 FOREIGN KEY (archive_sha256, chunk_no) REFERENCES personal_import_intent(archive_sha256, chunk_no),
 CHECK (conflict_count <= item_count)
) STRICT;

-- The receipt asserts its items (ADR 0246 decision 10): it may be sealed only for the intent that was opened, with the hash that was opened under, and counts that agree with the item rows as they stand.
CREATE TRIGGER personal_import_receipt_needs_intent BEFORE INSERT ON personal_import_receipt
WHEN NOT EXISTS (SELECT 1 FROM personal_import_intent WHERE archive_sha256 = NEW.archive_sha256 AND chunk_no = NEW.chunk_no AND items_hash = NEW.items_hash)
BEGIN
 SELECT RAISE(ABORT, 'personal_import_receipt_without_intent');
END;
CREATE TRIGGER personal_import_receipt_counts BEFORE INSERT ON personal_import_receipt
WHEN NEW.item_count <> (SELECT COUNT(*) FROM personal_import_chunk_item WHERE archive_sha256 = NEW.archive_sha256 AND chunk_no = NEW.chunk_no)
 OR NEW.conflict_count <> (SELECT COUNT(*) FROM personal_import_chunk_item WHERE archive_sha256 = NEW.archive_sha256 AND chunk_no = NEW.chunk_no AND state = 'conflict')
BEGIN
 SELECT RAISE(ABORT, 'personal_import_receipt_counts');
END;
CREATE TRIGGER personal_import_receipt_immutable_update BEFORE UPDATE ON personal_import_receipt
BEGIN
 SELECT RAISE(ABORT, 'personal_import_receipt_immutable');
END;
CREATE TRIGGER personal_import_receipt_immutable_delete BEFORE DELETE ON personal_import_receipt
BEGIN
 SELECT RAISE(ABORT, 'personal_import_receipt_immutable');
END;

CREATE TABLE personal_documents_manifest (
 manifest_id TEXT PRIMARY KEY CHECK (length(manifest_id) BETWEEN 1 AND 200),
 schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
 complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
 document_count INTEGER NOT NULL CHECK (document_count >= 0),
 inventory_sha256 TEXT NOT NULL CHECK (length(inventory_sha256) = 64 AND inventory_sha256 NOT GLOB '*[^0-9a-f]*'),
 created_at TEXT NOT NULL CHECK (length(created_at) IN (20, 24)),
 rev INTEGER NOT NULL CHECK (rev >= 1)
) STRICT;

CREATE TABLE personal_documents_manifest_key (
 manifest_id TEXT NOT NULL REFERENCES personal_documents_manifest(manifest_id),
 document_key TEXT NOT NULL CHECK (length(document_key) BETWEEN 1 AND 400),
 PRIMARY KEY (manifest_id, document_key)
) STRICT;

CREATE TABLE personal_sync_run (
 run_id TEXT PRIMARY KEY CHECK (length(run_id) BETWEEN 1 AND 80),
 trigger TEXT CHECK (trigger IS NULL OR length(trigger) BETWEEN 1 AND 40),
 state TEXT NOT NULL CHECK (state IN ('running', 'finished', 'error', 'unknown')),
 phase TEXT NOT NULL CHECK (phase IN ('diary', 'removal', 'done')),
 epoch INTEGER NOT NULL CHECK (epoch >= 0),
 lease_step TEXT CHECK (lease_step IS NULL OR length(lease_step) BETWEEN 1 AND 80),
 lease_expires_at TEXT CHECK (lease_expires_at IS NULL OR length(lease_expires_at) IN (20, 24)),
 publication_mode INTEGER CHECK (publication_mode IS NULL OR publication_mode = 2),
 diary_pages_read INTEGER NOT NULL CHECK (diary_pages_read >= 0),
 checkpoint_diary_next_page INTEGER CHECK (checkpoint_diary_next_page IS NULL OR checkpoint_diary_next_page >= 1),
 checkpoint_diary_mode TEXT CHECK (checkpoint_diary_mode IS NULL OR length(checkpoint_diary_mode) BETWEEN 1 AND 40),
 outcome TEXT CHECK (outcome IS NULL OR length(outcome) BETWEEN 1 AND 200),
 cause TEXT CHECK (cause IS NULL OR length(cause) BETWEEN 1 AND 200),
 interrupted_phase TEXT CHECK (interrupted_phase IS NULL OR length(interrupted_phase) BETWEEN 1 AND 40),
 isolation_json TEXT CHECK (isolation_json IS NULL OR length(isolation_json) BETWEEN 1 AND 4000),
 last_error_at TEXT CHECK (last_error_at IS NULL OR length(last_error_at) IN (20, 24)),
 last_error_phase TEXT CHECK (last_error_phase IS NULL OR length(last_error_phase) BETWEEN 1 AND 40),
 last_error_message TEXT CHECK (last_error_message IS NULL OR length(last_error_message) BETWEEN 1 AND 160),
 started_at TEXT NOT NULL CHECK (length(started_at) IN (20, 24)),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24)),
 finished_at TEXT CHECK (finished_at IS NULL OR length(finished_at) IN (20, 24)),
 closed_at TEXT CHECK (closed_at IS NULL OR length(closed_at) IN (20, 24)),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 CHECK ((lease_step IS NULL) = (lease_expires_at IS NULL)),
 CHECK (state = 'running' OR lease_step IS NULL),
 CHECK (state = 'running' OR phase = 'done' OR state = 'unknown')
) STRICT;
CREATE INDEX personal_sync_run_started ON personal_sync_run(started_at DESC, run_id);

CREATE TABLE personal_executor (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 mode TEXT NOT NULL CHECK (mode IN ('external', 'switching', 'cloudflare')),
 from_mode TEXT CHECK (from_mode IS NULL OR from_mode IN ('external', 'switching', 'cloudflare')),
 target_mode TEXT CHECK (target_mode IS NULL OR target_mode IN ('external', 'switching', 'cloudflare')),
 epoch INTEGER NOT NULL CHECK (epoch >= 0),
 drain TEXT CHECK (drain IS NULL OR drain IN ('verified', 'lease_live', 'unreadable')),
 drain_checked_at TEXT CHECK (drain_checked_at IS NULL OR length(drain_checked_at) IN (20, 24)),
 changed_at TEXT CHECK (changed_at IS NULL OR length(changed_at) IN (20, 24)),
 completed_at TEXT CHECK (completed_at IS NULL OR length(completed_at) IN (20, 24)),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 CHECK (mode <> 'switching' OR target_mode IS NOT NULL)
) STRICT;

CREATE TABLE personal_orchestration (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 run_key TEXT CHECK (run_key IS NULL OR length(run_key) BETWEEN 1 AND 200),
 series INTEGER NOT NULL CHECK (series >= 0),
 instance_id TEXT CHECK (instance_id IS NULL OR length(instance_id) BETWEEN 1 AND 200),
 epoch INTEGER CHECK (epoch IS NULL OR epoch >= 0),
 phase TEXT NOT NULL CHECK (phase IN ('idle', 'starting', 'running', 'waiting', 'done', 'stopped')),
 run_id TEXT CHECK (run_id IS NULL OR length(run_id) BETWEEN 1 AND 80),
 checkpoint_json TEXT CHECK (checkpoint_json IS NULL OR length(checkpoint_json) BETWEEN 1 AND 4000),
 budget_consecutive INTEGER NOT NULL CHECK (budget_consecutive >= 0),
 budget_total INTEGER NOT NULL CHECK (budget_total >= 0),
 budget_fingerprint TEXT CHECK (budget_fingerprint IS NULL OR length(budget_fingerprint) BETWEEN 1 AND 400),
 budget_last_failure_at TEXT CHECK (budget_last_failure_at IS NULL OR length(budget_last_failure_at) IN (20, 24)),
 cooldown_until TEXT CHECK (cooldown_until IS NULL OR length(cooldown_until) IN (20, 24)),
 quarantine_json TEXT CHECK (quarantine_json IS NULL OR length(quarantine_json) BETWEEN 1 AND 4000),
 failure_json TEXT CHECK (failure_json IS NULL OR length(failure_json) BETWEEN 1 AND 4000),
 last_durable_progress_at TEXT CHECK (last_durable_progress_at IS NULL OR length(last_durable_progress_at) IN (20, 24)),
 next_wake_at TEXT CHECK (next_wake_at IS NULL OR length(next_wake_at) IN (20, 24)),
 last_step TEXT CHECK (last_step IS NULL OR length(last_step) BETWEEN 1 AND 200),
 done_at TEXT CHECK (done_at IS NULL OR length(done_at) IN (20, 24)),
 rev INTEGER NOT NULL CHECK (rev >= 1),
 updated_at TEXT NOT NULL CHECK (length(updated_at) IN (20, 24))
) STRICT;
