# Catalog poster hydration (retired)

The owner route `POST /api/enrichment/catalog/posters`, the daily cron `24 3 * * *` UTC, the run-now button, the footer source `posters`, the dashboard tile and the MCP status component `posters` were removed ([ADR 0244, amendment of 27 December 2026](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md#amendment-2026-12-27-the-old-poster-writer-is-retired), owner decision of 27 December 2026). There is no procedure to run.

- A missing poster of a proved Film is Catalog Enrichment's work. It refetches on a source change; there is no timed recheck of a TMDB "no poster" answer. Coverage: the `posters` view of the MCP tool `admin_inventory` ([reference](../reference/api/admin.md#poster-coverage)).
- After the deploy, read the live Cloudflare schedule (read-only) and confirm that `24 3 * * *` is gone.
- `epg/catalog-poster-weekly.json` and `epg/catalog-poster-negatives.json` are kept. Deleting them needs a separate owner GO.
- Code rollback restores the writer; stored posters and both objects are untouched by the retirement.
- Earlier decisions: ADRs [0020](../adr/0020-owner-triggered-catalog-poster-hydration.md), [0048](../adr/0048-permanent-catalog-poster-maintenance-route.md), [0063](../adr/0063-catalog-poster-negative-index.md), [0179](../adr/0179-weekly-automatic-catalog-poster-retry.md).
