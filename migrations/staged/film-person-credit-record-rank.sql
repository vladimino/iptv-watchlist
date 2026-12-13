-- STAGED, UNNUMBERED, NOT APPLIED (AIR-764, ADR 0236 decisions 1 and 4; owner direction 13 Dec 2026: a new index rather than a legacy-only read).
-- It reserves NO number and writes NO schema_contract row: under the global D1 schema delivery gate (from migration 0068) a numbered migration
-- enters the active chain only through the schema delivery Controller, after the predecessor is verified live and the exact apply is owner-approved.
-- The predecessor at preparation is 0074; when admitted it takes the next free number, an exact predecessor guard and the version raise at that
-- moment. A deploy does not apply it.
--
-- What it adds, additive only (no table, row, CHECK or trigger changes): one index on film_person_credit_record whose prefix is the decision 1
-- order of the canonical credit selection (CREDIT_SELECTION_SQL, src/film-person-authority.js): film, role, source rank (legacy 0, any other
-- source 1), source ordinal, record id, source. The 0058 index film_person_credit_record_by_film has no rank in its prefix, so each rank probe of
-- that selection walks the whole (film, role) range to find its rows; with this index each probe is a bounded seek. The expression is exactly the
-- one the selection uses, so SQLite can match it.
--
-- Until it is applied the selection is correct but its work grows with the stored cast of a Film; the O3 consumer registry keeps `person_reader`
-- not ready until it is live. Offline proof: tests/canonical-person-credit-reader-mode.mjs applies this file on top of the numbered chain and
-- measures the work.

CREATE INDEX film_person_credit_record_by_rank ON film_person_credit_record (film_id, role, (CASE WHEN source='legacy' THEN 0 ELSE 1 END), source_ordinal, record_id, source);
