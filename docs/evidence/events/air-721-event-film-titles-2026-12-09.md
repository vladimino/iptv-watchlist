# AIR-721: current Russian film titles in Events (offline proof, 2026-12-09)

Scope: `GET /api/events` presentation of structured film references. **Offline evidence only; no production read or write was performed.** Revised after the independent review of head `2255fa7` (three P1 findings).

## What changed

- `src/canonical-catalog-reader.js`: `catalogEventFilmTitles(env, refs, titleReader)` and `eventFilmKey` (read-only, `open` marker only). It proves the Film behind each reference (claim owner plus the bulk identity proof) and asks the **injected shared display-title responsibility** for the title; it has no title policy of its own and no cap. Registered in `CANONICAL_READER_REGISTRY`.
- `build.mjs`: the Worker bundle now carries `src/canonical-read-model.js` as `CanonicalReadModel` (the module the Film detail and prediction input seams already use), for this one consumer; `tests/canonical-read-model.mjs` pins the single call site.
- `src/worker.js`: `presentEventFilmTitles` runs after `presentRatingsEvents` on the publication, the legacy and the mixed page; it deduplicates references by their full proof key and rewrites only the in-memory `title` with `CanonicalReadModel.displayTitles`.
- No browser change: the compact feed, `/events` and the toast read the same response.

## Checks

`tests/event-film-titles.mjs` (real Worker route, real catalog reader and canonical resolver, real migration chain, sqlite D1 stand-in):

| Case | Result |
| --- | --- |
| Started event of a Letterboxd-keyed Outbreak (`21io`, movie 6950) | «Эпидемия»; id and `tmdb` kept |
| Watchlist, Ratings (`added`, `updated`, `rated` and the historical `resolved` group) and Prediction (`filmId`) references; several films per event; a Film outside the Watchlist | covered |
| No localization, unknown, retired, conflicting claim, redirect source, foreign sentinels | stored text kept |
| **Owner evidence** (P1.1): an owner decision newer than a stale dimension projection; two competing owner values; a revoked decision; a withdrawn competitor; a new decision on a Film without localization | Events equals the canonical resolver in each case; the conflict keeps the stored text, no lower tier chosen |
| **Large page** (P1.2): 405 repeats of one Film first, then 480 distinct Films, then one more | every reference named, none dropped, ids and order equal the unlocalized baseline |
| Read cost | 51 statements for a page of 82 distinct Films, 141 for 482: about 18 per chunk of 80 plus a fixed part, never per Film |
| **Legacy records on an open catalog** (P1.3): schema without the publication tables | titles localized, link inputs kept, payload bytes unchanged |
| **Mixed page** (P1.3): 14 publication rows and 16 legacy-only objects, several pages, a cursor walk and the `after=0` catch-up | ids, order and every cursor equal the unlocalized baseline; no duplicate; localized on every page |
| Historical Ratings group `resolved` (re-review P1.3a), through the real `ratingsDetailsHTML` and `eventHTML` | proven film named, conflicting and unknown keep their text; links, ratings, group count and stored bytes unchanged; also on the legacy page |
| Later localization or owner decision | next read only; same event ids and cursor |
| Marker not open; no resolver; no D1 binding; unreadable catalog | stored text; page 200 |
| Stored payload bytes; D1 writes during reads | unchanged; none |

`tests/event-film-titles-ui.mjs` runs the real `eventHTML` (compact feed and `/events` share it) and the real toast code (`loadEvents`) on the Worker's response: the localized card has the same links as the snapshot card; an event without a film reference renders byte-identically; a title-only refresh of the same ids creates **no** toast and the journal keeps the same ids; the toast line shows the current title; a genuinely new event toasts once.

Local browser QA (headless Chromium, `public/` served locally with the Worker route's `/api/events`; DOM assertions only, no screenshot saved): `/events` at 1280×800 and 390×844. Both widths show «Эпидемия (1995)» linking `/film/tmdb_6950`, no «Outcast», no horizontal overflow, no page error.

## Limitations

- The existing production Outbreak event (`21io` / `tmdb_6950`) was not read; acceptance on it, a runtime readback through an authorized read-only route and the owner's visual check follow the deploy.
- Wiring of AIR-782's D1 Event reader (`presentTitles`) is not part of this PR; the shared `displayTitles` responsibility is reused here and is what that seam injects when wired. No C2 activation.
- The non-functional suite of `npm run test:all` timed out at 300 s in two producer-driver mutation files in this environment; the core suite and the Events-related mutation test pass.
