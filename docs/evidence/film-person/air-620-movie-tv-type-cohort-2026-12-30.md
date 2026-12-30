# Films typed as a TMDB movie that are TV works: cohort of 30 December 2026

Card: [AIR-620](https://trello.com/c/Zq9KsXPr). Decision record: [ADR 0327](../../adr/0327-the-owner-corrects-a-film-from-tmdb-movie-to-tmdb-tv.md) (Proposed).

## Scope and method

- Read-only L0 reads of production D1, about 110 rows, made by the coordinator on 30 December 2026. No write, no TMDB request, no run.
- Signals: stored TMDB claims (`tmdb`, `tmdb_tv`, `tmdb_dead`), films whose TMDB movie record is not found, and other stored disagreements.
- Public Letterboxd pages were opened for the two disagreement cases.
- This report records the coordinator's handoff. The query texts were not preserved with it, and the reads were not repeated here.

## Result

**Uncorrected "same work, movie to TV" cases by stored signals: 0.** This is a **lower bound**: the TV link of a Letterboxd page is not stored for admitted Films.

| Group | Films |
| --- | --- |
| Already corrected ([ADR 0057](../../adr/0057-tmdb-tv-identity-and-retired-movie-ids.md)) | `1IUo`, `3tCe`, `daU4`, `g97G` |
| Admitted as `tmdb_tv` from the start | 10 more |
| Undetermined | `film:tmdb:1382341` «Crown of Shadows» (2025): TMDB movie not found, no Letterboxd code |
| Another movie id, not another type | `film:tmdb:923700` «The Trip» (page `sAfm` names movie 760747); `film:tmdb:624232` «Beautiful Lies» (page `Cdm` names movie 51072) |
| Removed | `film:tmdb:49426` «Туман» |
| Movie to movie already replaced | `1370704`, `494058` |

## Limits

- The count is not a census of the catalogue against TMDB or Letterboxd.
- For `1382341` the record of [ADR 0305](../../adr/0305-a-dead-tmdb-movie-id-moves-to-its-imdb-proven-successor.md) (data of 25 December 2026) describes a merged IMDb id whose successor is a movie. That was not re-verified, so the Film stays undetermined.

## Verdict

No Film currently needs the correction on stored evidence. None of the cases above is a candidate without a new observation.
