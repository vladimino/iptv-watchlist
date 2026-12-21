# AIR-934: offline read-contract rollout (prepared, no GO)

Date: 2026-12-14. Card: [AIR-934](https://trello.com/c/NESBAkyX). Procedure:
[film-search read activation](../../runbooks/film-search-read-activation.md).
Pin: `main` `3d013d675b96aa3e2f3fcb5322ed5427132539b4`. No production read, write, route
registration, flag, Task, migration or measurement was run for this note.

## Pins checked in the tree, not live

| Fact | Pin |
| --- | --- |
| Search reader | `src/film-search-reader.js`, contract `film-search/1`. Defaults `FILM_SEARCH_WORK_BOUND` 200, `FILM_SEARCH_SET_MAX` 500. Unchanged |
| Detail contract | `src/film-detail-route.js`, contract `film-detail/1`. Unchanged |
| Registration | Neither module is imported by `src/worker.js`. `tests/film-search-reader.mjs` and `tests/film-detail-route.mjs` keep that scan |
| Writer inventory | `tests/film-search-writer-inventory.mjs` still lists `src/film-admission.js`, `src/film-admission-unified.js`, `src/canonical-mutations.js` (merge), `src/owner-review-d1.js` and the localization writers as covered. Not reopened |
| S4 | Accepted zero parity stays the AIR-877 evidence. Not repeated |
| R1/R2 | Functional readiness accepted on AIR-899. Attempt 7 ordered parity stands. Per-class work counters are still missing; operation B is the way to record them |
| Schema registry | Numbered migration 0076 is recorded applied ([AIR-943 evidence](../d1-migration/air-943-0076-apply-2026-12-14.md)). A later GO re-reads `schema_contract` live; this note does not |
| GET baseline | Unchanged. No new route sample, because no route was added |
| Flag | None introduced. Rollback of a future registration is a code revert |

## Proposed GO text (not approved)

Two operations. The owner approves each separately. Wording to reuse:

**A. Register.** One commit. `/api/catalog/film/<digits>` stays `catalogFilmRoute`, including optional context. Typed spellings, including an all-digit lid, are only `GET /api/catalog/film-id/<segment>` through `filmDetailVerdict`. Document HTTP status for a parsed segment is `FILM_DETAIL_HTML_STATUS`. The six AIR-879 divergences are the expected set; `memberTmdbOwners` is not an HTTP status. Sections use the existing display, metadata and credits seams, typed `unavailable` when a seam cannot answer. `build.mjs` / `scripts/bundle-scope.mjs` add `FilmSearchReader` and `FilmDetailRoute`. Smoke starts at `/api/catalog/film/11` and `/api/catalog/film-id/tmdb_11`. Rollback: revert that commit.

**B. Measure.** One actor, production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`), `createW2Adapter({readOnly:true})`, `createReadOnlyTraversalDb`, `createBudget`, `recordProviderMeta`. Not a shadow and not `drainSearch`. Inputs are three `LIMIT 8` term ranges (`a`..`b`) plus `COUNT(*) FROM (SELECT 1 … LIMIT 501)` per term. Eight classes mapped as in the runbook, at most three pages. Ceilings: `rowsReadProviderTotal` 50 000, 400 sends, 120 seconds, 10 seconds per call. An overshoot is STOP after that response, not a provider hard limit. `results.length` is not the budget. Buckets: control, selectivity, driver-returned, probe, title-hydration. `work.driverRows` is rows visited and is not added to returned rows. Incomplete if the sample cannot fill a class. No retry. W200 and setMax 500 stay. `rows_written` is 0. Rollback: stop sending.

Main and Admin stay unwired until both results are accepted.
