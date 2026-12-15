-- STAGED, UNNUMBERED, NOT APPLIED (AIR-946 O4c, 15 Dec 2026).
-- The owner assigned 0081 on 15 Dec 2026. The admission is migrations/0081_published_epg_stage_live_claim.sql. This file stays the byte source of the CREATE INDEX and writes no schema_contract row.
-- 0081 is not applied. The exact apply is a separate owner GO. A deploy does not apply it.
--
-- Additive only: one partial index. No table, column, row, CHECK or trigger changes. The publication-window statement stays
-- SELECT MAX(claim_expires_at) ... WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL AND claim_expires_at>?.
-- The partial predicate matches that statement except the time bound, which stays in the query. Finished stages (state 'published') and NULL claims are not in the index.
-- Offline proof: tests/published-epg-stage-live-claim.mjs. The 2,000-stage VM comparison stays the nightly scenario in tests/catalog-enrichment-drain.mjs and applies this file.

CREATE INDEX published_epg_stage_live_claim ON published_epg_stage (claim_expires_at) WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL;
