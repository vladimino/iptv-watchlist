-- Schema v92: the inert derived Person search index (AIR-982; ADR 0270 decision 3, Accepted).
-- Number 0092 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO.
-- It follows a complete version 91 and refuses anything else before it creates an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 91, the no-downgrade
-- trigger and person exist, and none of the five objects of this file exists. The version becomes 92 and never goes back.
-- The statements between the guard and the version update are migrations/staged/person-search-index.sql with comments removed, byte for byte.
-- Compatible additive for data: three empty STRICT tables, two indexes and one closed marker row; no existing row, column, index or trigger changes.
-- NOT behavior-neutral for the delivered Worker: once the tables exist, every canonical Person writer maintains the units of the Persons it changes
-- in its own fenced batch (AIR-982 S2). The reader stays typed unbuilt until the marker is opened by a separate GO. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 91)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('person_search_term', 'person_search_term_by_person', 'person_search_sort', 'person_search_sort_order', 'person_search_state'))
);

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

UPDATE schema_contract
SET version = 92,
    note = 'Schema v92: inert derived Person search index (person_search_term, person_search_sort, closed person_search_state). Follows a complete version 91.'
WHERE id = 1 AND version = 91;
