-- STAGED, UNNUMBERED, NOT APPLIED (AIR-764, ADR 0236 decisions 1 and 4; owner direction 13 Dec 2026: a new index rather than a legacy-only read).
-- It reserves NO number and writes NO schema_contract row. Under the global D1 schema delivery gate (from migration 0068) the owner assigns its number;
-- the responsible stream's Controller verifies the shared chain and predecessors and delivers the numbered file by routine merge and deploy. The exact
-- apply is a separate owner GO and not a merge prerequisite. A deploy does not apply it. It is an O3 activation prerequisite, not an apply authorization.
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
