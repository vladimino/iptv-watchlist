-- Schema v120: release facts of a Film and the `release` part of the Catalog Enrichment state (ADR 0321 decision 5; AIR-1266).
-- The owner assigned number 0120 on 30 Dec 2026. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- The Controller applies the whole file as one batch (docs/runbooks/film-release-apply.md). Inert: it seeds nothing, backfills
-- nothing, has no trigger and no writer. It follows a complete version 119 and refuses anything else before it changes an
-- object: the first statement inserts a schema_contract row with id 0, which the id check rejects, unless the contract is
-- exactly version 119, the no-downgrade trigger and Collections tables of 0119 exist, catalog_enrichment_state has exactly its 27 columns, its five named
-- indexes and its primary key index and no trigger, its part list has no 'release', and no object with a new name exists.
-- The version becomes 120 and never goes back.
-- Elevated: catalog_enrichment_state is REBUILT, because SQLite cannot alter a CHECK. The rows (with their rowid) are copied
-- aside and back under the same table name, so the four triggers of other tables that name it stay valid. The only changes of
-- the table are 'release' in the part list and the nullable column recheck_at. The five indexes are recreated unchanged.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 119)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('collection', 'collection_import_item', 'collection_baseline_member')) = 3
 AND (SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_state')) = 27
 AND (SELECT COUNT(*) FROM pragma_table_info('catalog_enrichment_state') WHERE name IN (
  'film_id', 'part', 'source', 'slot', 'status', 'reason', 'cohort', 'held', 'anchor', 'source_version', 'refresh_epoch', 'plan_epoch', 'failures', 'transport_streak',
  'failure_class', 'failure_signature', 'code_version', 'response_digest', 'pending_since', 'retry_at', 'due_since', 'expected_json', 'gaps_json', 'conflicts_json', 'hints_json', 'film_json', 'updated_at'
 )) = 27
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'catalog_enrichment_state') = 6
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'catalog_enrichment_state' AND name IN (
  'catalog_enrichment_state_runnable', 'catalog_enrichment_state_anchor', 'catalog_enrichment_state_repair', 'catalog_enrichment_state_occupancy', 'catalog_enrichment_state_attention'
 )) = 5
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'catalog_enrichment_state')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_enrichment_state' AND instr(sql, '''release''') = 0)
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('film_release', 'catalog_enrichment_state_copy', 'catalog_enrichment_state_recheck'))
);

CREATE TABLE catalog_enrichment_state_copy AS SELECT rowid AS state_rowid, * FROM catalog_enrichment_state;
DROP TABLE catalog_enrichment_state;

CREATE TABLE catalog_enrichment_state (
 film_id TEXT NOT NULL REFERENCES film (id),
 part TEXT NOT NULL CHECK (part IN ('film', 'core', 'credits', 'localization', 'release')),
 source TEXT NOT NULL CHECK (source IN ('*', 'letterboxd', 'tmdb', 'wikidata')),
 slot INTEGER NOT NULL DEFAULT 0 CHECK (slot >= 0 AND (slot = 0 OR part = 'credits')),
 status TEXT NOT NULL CHECK (status IN ('active', 'due', 'complete', 'complete_with_gaps', 'not_applicable', 'needs_attention', 'deferred_repair', 'identity_disagreement')),
 reason TEXT,
 cohort TEXT NOT NULL DEFAULT 'live' CHECK (cohort IN ('live', 'history')),
 -- `held` = 1 while the Film has NO enabled membership: its rows stay out of the due indexes (a disabled scope costs the due selection nothing). Maintained only by the scope and membership triggers, never by the producer.
 held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1)),
 anchor TEXT,
 source_version TEXT,
 refresh_epoch INTEGER NOT NULL DEFAULT 0 CHECK (refresh_epoch >= 0),
 plan_epoch INTEGER NOT NULL DEFAULT 0 CHECK (plan_epoch >= 0),
 failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
 transport_streak INTEGER NOT NULL DEFAULT 0 CHECK (transport_streak >= 0),
 failure_class TEXT CHECK (failure_class IS NULL OR failure_class IN ('transport', 'repairable', 'owner_required')),
 failure_signature TEXT CHECK (failure_signature IS NULL OR length(failure_signature) <= 200),
 code_version TEXT CHECK (code_version IS NULL OR length(code_version) <= 80),
 response_digest TEXT CHECK (response_digest IS NULL OR length(response_digest) = 64),
 pending_since TEXT CHECK (pending_since IS NULL OR length(pending_since) = 24),
 retry_at TEXT CHECK (retry_at IS NULL OR length(retry_at) = 24),
 due_since TEXT NOT NULL CHECK (length(due_since) = 24),
 expected_json TEXT CHECK (expected_json IS NULL OR json_valid(expected_json)),
 gaps_json TEXT CHECK (gaps_json IS NULL OR json_valid(gaps_json)),
 conflicts_json TEXT CHECK (conflicts_json IS NULL OR json_valid(conflicts_json)),
 hints_json TEXT CHECK (hints_json IS NULL OR json_valid(hints_json)),
 film_json TEXT CHECK (film_json IS NULL OR json_valid(film_json)),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 -- The own due time of a settled part that must be asked again (the release part): NULL means no recheck. It is apart from retry_at, the backoff of due work.
 recheck_at TEXT CHECK (recheck_at IS NULL OR length(recheck_at) = 24),
 PRIMARY KEY (film_id, part, source, slot),
 CHECK ((part = 'film') = (source = '*')),
 CHECK (part <> 'film' OR status IN ('active', 'identity_disagreement')),
 CHECK (part = 'film' OR status <> 'active')
) STRICT;

INSERT INTO catalog_enrichment_state (rowid, film_id, part, source, slot, status, reason, cohort, held, anchor, source_version, refresh_epoch, plan_epoch, failures, transport_streak, failure_class, failure_signature, code_version, response_digest, pending_since, retry_at, due_since, expected_json, gaps_json, conflicts_json, hints_json, film_json, updated_at)
SELECT state_rowid, film_id, part, source, slot, status, reason, cohort, held, anchor, source_version, refresh_epoch, plan_epoch, failures, transport_streak, failure_class, failure_signature, code_version, response_digest, pending_since, retry_at, due_since, expected_json, gaps_json, conflicts_json, hints_json, film_json, updated_at FROM catalog_enrichment_state_copy;
DROP TABLE catalog_enrichment_state_copy;

CREATE INDEX catalog_enrichment_state_runnable ON catalog_enrichment_state (cohort, COALESCE(retry_at, ''), due_since, film_id, part, source, slot) WHERE part <> 'film' AND status IN ('due', 'deferred_repair') AND held = 0;
CREATE INDEX catalog_enrichment_state_anchor ON catalog_enrichment_state (cohort, COALESCE(retry_at, ''), due_since, film_id) WHERE part = 'film' AND status = 'active' AND reason = 'check_anchors' AND held = 0;
CREATE INDEX catalog_enrichment_state_repair
ON catalog_enrichment_state (part, source, updated_at)
WHERE status = 'deferred_repair' AND failure_class = 'repairable' AND retry_at IS NOT NULL;
CREATE INDEX catalog_enrichment_state_occupancy ON catalog_enrichment_state (cohort, COALESCE(retry_at, ''), due_since, film_id, part, source, slot) WHERE part = 'credits' AND status = 'complete_with_gaps' AND reason = 'credits_other_namespace' AND held = 0;
CREATE INDEX catalog_enrichment_state_attention ON catalog_enrichment_state (updated_at DESC, film_id) WHERE status IN ('identity_disagreement', 'needs_attention', 'deferred_repair');
CREATE INDEX catalog_enrichment_state_recheck ON catalog_enrichment_state (recheck_at, film_id, part, source, slot) WHERE recheck_at IS NOT NULL AND status IN ('complete', 'complete_with_gaps') AND held = 0;

-- The release facts, owned by Film metadata. A row is one observation of the TMDB record that is named in it; a NULL date or
-- status means TMDB reported none. The date is the full movie release date or TV first air date, never built from a year. The
-- state (released, unreleased, unknown) is computed at read time. A film merge deletes the retired film row, and its facts with it.
CREATE TABLE film_release (
 film_id TEXT PRIMARY KEY REFERENCES film (id) ON DELETE CASCADE,
 source TEXT NOT NULL CHECK (source IN ('tmdb_movie', 'tmdb_tv')),
 source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 12),
 release_date TEXT CHECK (release_date IS NULL OR (length(release_date) = 10 AND date(release_date) IS release_date)),
 release_status TEXT CHECK (release_status IS NULL OR length(release_status) BETWEEN 1 AND 40),
 observed_at TEXT NOT NULL CHECK (length(observed_at) = 24)
) STRICT, WITHOUT ROWID;

UPDATE schema_contract
SET version = 120,
    note = 'Schema v120: film_release and the release part with recheck_at in catalog_enrichment_state (ADR 0321, AIR-1266). Follows a complete version 119.'
WHERE id = 1 AND version = 119;
