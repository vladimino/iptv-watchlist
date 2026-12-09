# AIR-721: current Russian film titles in Events (offline proof, 2026-12-09)

Scope: `GET /api/events` presentation of structured film references. **Offline evidence only; no production read or write was performed.**

## What changed

- `src/canonical-catalog-reader.js`: `catalogEventFilmTitles` (read-only, `open` marker only) and `eventFilmKey`; registered in `CANONICAL_READER_REGISTRY`.
- `src/worker.js`: `presentEventFilmTitles` runs after `presentRatingsEvents` on both the merged and the legacy page and rewrites only the in-memory `title`.
- No browser change: the compact feed, `/events` and the toast read the same response.

## Checks (`node tests/event-film-titles.mjs`, real Worker route, real catalog reader, real migration chain over the sqlite D1 stand-in)

| Case | Result |
| --- | --- |
| Started event of a Letterboxd-keyed Outbreak (`21io`, movie 6950) | shows «Эпидемия»; id and `tmdb` kept |
| Watchlist `added`/`removed`, Ratings `details`, Prediction `details` (`filmId`) | covered; several films in one event |
| Film outside the Watchlist; reviewed vs provisional | covered; reviewed wins |
| No localization, unknown, retired, conflicting claim, redirect source | stored text kept |
| Foreign sentinel: `tmdb_6950` stating movie 999; `21io` stating movie 998 | stored text kept |
| Localization added later | next read shows it; same event ids and cursor |
| Marker not open; no D1 binding (legacy page); unreadable catalog | stored text; page 200 |
| Stored payload bytes; D1 writes during reads | unchanged; none |

Read cost (statements, measured by the test): a page whose references resolve costs 19 statements for one chunk of up to 80 references, of which 12 are the three-statement marker read repeated four times and 7 are data reads (claim owners, five identity-proof statements, localizations); a second chunk adds data statements only, never one per Film.

## Limitations

- The existing production Outbreak event (`21io` / `tmdb_6950`) was not read; acceptance on it, a runtime readback through an authorized read-only route and the owner's visual check follow the deploy.
- Local browser visual QA is not applicable to a presentation-only server change with no UI diff; the rendered strings are the stored ones.
