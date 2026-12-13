# AIR-939 — Ratings bridge display titles (offline)

13 Dec 2026. Offline only. No production read or write, no flag, Task, Access, migration or backfill.

The Ratings change label (`ratingsFilmLabels`, used by `labelledChanges`) resolves a Letterboxd id or `tmdb_<n>` with the existing typed identity read and takes the title from `displayTitles` for the survivor. Year and the TMDB claim stay on `catalogMetadataFromD1`. The metadata row's title and `titles.json` are not read. An owner conflict, a missing tier and an unconfirmed id store no title. A confirmed Film whose canonical title is a conflict or missing is not filled from a rated-admission receipt on `GET /api/events`. The stored event shape is unchanged. Historical payloads are not rewritten.

`tests/ratings-film-labels.mjs` runs on the full migration chain through the sqlite3-CLI stand-in. It checks one Film under both spellings against a direct `displayTitles` read, a redirect source labelled with the survivor's title, absent / untrusted / competing / invalid ids, an owner value over a stale projection, a revoked owner projection, an owner conflict with no receipt fallback, a generation move during the identity capture and during the title read, `prepared` / `held` / the local stand-in, an empty input that issues no statement, and eight films in one call using fewer statements than eight separate reads. The database file hash is unchanged and no batch is issued.

Rollback is the consumer code only. Live cutover of this reader is the deploy of the merged Worker; it is not a separate writer and was not run here.
