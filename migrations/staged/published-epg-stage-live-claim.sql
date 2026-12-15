-- STAGED, UNNUMBERED, NOT APPLIED (AIR-946 O4c, 15 Dec 2026).
-- It reserves NO number and writes NO schema_contract row. Migration 0080 (the Person credit-rank index) was applied on 15 Dec 2026; this file does not follow it and does not take 0081.
-- 0081 is only the next repository-chain candidate, not an assignment. The owner assigns the number after the live chain is read again. The exact apply is a separate owner GO. A deploy does not apply this file.
--
-- Additive only: one partial index. No table, column, row, CHECK or trigger changes. The publication-window statement stays
-- SELECT MAX(claim_expires_at) ... WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL AND claim_expires_at>?.
-- The partial predicate matches that statement except the time bound, which stays in the query. Finished stages (state 'published') and NULL claims are not in the index.
-- Offline proof: tests/published-epg-stage-live-claim.mjs. The 2,000-stage VM comparison stays the nightly scenario in tests/catalog-enrichment-drain.mjs and applies this file.

CREATE INDEX published_epg_stage_live_claim ON published_epg_stage (claim_expires_at) WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL;
