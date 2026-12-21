-- STAGED, UNNUMBERED, NOT APPLIED (AIR-982 slice S1, ADR 0270 decision 3, Accepted).
-- It reserves NO number and writes NO schema_contract row and no version. Under the global D1 schema delivery gate (from migration 0068) the owner assigns its number when the
-- package is delivered; the responsible stream's Controller verifies the shared chain and predecessors and delivers the numbered file (which adds the schema_contract guard and version
-- step around exactly these statements) by routine merge and deploy. The exact apply is a separate owner GO and not a merge prerequisite. A deploy does not apply it.
-- Nothing reads or writes these tables yet: the pure builder `src/domain/person-search-index.js` is imported by no runtime path (S2 puts it into the Person writers, S3 adds the reconciler and
-- the backfill, S4 the read route). While the tables are absent, or the readiness marker is not `open`, Admin answers the typed `person_search_index_unbuilt`.
--
-- Risk class: compatible additive. Empty tables and one constant marker row; no existing table, row, column or trigger is touched; no trigger is created.
-- Three STRICT tables, a DERIVED and DROPPABLE projection of `person_record`, `person_dimension`, `person_localization_source` and `person_record_alias`, never an authority:
--   person_search_term   one row per (kind, term, person_id, name_id). kind is 'name' (the normalized name, at most 120 characters: the text the verification step reads), 'gram' (one normalized
--                        trigram of a name, the candidate index for substring matching), 'token' (one normalized word of a name, the candidate index for queries whose every token is shorter than
--                        three characters). name_id is the Person-local ordinal of a DISTINCT normalized name in the fixed priority order of the builder (0 to 63), so "all tokens inside ONE name"
--                        survives. src_mask is a bit set: 1 preferred name, 2 accepted name fact, 4 original-alphabet name, 8 stored alias. A name from several sources is ONE name with the union.
--   person_search_sort   exactly one row per Person: sort_key (normalized preferred name, else the original name, at most 120 characters), unnamed = 1 for a Person without any name (sorts after every
--                        named Person by person_id), indexed_partial = 1 when the Person has more distinct names than the builder indexes (ADR 0270 decision 3: visible, never silently complete).
--   person_search_state  the one-row readiness marker of this table family: 'closed' until the reconciler sets 'open' on a parity report with no skipped range (S3). The row inserted here is closed.
-- The rows of one Person, its sort row included, are replaced as a unit by one writer in its own fenced batch. The Person relation is one foreign key to `person.id`; the tables hold no external id,
-- no identity claim and no other domain's field.
-- Access paths (EXPLAIN-asserted on the real schema in tests/person-search-index-schema.mjs):
--   exact / prefix name   PRIMARY KEY (kind = 'name', term = ? | term range)
--   trigram driver        PRIMARY KEY (kind = 'gram', term = ?) in (person_id, name_id) order
--   short-token driver    PRIMARY KEY (kind = 'token', term range)
--   per-Person probe      person_search_term_by_person (person_id, kind, name_id); in a WITHOUT ROWID table the entry also carries term, so it covers
--   alphabetical walk     person_search_sort_order (unnamed, sort_key, person_id), a keyset range
--   unit replace / merge  person_search_term_by_person and the person_search_sort primary key
-- Every GLOB pattern is far below the 50-byte D1 limit (see 0021); this file has none.

CREATE TABLE person_search_term (
 kind TEXT NOT NULL CHECK (kind IN ('name', 'gram', 'token')),
 term TEXT NOT NULL CHECK (length(term) BETWEEN 1 AND 120),
 person_id TEXT NOT NULL REFERENCES person(id),
 name_id INTEGER NOT NULL CHECK (name_id BETWEEN 0 AND 63),
 src_mask INTEGER NOT NULL CHECK (src_mask BETWEEN 1 AND 15),
 PRIMARY KEY (kind, term, person_id, name_id),
 CHECK (kind <> 'gram' OR length(term) = 3),
 CHECK (kind <> 'token' OR instr(term, ' ') = 0)
) STRICT, WITHOUT ROWID;

CREATE INDEX person_search_term_by_person ON person_search_term (person_id, kind, name_id);

CREATE TABLE person_search_sort (
 person_id TEXT PRIMARY KEY REFERENCES person(id),
 sort_key TEXT NOT NULL CHECK (length(sort_key) <= 120),
 unnamed INTEGER NOT NULL CHECK (unnamed IN (0, 1)),
 indexed_partial INTEGER NOT NULL CHECK (indexed_partial IN (0, 1)),
 CHECK (unnamed = 0 OR (sort_key = '' AND indexed_partial = 0)),
 CHECK (unnamed = 1 OR length(sort_key) >= 1)
) STRICT, WITHOUT ROWID;

CREATE INDEX person_search_sort_order ON person_search_sort (unnamed, sort_key, person_id);

CREATE TABLE person_search_state (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 state TEXT NOT NULL CHECK (state IN ('closed', 'open'))
) STRICT;

INSERT INTO person_search_state (id, state) VALUES (1, 'closed');
