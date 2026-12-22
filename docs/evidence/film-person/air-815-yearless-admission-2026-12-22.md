# AIR-815: a Letterboxd movie page without a year (ADR 0276)

22 December 2026, offline only: local tests on the real migration chain with invented fetch answers. No production read or write by this change.

**Reported case (input, not re-read here):** Watchlist add `Ebcw`, page `/film/death-stranding/` with `data-tmdb-type="movie"`, `data-tmdb-id="1061741"` and no year; TMDB movie 1061741 with `release_date: ""`, status Planned; refused `page_year_missing`.

**Failing first:** without the source change the `Ebcw` shape case in `tests/letterboxd-watchlist-unified-wiring.mjs` fails with `reason: "page_year_missing"`, `class: "definite"`.

**Covered after the change:**

- Watchlist and Diary routes: one Film `film:tmdb:1061741`, trusted `letterboxd` and `tmdb` claims, `film_rated_admission.year` NULL, bridge link written, no pending entry.
- A stored pending `page_year_missing` entry is settled by its next due check.
- Page without a year while TMDB has a release date: admitted, year NULL.
- Rated-archive adapter, rated-import step and export identity resolver: admitted or accepted without a year.
- Still refused: two different years, a disagreeing title, no TMDB id, two TMDB ids, a TV page without a year.

**Not covered:** the captured markup of the real `death-stranding` page (the test page is built in the observed real-markup shape), the published Watchlist row in production, later enrichment of the year.
