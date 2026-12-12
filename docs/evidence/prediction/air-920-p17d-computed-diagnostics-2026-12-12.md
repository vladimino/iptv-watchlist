# AIR-920 (P17d): dormant computed diagnostics for the ordinary queue readers (offline evidence, 12 Dec 2026)

Captured 12 Dec 2026 (UTC). Level L0: a migrated sqlite D1 stand-in and the real caller scripts loaded in a `vm` with the new global injected by the test. No production read or write, no schema apply, no marker, flag, Task or Access change, no model, TMDB or Discovery call, no R2 write. The Worker bundle does not name the module. While `PredictionComputedDiagnostics` is undefined, every consumer keeps today's legacy read.

Scope: node P17d of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), card [AIR-920](https://trello.com/c/eRMRbRDd). This is the first migration of the ordinary queue readers onto computed `film_id` facts. It does not wire the bundle (P17e, AIR-921), flip the marker (P11) or delete the legacy branches (P12).

## Seam

`src/film-prediction-computed-diagnostics.js` exports `createComputedDiagnostics` and `ComputedDiagnosticsError`. It imports only `RETRY_BUDGET` and `CATEGORY_OF_TIER` from the P5 planner. It does not import the repository and it does not assign `globalThis`. Tests assign `PredictionComputedDiagnostics.readerFor(env)`.

`operation({legacy, filmId})` reads the route and token, runs exactly one branch, and reads the route again. A moved, re-tokened, unreadable or invalid route throws `route_moved`, `route_unreadable` or `route_branch_unavailable` and returns nothing. The legacy branch runs only when the pinned route is `legacy`. The `film_id` branch never calls the legacy read and never decodes `enrichment/prediction-queue.json` or its R2 mirror. A defined global whose reader is missing throws `prediction_computed_diagnostics_unavailable` and reads nothing.

Facts come from the injected planner (`diagnostics`, `inspect`, `page`) and from one aggregate over `film_prediction_retry` (exhausted, deferred, next retry time) plus an optional held count on `prediction_batch_stage`. The retry query is a count over failure rows, not a second readiness predicate. Public numeric counts (`hotRemaining`, `coldRemaining`, `pendingCount`, `eligibleNow`) are `missing + provenRefresh` only when that lane's `unclassified` is 0; otherwise they are null and the proven part, the frontier and the age bound live on `frontier`. Cumulative counters, `refreshedAt`, `lastBatch` and `lastCheckAt` stay null. `scheduledRunFields()` is still spread by the enrichment callers.

`prediction_hot_parity` on `film_id` is a typed legacy-only classification (`verdict: not_applicable`, `reasons: ['legacy_only_cutover_parity']`). It runs no SQL and does not decode a queue.

## Callers, only when the global is defined

| Caller | `film_id` behaviour |
| --- | --- |
| `queueStatus`, `enrichmentStatus` (it calls `queueStatus`), footer queue load (`src/enrichment.js`) | Computed status and precomputed slices. The footer does not pass a synthetic queue through `predictionQueueSlices`, so an unknown batch size stays null rather than becoming 0, and pending hot/cold stay null rather than a coverage difference. |
| `predictionFacts` (`src/monitor.js`) | `monitorInputs`. `processedTotal` is null. A non-integer `eligibleNow` is `queue_unreadable`. |
| Overview, pending page, per-film queue facts, hot parity (`src/prediction-diagnostics.js`, MCP in `src/mcp.js`) | Overview replaces the queue read (`omitQueue`) and still reads the view index for coverage. Pending pages use a `pd2.` cursor and stay off the legacy `pd1.` cursor (`snapshot_changed`). The legacy page function stays synchronous. Per-film queue facts fill the P17b stub inside the existing film-state pin. |
| Admin health (`src/admin/health.js`, `src/domain/data-health.js`) | The queue key is the computed overlay. Unknown membership is `progress_unknown`, not `work_pending`. Queue-level issues use counts and a sample of at most 10. |
| Admin limbo (`src/admin/limbo.js`) | Does not `adminReadObject` the queue mirror and does not read the view index for that branch. Outstanding films are small records from the planner page and the retry keyset. A film the planner cannot classify is not added as an extra. |

The 70 MB limbo regression stays on the undefined-global path (`tests/footer-memory.mjs`, nightly). The core test stores a 1,000,000-character body and asserts the `film_id` load never GETs the key.

## What this record does not claim

- The Worker serves any new response. `build.mjs` does not name the module.
- Providers X1–X4, the P6 writer, or a live marker. A missing injected provider is a degraded planner fact, not a fabricated count.
- Footer coverage, `/api/enrichment/view` and moods. Those view-index reads stay with P17c. The overview's coverage read of the view index is one of them.
- A re-measurement of the 9 Dec line numbers in the [reader inventory](air-887-p17-reader-inventory-2026-12-09.md). Those rows now point here for the disposition; the line numbers are that trace.
- Rendered UI. No screen changes while the global is unwired, so there is no visual QA of a changed page.

## Proof

`tests/film-prediction-computed-diagnostics.mjs` on the real 0064 chain: exact hot count with a null cold count while one cold film is unclassified; retry deferred and exhausted; recovery waiting; per-film causes; hot parity with no extra SQL; route moved and unreadable; a legacy pin that does not call the film branch; pending pages of one (`film:hot`, `film:cold`, `film:frontier`, `film:backoff`, `film:exhausted`) and an eligible filter of the two ready films; a `pd1.` cursor refused; health reasons `progress_unknown`, `eligible_work_without_runs` and `prediction_retry_exhausted` without `work_pending`; limbo `film_id` GET count 0, a missing reader that reads nothing, and the same load after the global is removed that does read the queue object. No write SQL.

Dormancy: `tests/film-prediction-selection.mjs` allowlists this file as the only extra importer of the planner and still asserts `build.mjs` does not name the planner. `tests/migration-0064-film-predictions.mjs` allowlists this file as a SELECT-only namer of `film_prediction_retry`. Existing diagnostics, film-state, data-health, monitor runtime and admin limbo API tests pass with the global undefined.
