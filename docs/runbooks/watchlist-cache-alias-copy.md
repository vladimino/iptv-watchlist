# Copy of the matched cache-only search titles into `film_alias`

One-time owner-only operator, `scripts/watchlist-cache-alias-copy.mjs`. Dormant: merging authorizes no run.

## What it writes

The reviewed list in the script (`MANIFEST`): titles that only the frozen `metadata_cache` held and that matched a stored EPG showing. Each becomes a `film_alias` row of kind `title` with provenance `source: letterboxd, via: metadata_cache`, through `mutateFilm` (one fenced batch per Film, revision and search index included).

The cache's other titles are not copied: it holds comma-split fragments of real titles that match unrelated showings.

## Run

1. Owner approval of this operation. `D1_BACKFILL_API_TOKEN` in the environment.
2. `node scripts/watchlist-cache-alias-copy.mjs` (dry run, reads only). Review `writes` and `skipped`, keep `digest`.
3. `node scripts/watchlist-cache-alias-copy.mjs --apply --confirm <digest>`.
4. Run the dry run again: `writes` is empty.

A failed or uncertain write stops the run. A new dry run shows what is left.

## Rollback

Delete the rows whose provenance holds `"via":"metadata_cache"` through a reviewed operation; a plain `DELETE` leaves the derived search terms, so the Film search index of those Films has to be reconciled as well. Nothing else is changed: the cache stays as it is.
