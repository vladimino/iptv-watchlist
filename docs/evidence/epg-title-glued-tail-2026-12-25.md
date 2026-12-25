# EPG titles with a glued year and genre: read-only measurement (2026-12-25)

Source: production D1 `iptv`, `SELECT` only; no provider call and no write. Observations are those in residence `active` and seen in the latest snapshot. The catalog is every `film_search_term` row of kind `name` with `film_metadata.year`. The current and the new `epgTitleParts` were run locally on the stored observation titles.

| Fact | Count |
| --- | ---: |
| Current observations | 13 881 |
| Not verified | 4 485 |
| Not verified, title or year changed by the new rule | 316 |
| of them with a given-up (terminal) decision | 253 |
| of them with exactly one catalog Film of that name and a year within one | 212 (0 before) |
| of them with several such Films | 0 |
| Verified observations changed | 0 |
| Changed observations carrying an owner identity marker | 0 |

212 is a name-and-year agreement, not a verified match: the runtime check and the movie-authority rule of the scan can still refuse some. The other 104 have no catalog Film under that name and year and need the normal resolver, which calls TMDB after deployment. Not changed: a bare leading year without underscores (`1991 Счастливые дни`, 11 observations), because a title can begin with a year.
