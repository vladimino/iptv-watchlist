# AIR-937 S9a: dark canonical titles for programme, Watchlist and Finds — offline evidence, 2026-12-13

Scope: [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) sections 2, 9 and 10, slice S9a
([AIR-937](https://trello.com/c/s2M2l1FG)). The deliverable is the dark reader `catalogSurfaceTitles` in
`src/canonical-catalog-reader.js`, specified in [catalog API](../../reference/api/catalog.md#programme-watchlist-and-finds-titles-air-937).
No route calls it. `GET /api/programme` and `GET /api/watchlist` still overlay provisional localization through `localizedTitleStore`.
`GET /api/catalog/available` still copies the catalog record's `title`. `findsTitleKey` is unchanged. No permalink is emitted.
Wiring the reader into those responses is a separate cutover, recorded in the [cutover note](air-937-s9a-surface-cutover-2026-12-13.md). No production read or write.

## Fixture

`tests/catalog-surface-titles.mjs` seeds one Film under a Letterboxd id and a TMDB id, plus owner, conflict, missing, retired,
claim-conflict and redirect Films, on the real migration chain (Film/Person marker `d1/open`, owner-review marker `d1`). Titles
come from the real `displayTitles`. The detail verdict is the real `filmDetailVerdict`.

- **Same Film.** A programme slot keyed by the Letterboxd id, a Watchlist slot keyed by `tmdb_<n>` and a Finds slot keyed by the
  same `tmdb_<n>` resolve to one `film.id`. Each display equals the detail verdict for that spelling, and the title reader is
  asked for that Film once.
- **Owner and lag.** A reviewed row marked as an owner projection (`Устаревшая проекция`) loses to the current owner entry
  (`Владелец 108`). Deleting the entry leaves `title_missing`: the stale projection is not shown. A later owner entry on a Film
  that had no title becomes the next read, matching the detail verdict.
- **Conflict and missing.** Two owner values are `title_conflict` with those candidates and no title; the provisional row is not
  a fallback. A Film with only `original_title` is `title_missing` and the original is not copied.
- **Unproven.** A retirement, a contested claim, a redirect source, a stated movie id that disagrees with the owner, and an
  unknown id are `unproven` with no title. A present `tmdbId` that is not a movie id (`bad`, `0`, a space, a non-string) is
  unproven on both a Letterboxd id and `tmdb_<n>`, and the other field is not used after it is dropped. A `tmdb_` id that is
  not exactly `tmdb_<n>` (`tmdb_bad`, `tmdb_06950`, `tmdb_tv:6950`) is unproven even beside a valid `tmdbId`. A supplied id
  that is neither a Letterboxd id nor `tmdb_<n>` is unproven beside a valid `tmdbId`. Absence (`null`, omitted, `''`) on a
  Letterboxd member still resolves that member; no document id plus a valid `tmdbId` is the one standalone TMDB claim.
  A page of only those malformed slots calls the title reader zero times and runs no statement. The slots are not mutated.
  No statement is an insert, update or delete.
- **Faults.** A throwing title read is `unavailable` with no value and the proven `film.id` kept. `film_person_generation_moved`
  rejects the call. A marker that is not open rejects it. A missing title reader is `canonical_read_invalid`.
- **Reads.** On this stand-in, 1 Film and 80 Films each take 30 statements and one title-reader call. 81 Films take 48 statements
  and calls of 80 then 1. The 81st Film adds one chunk, not another copy of the page.
- **Dark.** `src/worker.js` does not name `catalogSurfaceTitles`. Programme and Watchlist still have the two `localizedTitleStore`
  calls. Finds and the catalog film page still copy `film.title`. The reader does not import the canonical read model and does
  not contain a `/film/` permalink.

Events presentation still uses the same claim proof (`provenClaimFilms`); `tests/event-film-titles.mjs` covers that path.
