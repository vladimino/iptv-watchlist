-- STAGED, UNNUMBERED, NOT APPLIED (AIR-1181). The partial index of the Catalog Enrichment attention rows: the Films whose automatic retries are used up (`deferred_repair`, after six failures), those waiting for the owner
-- (`needs_attention`) and `identity_disagreement`. It reserves NO number and writes NO schema_contract row: under the global D1 schema delivery gate (from migration 0068) a numbered migration enters the active chain only
-- after the owner assigns its number; the numbered file then adds the exact predecessor guard and the version raise around this statement, byte for byte. A deploy does not apply it and the Worker never runs it.
--
-- Inert before the apply: `/api/admin/settings` names this index (INDEXED BY), is refused with "no such index" and keeps its earlier read; `?view=attention` answers `index_missing` and reads no state row.
-- With it, the newest 51 attention rows are read in (updated_at DESC, film_id) order straight from the index.
-- Compatible additive: no table, row, CHECK or trigger changes. Writers maintain it only for rows in the three statuses. The status list is the query's list (src/admin/settings.js): change both together.
CREATE INDEX catalog_enrichment_state_attention ON catalog_enrichment_state (updated_at DESC, film_id) WHERE status IN ('identity_disagreement', 'needs_attention', 'deferred_repair');
