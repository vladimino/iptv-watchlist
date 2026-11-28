# AIR-697: stale sealed placeholder upgraded at read time (2026-11-28)

Symptom reported by the owner after a Sync (Outbreak, `/film/21io`): the page stayed an empty card although the trusted claim `21io` to `film:tmdb:6950` and the membership were settled.

Root cause by code reading. `composeWatchlistRead` (`src/worker.js`) asked for identity only for members added relative to the sealed Watchlist, and `composeWatchlist` (`src/domain/watchlist-composition.js`) returned any stored record unchanged. A sealed record written with no TMDB id and no show stayed a placeholder for the whole generation, so the client (`resolveFilm`, `canonicalizeFilmUrl`) had no TMDB proof to canonicalise the permalink.

Fix (read side only, no writer, no Event history change, no EPG publication, no AIR-649 consumer migration):

- `composeWatchlistRead` also asks the existing catalog metadata read for stored members that are placeholders (no `tmdbId`, no confirmed show).
- `composeWatchlist` upgrades a placeholder only when the identity is trusted and the sole owner of its TMDB id: the record keeps its own `id`, title and url, gains `tmdbId`, and joins confirmed shows by TMDB id; with no show it stays `scheduleKnown:false` (unknown, not an empty fact). A stored identity is never overridden, a collision never upgrades, and an unverified placeholder is returned unchanged.

Evidence: `tests/watchlist-composition.mjs` (new case) and the core suite, 641 of 641 files passed locally.

Not proven: the real `/api/watchlist`, `/api/programme` and `/film/21io` serving on the production state (L0 only, not run), the client behaviour after the upgrade beyond reading `resolveFilm`/`canonicalizeFilmUrl`, and the 10-minute SLA.
