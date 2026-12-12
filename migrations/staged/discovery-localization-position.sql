-- STAGED, UNNUMBERED, NOT APPLIED (AIR-721). The durable position of the Discovery title-localization catch-up
-- (src/canonical-discovery-admission-producer.js, `pendingLocalizations` / `nextLocalizationPosition`). It reserves NO number and writes NO
-- schema_contract row: under the global D1 schema delivery gate (from migration 0068) a numbered migration enters the active chain only through the
-- schema delivery Controller, after the predecessor is verified live and the exact apply is owner-approved; the Controller then gives it the next free
-- number, an exact predecessor guard and the version raise. A deploy does not apply it and nothing here is applied by the Worker.
--
-- Inert state before the apply (proven by tests/discovery-title-source.mjs, which runs both): the catch-up keeps its position in the isolate
-- (a fresh isolate restarts at the beginning of the index), still advances by what it examined and still reaches every obligation across calls of one
-- isolate; with this table the same position survives isolate turnover, deadline stops and interrupted calls.
--
-- One control row, no domain fact: the last examined `discovery_admission.tmdb_id` in the lexical (TEXT) order of the unique index
-- `discovery_admission_identity (media_kind, tmdb_id)`, '' meaning "start of the index". Written only by the catch-up, by compare-and-set on `revision`
-- (a lost compare-and-set means another call advanced it first). No history, no counters, no per-Film state: what is unsettled is derived from the
-- admissions and the `discovery` source rows, never stored here. Additive only: no existing table, row, CHECK or trigger changes.
CREATE TABLE discovery_localization_position (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 after_tmdb_id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK (revision >= 0),
 updated_at TEXT NOT NULL
) STRICT;

INSERT INTO discovery_localization_position (id, after_tmdb_id, revision, updated_at) VALUES (1, '', 0, '1970-01-01T00:00:00.000Z');
