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

Review round 2 (superseded by round 3 where noted; the 8-member cap and the serial per-member page read described here were removed):

- The upgrade now emits the typed movie-link proof (`tmdbLink` resolved movie, same id) only from the verified sole-owner identity; `trustedMovieTmdb` then canonicalises `/film/new1` and `/film/tmdb_90` opens the same member (client case in `tests/film-permalink.mjs`, including the conflict case).
- Enrichment: for at most 8 identified members per read the shared bounded canonical Film page read (`catalogCanonicalFilmFromD1`: poster, original, year, runtime, genres, bounded credits) is added to the thin metadata record; a refusal keeps the thin record. Null, empty and `[]` sealed fields are filled, known sealed facts win, and availability fields (`availableUntil`, `showsProgrammeRunId`, `epgLastAiring`, `hotEnteredAt`, `scheduleKnown`) never come from the placeholder or the record. A newly admitted member and an upgraded placeholder share one shape; no show stays `unknown`.
- Route regression (`tests/watchlist-routes.mjs` 1b) uses a real-shaped hollow placeholder (null poster, empty arrays, unresolved link, stale availability), exact slot coordinates, a no-slot case, blocked and absent claims, zero writes and a byte-identical database.
- The confirmed-show predicate in `src/sources.js` now equals `confirmedShows`.

Still not covered: synopsis (not returned by the canonical page read), stored credits rows and prediction/fingerprint fixtures in the route test, a moved-authority fence on the upgraded route (the held-authority refusal is the existing case 3), and the real UI (no frontend change, so no visual QA). SLA not claimed.

Review round 3 (current):

- One authoritative owner decision per affected member: `catalogMemberProjectionsFromD1` (`src/canonical-catalog-reader.js`) resolves the Letterboxd claim with the thin metadata read and decides the TMDB id with the same read as the permanent Film (retirement ledger, redirects, canonical identity, sole trusted owner). The stored synopsis is returned only for this projection (option flag); the public permanent catalog page contract is unchanged. Only `found` is identity proof; `absent`, `retired`, `conflict`, a missing claim and a temporary failure (including a moved generation) give no upgrade and an unknown schedule.
- The cap of 8 is removed. The cost is linear in the affected subset (measured about 16 statements per member on the route, asserted at most 20), with no per-member HTTP call, scheduler or cache. A ninth stale placeholder and an ordinary new addition behind nine of them are all identified (route case 1e).
- Route cases: 1c (persisted synopsis, runtime, poster, genres and ordered director/actor credits on both routes), 1d (canonical identity conflict, redirect source and a generation move during the read, on both routes), 1e (nine stale placeholders). The client case in `tests/film-permalink.mjs` now runs the real composed result through `applyFilmScreen` and checks the permanent URL, the kept return target, no new history entry and the single card of the alias.
- `sources.js` uses `WatchlistComposition.isPlaceholder`, the shared predicate.

Not covered: the retirement-ledger refusal on the route (its insert needs the owner-confirmation shape; the ledger check is the same code the permanent Film page tests), stored prediction and fingerprint fixtures in the route test (own sealed fields are kept by the merge, asserted in the composition test), and the SLA.
