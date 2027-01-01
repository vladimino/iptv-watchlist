# Film source refresh: `off` → `observe` → `on`

Flag `FILM_SOURCE_REFRESH` of [ADR 0335](../adr/0335-films-are-refreshed-from-the-tmdb-changes-feed.md) ([flag contract](../reference/feature-flags.md)). Each change of the flag is a production settings change with its own owner approval. This page authorizes none. There is no migration and no data step.

## Preconditions

For `observe`:

- the code with AIR-1322 is deployed, together with the removal of the Discovery revalidation observer (AIR-822, [PR 2678](https://github.com/vladimino/iptv-watchlist/pull/2678));
- Catalog Enrichment is active (`automation_status`);
- `feature_flags` reports `FILM_SOURCE_REFRESH` as `off`.

For `on`, in addition:

- the film metadata provenance mode reads `enforce` ([activation](film-metadata-provenance-activation.md)). In any other mode `on` behaves as `observe`;
- `observe` has run for several days with a moving cursor and **non-zero** `matched` counts. The feed is asked with `start_date` and `end_date` both set to one day; zero matches on every day would mean that this window is read as empty, and `on` must not start;
- the owner has seen the sampled counts (`sampled`, `unchanged`, `core`, `localization`, `credits`, `alias`, `originalTitle`). A sample in which unchanged Films are rare points to a projection difference, not to TMDB changes, and is investigated first.

## What to read

The run report of the drain (`catalog_enrichment_tick` counts, key `refresh`) and the `projection_run` rows `film_source_refresh`, `film_source_refresh_observe` and `film_source_refresh_day` (read-only): `mode`, `feedDay`, `feedLagDays`, `skippedPages` (only a page TMDB keeps answering with a malformed or refused document is skipped; outages, limits and a refused credential wait and retry the same page), `oldestDueMinutes`, `reopenedToday`, `observed`.

The `projection_run` row `film_source_refresh_pause` holds the current waits of the lane, the feed and the safety pass after a failure (5, 15, then 60 minutes).

## Switch

1. Set the variable to `observe`. Read back with `feature_flags`.
2. Check the next days as above. `observe` writes no mark, release fact or digest; it spends TMDB requests (the feed and at most 50 sampled details a day).
3. Set the variable to `on`. The feed starts at the first day `observe` read; days older than 90 days are skipped. Read `refresh.mode`: `observe` here means that the provenance mode is not `enforce`.
4. Watch `reopenedToday` against the cap of 1,000, `oldestDueMinutes`, `feedLagDays`, upstream cooldown state and the age of the oldest first-core work. New admissions must not wait.

## Stop

Set the variable to `off`. The feed, the pass and the comparison stop and the release recheck behaves as before. Marks already set remain `recheck_at` times of the release part and are served as plain release rechecks. Parts already reopened are ordinary due work and finish. Values already replaced stay; correct them through the owner tools.
