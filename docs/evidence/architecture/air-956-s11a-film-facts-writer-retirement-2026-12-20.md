# AIR-956 S11a: retirement of the film_facts Film-creating branch

20 Dec 2026. Offline on the real migration chain. Owner GO to start S11a after the S8c live switch and isolation PASS. No production read or write, flag, Scheduled Task, Access change, forced Producer run, retry, reset or Watchlist edit.

Card: https://trello.com/c/0Lqc5eQd. Exit condition: ADR 0241 decision 10 — no producer path calls `writeFilmFacts` without `requireExisting`, after the decision 9 handoff (AIR-975) is accepted. Related: [AIR-975 S8c live switch](air-975-s8c-live-switch-2026-12-20.md), AIR-978 isolation.

## Code search (this delivery)

| Path | Finding |
| --- | --- |
| `src/canonical-film-writers.js` `writeFilmFacts` | Always pre-checks a missing Film and always asserts `EXISTS (SELECT 1 FROM film WHERE id=?)` inside the fenced batch. The mint uniqueness predicate (`SPELLED_TMDB`) is gone. `requireExisting: true` is accepted and redundant; any other value is still `film_person_invalid`. |
| `src/canonical-producer-adapters.js` | `prePlanFilmFacts` refuses a missing Film before any receipt. `applyFilmFacts` and `filmFactsOperation.replay` stamp `requireExisting: true`. |
| `src/canonical-epg-producer.js` | Every non-release unit is stamped (`fenceEpgFilmFacts`). A release is not stamped and never mints. |
| `src/canonical-producers.js` `planFilmWrite` | Stamps `requireExisting: true`. Tests-only dispatch. |
| `src/canonical-metadata-sync-producer.js`, `src/catalog-enrichment-units.js`, `src/admin/film-metadata-route.js` | Direct `writeFilmFacts` callers stamp `requireExisting: true`. |
| `src/canonical-producer-workflow.js` | Live pass still stamps `applyOptions.requireExisting: true`. |
| `src/canonical-mutations.js` `mutateFilm` | Opt-in `requireExisting` unchanged. A missing Film without the option still creates. Unified admission is also unchanged. |

No unprepared live consumer of the mint branch was found. AIR-957 (alias-only readers) and AIR-958 (Ratings-link lid-claim) are independent S11 slices and are not this delivery.

## Real-schema regression

`tests/film-facts-writer-retirement.mjs` plus inverted mint contracts in `tests/canonical-film-writers.mjs` section 13, `tests/canonical-dictionary-producer.mjs` 10b, `tests/canonical-epg-producer.mjs` section 11, seeded EPG/adapter/dry-run/m2b fixtures, and inverted enrichment/chain mint fixtures (`tests/film-enrichment-d0-boundary.mjs`, `tests/film-enrichment-d1-measurement.mjs`, `tests/film-enrichment-d3-measured-writer.mjs`, `tests/film-person-e6-measure.mjs`, `tests/canonical-producer-chain.mjs`). The retirement search walks `src/` for `requireExisting: true` and `tests/` for inverted fixtures (seed existing Film or expect `film_person_precondition`).

- Missing target: `writeFilmFacts`, `prePlanFilmFacts`, `applyFilmFacts` and default `applyEpgUnits` fail closed (`film_person_precondition`), zero receipts, zero Film rows.
- Admitted Film: `writeFilmFacts` and `planFilmWrite`/`dispatch` still write.
- `mutateFilm` still mints.

## Out of this delivery

No Watchlist edit, flag, force, production write, merge, or S11b/S11c. Code revert does not restore unbounded mint and does not roll back data.
