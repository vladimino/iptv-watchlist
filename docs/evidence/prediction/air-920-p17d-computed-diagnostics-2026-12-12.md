# AIR-920 (P17d): dormant computed diagnostics for the ordinary queue readers (offline evidence, 12 Dec 2026)

Captured 12 Dec 2026 (UTC). Level L0: a migrated sqlite D1 stand-in and the real caller scripts loaded in a `vm` with the new global injected by the test. No production read or write, no schema apply, no marker, flag, Task or Access change, no model, TMDB or Discovery call, no R2 write. The Worker bundle does not name the module. While `PredictionComputedDiagnostics` is undefined, every consumer keeps today's legacy read.

Scope: node P17d of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), card [AIR-920](https://trello.com/c/eRMRbRDd). This is the first migration of the ordinary queue readers onto computed `film_id` facts. It does not wire the bundle (P17e, AIR-921), flip the marker (P11) or delete the legacy branches (P12).

## Seam

`src/film-prediction-computed-diagnostics.js` exports `createComputedDiagnostics` and `ComputedDiagnosticsError`. It imports `RETRY_BUDGET` and `CATEGORY_OF_TIER` from the P5 planner and `sha256Hex` from `src/sha256-sync.js`. It does not import the repository and it does not assign `globalThis`. Tests assign `PredictionComputedDiagnostics.readerFor(env)`.

`operation({legacy, filmId})` reads the route and token, runs exactly one branch, and reads the route again. A moved, re-tokened, unreadable or invalid route throws `route_moved`, `route_unreadable` or `route_branch_unavailable` and returns nothing. The legacy branch runs only when the pinned route is `legacy`. The `film_id` branch never calls the legacy read and never decodes `enrichment/prediction-queue.json` or its R2 mirror. A defined global whose reader is missing throws `prediction_computed_diagnostics_unavailable` and reads nothing.

Facts come from the injected planner (`diagnostics`, `inspect`, `page`) and from one aggregate over `film_prediction_retry` (exhausted, deferred, next retry time) plus an optional held count on `prediction_batch_stage`. The retry query is a count over failure rows, not a second readiness predicate. Public numeric counts (`hotRemaining`, `coldRemaining`, `pendingCount`, `eligibleNow`) are `missing + provenRefresh` only when that lane's `unclassified` is 0; otherwise they are null and the proven part, the frontier and the age bound live on `frontier`. Cumulative counters, `refreshedAt`, `lastBatch` and `lastCheckAt` stay null. `scheduledRunFields()` is still spread by the enrichment callers.

`prediction_hot_parity` on `film_id` is a typed legacy-only classification (`verdict: not_applicable`, `reasons: ['legacy_only_cutover_parity']`). It runs no SQL and does not decode a queue.

## Callers, only when the global is defined

| Caller | `film_id` behaviour |
| --- | --- |
| `queueStatus`, `enrichmentStatus` (it calls `queueStatus`), footer queue load (`src/enrichment.js`) | Computed status and precomputed slices. An exact lane stays its integer. An unclassified lane, a missing reader and a route the pin refuses stay null: the footer does not substitute a coverage difference or `0`. The undefined-global footer still uses those legacy fallbacks. |
| `predictionFacts` (`src/monitor.js`) | `monitorInputs`. `processedTotal` is null. A non-integer `eligibleNow` is `queue_unreadable`. |
| Overview, pending page, per-film queue facts, hot parity (`src/prediction-diagnostics.js`, MCP in `src/mcp.js`) | Overview replaces the queue read (`omitQueue`) and still reads the view index for coverage. The pending page, including the MCP call, runs inside one pin. A route that moves, is re-tokened or becomes unreadable during that page returns `{status:'unavailable', cause}` and does not read the queue. A `pd2.` cursor binds the filter and the planner context and carries a validated key tuple; another filter or context is `snapshot_changed`, and a `pd2.` cursor on the legacy route is `snapshot_changed` without a queue read. The legacy page function stays synchronous. Per-film queue facts fill the P17b stub inside the existing film-state pin. |
| Admin health (`src/admin/health.js`, `src/domain/data-health.js`) | The queue key is the computed overlay. Unknown membership is `progress_unknown`, not `work_pending`. Eligible and deferred verdicts use `queueRemainderIssue`, the same rule as the document queue: a recent run is `work_pending`, an exact age past `queueStalledMs` is `eligible_work_without_runs`, and anything else without a run clock is `progress_unknown`. The frontier sample is the unclassified films. A retry row keeps its timestamps, so limbo classifies backoff instead of `work_queued`. |
| Admin limbo (`src/admin/limbo.js`) | Does not `adminReadObject` the queue mirror and does not read the view index for that branch. Outstanding films are small records from the planner page and the retry keyset, including retry attempts, kind and timestamps. A film the planner cannot classify is not added as an extra. The pin's queue version is `c1.` plus the sha256 of that projection and the planner context, so equal counts with different films or a changed retry do not hit the cache and do not accept the previous pin. |

The 70 MB limbo regression stays on the undefined-global path (`tests/footer-memory.mjs`, nightly). The core test stores a 1,000,000-character body and asserts the `film_id` load never GETs the key. A second load of 400 extra films against a 2,000,000-character unread body stays under a 48 MB heap delta and still GETs nothing. That check is in the core file; it is not a new nightly gate and not a production experiment.

## Review corrections (same card, still dormant)

The first HEAD pinned the route and then returned a closure, so the planner and retry reads of a pending page ran after the pin. The page now runs inside `operation`, and a `ComputedDiagnosticsError` is returned as `{status:'unavailable', cause}` so the MCP catch does not erase the code. The `pd2.` cursor is version 2 and carries the filter, the context token and a validated 8-tuple.

The limbo cache key was the seven aggregate counts. It is now the content digest described above.

A footer whose reader is missing or whose pin refuses used to fall through `footerGuard` into the coverage difference and `nextBatchSize` 0. That path now returns an explicit refused computed result, and only an undefined global or an explicit `{computed:false}` legacy branch may use the coverage numbers.

`computedQueueIssues` used to emit `eligible_work_without_runs` for every positive proven count and dropped retry timestamps in the limbo queue. Both now go through the shared remainder rule and the retry row.

## What this record does not claim

- The Worker serves any new response. `build.mjs` does not name the module.
- Providers X1–X4, the P6 writer, or a live marker. A missing injected provider is a degraded planner fact, not a fabricated count.
- Footer coverage, `/api/enrichment/view` and moods. Those view-index reads stay with P17c. The overview's coverage read of the view index is one of them.
- A re-measurement of the 9 Dec line numbers in the [reader inventory](air-887-p17-reader-inventory-2026-12-09.md). Those rows now point here for the disposition; the line numbers are that trace.
- Rendered UI. No screen changes while the global is unwired, so there is no visual QA of a changed page.

## Proof

`tests/film-prediction-computed-diagnostics.mjs` on the real 0064 chain: exact hot count with a null cold count while one cold film is unclassified; retry deferred and exhausted; recovery waiting; per-film causes; hot parity with no extra SQL; route moved and unreadable; a legacy pin that does not call the film branch; pending pages of one (`film:hot`, `film:cold`, `film:frontier`, `film:backoff`, `film:exhausted`) and an eligible filter of the two ready films; a `pd1.` cursor refused; health reasons `progress_unknown`, `eligible_work_without_runs` and `prediction_retry_exhausted` without `work_pending`; limbo `film_id` GET count 0, a missing reader that reads nothing, and the same load after the global is removed that does read the queue object. No write SQL.

The same file, after the review corrections: a page whose route moves, is re-tokened or becomes unreadable returns `route_moved` or `route_unreadable` and reads no queue; a cursor from another filter or context is `snapshot_changed` with no table read; a same-count film swap and a retry kind change miss the limbo cache and fail `limboSameTuple` against the previous pin; the footer answers `pendingHot` 1, `pendingCold` null and `nextBatchSize` null on the unclassified fixture, and null for all three when the reader is missing or the route moves, while the undefined global still answers the coverage difference and `0`; a recent run is `work_pending`, recovery-only and held-only are `progress_unknown` on their own subjects, and a limbo retry is `backoff_beyond_policy` rather than `work_queued`.

Dormancy: `tests/film-prediction-selection.mjs` allowlists this file as the only extra importer of the planner and still asserts `build.mjs` does not name the planner. `tests/migration-0064-film-predictions.mjs` allowlists this file as a SELECT-only namer of `film_prediction_retry`. Existing diagnostics, film-state, data-health, monitor runtime and admin limbo API tests pass with the global undefined.
