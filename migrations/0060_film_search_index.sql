-- Schema v60: the inert derived Film search index (ADR 0243 decisions 3 and 4, Accepted; AIR-780, slice S2).
-- INERT. A deploy does not apply this file. Applying it is a separate owner GO. It writes no term row and no sort row: the only row it writes is
-- the schema_contract version. Nothing reads or writes the new tables yet: the pure builder `src/domain/film-search-index.js` is imported by no runtime path
-- (S3 puts it into the writers, S3b extends the reconciler, S5 adds the read route). The legacy search paths keep running unchanged whether or not this file is applied.
-- Two tables, both STRICT and WITHOUT ROWID, both a DERIVED and DROPPABLE projection of `film`, `film_alias` and the title resolution, never an authority:
--   film_search_term  one row per (kind, term, film_id, name_id). kind is 'name' (the full normalized name: the text the verification step reads), 'gram' (one
--                     normalized trigram of a name, the candidate index for substring matching) or 'token' (one normalized word of a name, the candidate index for
--                     queries whose every token is shorter than three characters). name_id is the Film-local ordinal of a DISTINCT normalized name, so the
--                     name-level association survives (all tokens must match ONE name). src_mask is a bit set (1 title projection, 2 original title, 4 alias): a name
--                     that comes from several sources is ONE name with the union of its bits, so match provenance is never lost by coalescing.
--   film_search_sort  exactly one row per Film: sort_key is the normalized authoritative display title (fallback: the normalized original title); unnamed = 1 marks a
--                     Film without any name, which sorts after every named Film by film_id (the fixed rule of ADR 0243 decision 4).
-- The rows of one Film, its sort row included, are always replaced as a unit by one writer (delete the Film's rows, insert the new set, one fenced batch).
-- The Film relation is one foreign key to the canonical `film.id`. The tables hold no external id, no identity claim and no other domain's field.
-- Access paths (proved on the real schema in tests/migration-0060-film-search-index.mjs):
--   exact / prefix name   PRIMARY KEY (kind = 'name', term = ? | term range)
--   trigram driver        PRIMARY KEY (kind = 'gram', term = ?) in (film_id, name_id) order
--   short-token driver    PRIMARY KEY (kind = 'token', term range)
--   per-Film probe        film_search_term_by_film (film_id, kind, name_id); in a WITHOUT ROWID table the index entry also carries term, so it covers
--   alphabetical walk     film_search_sort_order (unnamed, sort_key, film_id), a keyset range
--   unit replace / merge  film_search_term_by_film and the film_search_sort primary key
-- It follows a complete version 59 and refuses anything else before it creates an object. The version becomes 60 and never goes down.
-- If another change takes 60 first, this file is renumbered at merge. Every GLOB pattern is far below the 50-byte D1 limit (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 59)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('film', 'film_alias', 'film_redirect', 'event_record')) = 4
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'film_search_term', 'film_search_term_by_film', 'film_search_sort', 'film_search_sort_order'
 ))
);

CREATE TABLE film_search_term (
 kind TEXT NOT NULL CHECK (kind IN ('name', 'gram', 'token')),
 term TEXT NOT NULL CHECK (length(term) >= 1),
 film_id TEXT NOT NULL REFERENCES film(id),
 name_id INTEGER NOT NULL CHECK (name_id >= 0),
 src_mask INTEGER NOT NULL CHECK (src_mask BETWEEN 1 AND 7),
 PRIMARY KEY (kind, term, film_id, name_id),
 CHECK (kind <> 'gram' OR length(term) = 3),
 CHECK (kind <> 'token' OR instr(term, ' ') = 0)
) STRICT, WITHOUT ROWID;

CREATE INDEX film_search_term_by_film ON film_search_term (film_id, kind, name_id);

CREATE TABLE film_search_sort (
 film_id TEXT PRIMARY KEY REFERENCES film(id),
 sort_key TEXT NOT NULL,
 unnamed INTEGER NOT NULL CHECK (unnamed IN (0, 1)),
 CHECK (unnamed = 0 OR sort_key = ''),
 CHECK (unnamed = 1 OR length(sort_key) >= 1)
) STRICT, WITHOUT ROWID;

CREATE INDEX film_search_sort_order ON film_search_sort (unnamed, sort_key, film_id);

UPDATE schema_contract
SET version = 60,
    note = 'Schema v60: inert derived Film search index film_search_term and film_search_sort (ADR 0243). Empty, no backfill, no writer. Follows a complete version 59.'
WHERE id = 1 AND version = 59;
