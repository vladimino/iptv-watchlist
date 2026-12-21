# AIR-816: live canonical poster switch (ADR 0244 node D8a)

**Date:** 2026-12-21 (UTC). **Card:** [AIR-816](https://trello.com/c/xuJ72JqK). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted, D8a). Owner GO 21 Dec 2026 ~14:57 Madrid: live switch only.
**Kind:** code cutover. Real migration chain on scratch sqlite, synthetic Films. No production write, no Sync force, no R2 delete, no writer retirement. Merge of this slice is activation at an open Film/Person marker; there is no flag.

## What this slice delivers

| Item | Result |
| --- | --- |
| Bundle | `scopedCanonicalPosters()` after `scopedFilmAggregate()`: verdict, typed absence, `readCanonicalPosters` |
| Surfaces | Finds, Film page, programme and Watchlist paint `film_metadata.poster` for a proven Film (`https://` or `null`). Unproven slots keep the stored poster |
| Identity | Programme / Watchlist / Finds reuse the AIR-937 title identity pass (no second `provenClaimFilms`). Film page reuses `catalogMetadataFromD1` `film.id` (no second `catalogReaderGate` / `catalogSurfaceTitles`) |
| Fallback | No Letterboxd-cache, programme-copy or `discovery_admission` fallback for a proven Film |
| Coverage | After overlay, `posterCoverage` is `{catalog, metadataCache:0, missing}` over displayed `https://` posters |
| Not switched | Admin posters GET (hydration queue), Admin health, Monitor weekly R2 checkpoint, weekly writer, R2 negatives, outbox |
| SELECT only | Overlay issues no write. Fence / generation-move refusals stay 503 |

## Offline proof

`tests/canonical-poster-surface.mjs` (core): proven programme/Finds members take the canonical URL and drop a cache URL; unproven keeps cache; proven NULL is null; film-page paint from a resolved `film.id` does not rewrite title; omitted posterReader leaves stored; failed poster read is null, not a fallback; every overlay statement is SELECT; Worker uses `FilmPersonAuthority.database(env)` and `paintCanonicalFilmPagePoster` next to `catalogFilmRoute` (no second identity pass; outside the `presentRatingsEvents`…`presentEventFilmTitles` pin so `'tmdb_'+` does not trip `tests/ratings-film-labels.mjs`). `tests/canonical-poster-read.mjs` asserts the three modules are bundled and Admin/Monitor/weekly writer still do not import them. `tests/canonical-poster-verdict.mjs` keeps the pure-module contract and allows the bundle helper to name the verdict. `tests/watchlist-routes.mjs` asserts both routes paint `https://` `film_metadata.poster`. `tests/canonical-catalog-metadata.mjs` still proves `film_person_generation_moved` at the post-freshness still (`gates===3`).

## Still gated (not this GO)

1. Canonical per-part negatives and TMDB-id → `film.id` migration.
2. TTL owner disposition.
3. Reconcile readiness/display predicate.
4. Writer retirement (weekly hydration, Admin queue).
5. ADR 0240 outbox carry/drop.
6. Any R2 delete (`epg/catalog-poster-weekly.json`, `epg/catalog-poster-negatives.json`).
7. AIR-815 / AIR-697 remain independent; this slice does not close them.

## Commands

```bash
node tests/canonical-poster-surface.mjs
node tests/canonical-poster-read.mjs
node tests/canonical-poster-verdict.mjs
node tests/catalog-surface-titles.mjs
```
