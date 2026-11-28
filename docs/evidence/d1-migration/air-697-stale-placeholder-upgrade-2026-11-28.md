# AIR-697: stale sealed placeholder upgraded at read time (2026-11-28)

Symptom reported by the owner after a Sync (Outbreak, `/film/21io`): the page stayed an empty card although the trusted claim `21io` to `film:tmdb:6950` and the membership were settled.

Root cause by code reading. `composeWatchlistRead` (`src/worker.js`) asked for identity only for members added relative to the sealed Watchlist, and `composeWatchlist` (`src/domain/watchlist-composition.js`) returned any stored record unchanged. A sealed record written with no TMDB id and no show stayed a placeholder for the whole generation, so the client (`resolveFilm`, `canonicalizeFilmUrl`) had no TMDB proof to canonicalise the permalink.

Fix (read side only, no writer, no Event history change, no EPG publication, no AIR-649 consumer migration):

- `composeWatchlistRead` also asks the existing catalog metadata read for stored members that are placeholders (no `tmdbId`, no confirmed show).
- `composeWatchlist` upgrades a placeholder only when the identity is trusted and the sole owner of its TMDB id: the record keeps its own `id`, title and url, gains `tmdbId`, and joins confirmed shows by TMDB id; with no show it stays `scheduleKnown:false` (unknown, not an empty fact). A stored identity is never overridden, a collision never upgrades, and an unverified placeholder is returned unchanged.

Review round 1 additions:

- `programmeWithWatchlist` (`src/sources.js`) used to overwrite the upgraded record with the sealed programme placeholder (including its empty `shows`). A proof-gated upgrade (composed record has a TMDB id, the sealed record has none and no confirmed show) is now kept whole; every other merge is unchanged.
- The upgrade takes the non-availability fields of the canonical metadata record the identity came from (poster, original title, year and so on); its own `id`, title and url win, and availability comes only from stored show rows. `joined` is only for a real show join; a no-show upgrade is `unknown`. The worker and the helper share one `isPlaceholder` predicate over confirmed shows.
- Regression: `tests/watchlist-routes.mjs` case 1b (production bundle, instrumented D1, sealed placeholder in BOTH programme and watchlist, canonical claim after publication) asserts both GET routes: membership and order, no duplicate, identity, joined show, `availableUntil`, enrichment, untouched non-placeholder member, zero SQL writes and a byte-identical database; a blocked claim and no canonical Film upgrade nothing. Pre-fix the programme route fails at the joined show; post-fix it passes.

Not covered: the metadata record is the thin canonical read (poster, original title, year, url, localized title). Synopsis, genres, credits and runtime live in the permanent catalog read, which `resolveFilm` in `public/app.js` does not consult for an exact member id, so a hollow detail page may remain for fields the metadata read lacks. Closing that needs the existing catalog read or a client change and is left to the reviewer's direction. No frontend change was made, so no visual QA.

Evidence: `tests/watchlist-composition.mjs`, `tests/watchlist-routes.mjs` and the core suite.

Not proven: the real `/api/watchlist`, `/api/programme` and `/film/21io` serving on the production state (L0 only, not run), the client behaviour after the upgrade beyond reading `resolveFilm`/`canonicalizeFilmUrl`, and the 10-minute SLA.
