-- STAGED, UNNUMBERED, NOT APPLIED (AIR-944, ADR 0257 Accepted). Five nullable columns on film and the expression index film_discovery_order.
-- The statements below are FILM_DISCOVERY_ORDER_DDL in src/film-discovery-order.js, byte for byte. This file reserves no migration number and writes no schema_contract row.
-- Number 0077 is assigned to AIR-946. The next number for this carrier is assigned only after that apply is accepted. A deploy does not apply this file.
-- Existing film rows stay as they are: the new columns are NULL, there is no backfill, and no Discovery, TMDB, flag, Task or Predictions path changes.

ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER CHECK (discovered_at_ms IS NULL OR discovered_at_ms > 0);
ALTER TABLE film ADD COLUMN discovery_source TEXT CHECK (discovery_source IS NULL OR discovery_source IN ('discovery','historical'));
ALTER TABLE film ADD COLUMN discovery_generation INTEGER CHECK (discovery_generation IS NULL OR discovery_generation >= 0);
ALTER TABLE film ADD COLUMN discovery_programme_run_id TEXT;
ALTER TABLE film ADD COLUMN discovery_proof_digest TEXT CHECK (discovery_proof_digest IS NULL OR (length(discovery_proof_digest) = 64 AND discovery_proof_digest NOT GLOB '*[^0-9a-f]*'));
CREATE INDEX film_discovery_order ON film ((CASE WHEN COALESCE((discovered_at_ms > 0 AND discovery_proof_digest IS NOT NULL AND ((discovery_source='discovery' AND discovery_generation>=0 AND discovery_programme_run_id IS NOT NULL) OR (discovery_source='historical' AND discovery_generation IS NULL AND discovery_programme_run_id IS NULL))),0) THEN discovered_at_ms ELSE 0 END) DESC, id);
