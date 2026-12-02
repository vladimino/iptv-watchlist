# Permanent film page aggregate consumer: switch plan, smoke and rollback (AIR-649; dormant, the switch needs its own owner GO)

Applies to [AIR-649](https://trello.com/c/AmxRHJOS). The projector and its inert seam are delivered ([PR #1184](https://github.com/vladimino/iptv-watchlist/pull/1184)). Nothing here authorizes a switch, a flag, a Task, a migration or a production write.

## State and what the switch is

`GET /api/catalog/film/<tmdbId>` reads the FilmAggregate sections only when the test seam `catalogFilmAggregateConsumer` is `true` on the isolate. The seam is unset on a deployed Worker, so the page serves the previous read. The page's contract is in the [catalog reference](../reference/api/catalog.md#permanent-catalog-film-api-catalog-film-tmdbid). Read the live state from the deployment, never from this page.

The switch is **one code change** that makes the projector the default read. It adds no write, no data change and no flag value. It is a separate PR with its own review, exact-HEAD CI and the three post-merge test jobs plus `Deploy to Cloudflare`.

## Offline proof required before the GO is requested

- `tests/catalog-film-aggregate-route.mjs` on the real bundled Worker: seam off equals the previous page; seam on at `open` embeds `aggregate`; below `open` and a missing aggregate schema stay on the previous page; retired is `410`, conflict is `409`, an unreadable catalog is `503`; two aliases with one rating and different displays are not one forecast; a cast above 200 per role is the same partial page (`creditsPartial`) with the seam on or off, and the 60-credit display selection never replaces either role.
- `tests/catalog-film-aggregate.mjs`, `tests/catalog-film.mjs`, `tests/film-page.mjs`, `tests/film-aggregate-bundle.mjs`.
- Local browser QA at about 1280 px and 390 px of the seam-off and seam-on responses of the real bundled route: no horizontal overflow, no script error; an unproved forecast, rating or showing is worded unknown, not missing; proved showings come from the aggregate.

## Switch steps (each after the owner GO, in this order)

1. Read the live state: deployed version, Film/Person authority `open`, aggregate schema present. Stop on any mismatch.
2. Merge the switch PR. Confirm exact-HEAD CI, all three post-merge test jobs and `Deploy to Cloudflare`.
3. Owner-approved read-only smoke: one `found` film, one retired, one conflict, one unknown TMDB id. Compare `film.directors`, `film.actors` and `creditsPartial` with the previous page. A smoke that writes is an L2 operation and is not part of this plan.
4. Owner product acceptance of the film page on production data.

## Stop conditions

A `503` where the previous page answered `200`; a negative (`watched: false`, `prediction: null`, an empty `shows`) that the aggregate did not prove; `directors` or `actors` shorter than the canonical per-role read; a changed identity status or `/film/tmdb_<n>` permalink; any read-side-effect audit failure (`tests/get-write-audit.mjs`).

## Rollback

Revert the switch PR and let the normal deploy run. The previous read contract returns at once. No data, marker, flag, Access or Task state was changed by the switch, so none is reverted. Do not touch R2 or D1 for this rollback.
