# Permanent film page aggregate consumer: switch, baseline, smoke and rollback (AIR-649)

Applies to [AIR-649](https://trello.com/c/AmxRHJOS). The projector and its test hook were delivered inert ([PR #1184](https://github.com/vladimino/iptv-watchlist/pull/1184), [PR #1208](https://github.com/vladimino/iptv-watchlist/pull/1208)); the switch PR makes the aggregate the default read. An accepted ADR authorizes the implementation, so the switch needs no separate Implementation GO. It grants no flag, Task, migration, backfill or data write.

## What the switch is

`GET /api/catalog/film/<tmdbId>` reads the FilmAggregate sections whenever Film/Person is `open`. There is no feature flag. `globalThis.catalogFilmAggregateConsumer===false` is a test-only hook that serves the previous read for comparison and is never set on a deployed Worker. The page contract is in the [catalog reference](../reference/api/catalog.md#permanent-catalog-film-api-catalog-film-tmdbid); read the live state from the deployment, never from this page. The switch adds only plain `SELECT`s and no write ([read side effects](../reference/api/read-side-effects.md)).

## Offline proof

- `tests/catalog-film-aggregate-route.mjs` on the real bundled Worker: the default (hook unset) reads the aggregate at `open`; the hook set to `false` equals the previous page; below `open` and a missing aggregate schema stay on the previous page; retired is `410`, conflict is `409`, an unreadable catalog is `503`; two aliases with one rating and different displays are not one forecast; a cast above 200 per role is the same partial page (`creditsPartial`) either way, and the 60-credit display selection never replaces either role.
- `tests/catalog-film-aggregate.mjs`, `tests/catalog-film.mjs`, `tests/film-page.mjs`, `tests/film-aggregate-bundle.mjs`, `tests/get-write-audit.mjs`.
- Local browser QA at about 1280 px and 390 px (written report in the PR, no screenshots).

## Baseline before the switch merges

Read-only, through the approved Access read path ([skill](../../.claude/skills/cloudflare-access-read/SKILL.md)); a routine safe read is not a new approval gate. Record the concrete `tmdbId` of each case and the response status and key fields (`status`, `film.directors`/`film.actors` counts, `creditsPartial`, `programmeRunId`, `degraded`) on the card, not in this page:

- a found film with shows and a found retained film with no show;
- a retired film (`410`) and a conflict film (`409`);
- a real absent id (`404`), kept distinct from an unreadable catalog (`503`);
- a film with a partial or unknown optional section, and a film with a permalink alias or several lids;
- a film with a large cast, for the credits counts.

No latency threshold is set: compare shape and status, and investigate a difference that is not explained by a section the aggregate proved.

## After the merge

1. Confirm exact-HEAD CI, all three post-merge test jobs and `Deploy to Cloudflare`.
2. Repeat the same reads on the same ids. `directors`, `actors`, `creditsPartial`, the status and the permalink must equal the baseline; a negative may change only where the section proved it.
3. Owner product acceptance of the page on production data.

## Stop conditions

A `503` where the previous page answered `200`, or a `404` that became a `503`; a negative (`watched: false`, `prediction: null`, an empty `shows`) that the aggregate did not prove; `directors` or `actors` shorter than the canonical per-role read; a changed identity status or `/film/tmdb_<n>` permalink; a read-side-effect audit failure (`tests/get-write-audit.mjs`).

## Rollback

Revert the switch PR and let the normal deploy run; the previous read contract returns at once. The switch changed no data, marker, flag, Access rule or Task, so none is reverted. Do not touch R2 or D1 for this rollback.
