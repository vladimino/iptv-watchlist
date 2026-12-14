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

**A. Register.** Deploy one commit that wires `GET /api/catalog/search` to `filmSearchResponse` and the existing `/film/<segment>` document plus `/api/catalog/film/<segment>` twin to `filmDetailVerdict`, updates the GET audit with no write baseline, and emits no `/film/<film.id>` link. Preconditions: inventory test green on that SHA; both `film_search_term` and `film_search_sort` present; Film/Person marker read live; expected schema version named in the GO. Smoke is bounded and read-only. Stop on any write, external fetch, empty answer for held/conflict/unavailable, or a duplicate/dropped cursor on unchanged data. Rollback: revert that commit. No flag to clear.

**B. Measure.** One actor runs the dark reader over the eight classes of R2 attempt 7 and records plan, `driverRows`, set-plan versus walk, probe/hydration statements and rows, empty continuations, `latencyMs`, and provider meta with `rows_written = 0`. Binding is either production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`) or one named throwaway shadow that is deleted in the same GO. No second client, no retry storm, no index rebuild, no change to 200/500. Evidence is counts and plan words. Rollback: stop; drop the shadow if one was created.

Main and Admin stay unwired until both results are accepted.
