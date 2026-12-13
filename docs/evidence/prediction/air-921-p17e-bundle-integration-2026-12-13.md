# AIR-921: D1-native Predictions P17e, inert reader integration in the real Worker bundle (offline evidence, 13 Dec 2026)

Captured 13 Dec 2026 (UTC) on a branch from `main` `a40745af`. Level L0: repository files, the built Worker bundle and migrated sqlite D1 stand-ins with synthetic rows. No production read or write, no schema number, no marker, flag, Task or Access change, no model, TMDB or Discovery call. The runtime default is unchanged: the bundle's one route seam answers `legacy`, and the legacy route answers what the pre-P17e bundle answers.

Scope: node P17e of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), card [AIR-921](https://trello.com/c/q4zkqt7e). It integrates the dormant deliveries of P17a ([PR #1421](https://github.com/vladimino/iptv-watchlist/pull/1421), [evidence](air-887-p17-reader-inventory-2026-12-09.md)), P17b ([PR #1439](https://github.com/vladimino/iptv-watchlist/pull/1439), [evidence](air-918-p17b-readfilmstate-2026-12-10.md)), P17c part 1 ([PR #1454](https://github.com/vladimino/iptv-watchlist/pull/1454), [evidence](air-919-p17c-scoped-view-reads-2026-12-11.md), [part 2 inventory](air-919-p17c-part2-consumer-inventory-2026-12-12.md)) and P17d ([PR #1478](https://github.com/vladimino/iptv-watchlist/pull/1478), [evidence](air-920-p17d-computed-diagnostics-2026-12-12.md)). Out of scope and untouched: P6 writer wiring, the P11 marker and flip, the P11 X1–X4 planner providers, P12 retirement.

## What is wired

| Piece | Where | Behaviour |
| --- | --- | --- |
| The ONE route seam | `scripts/bundle-scope.mjs` `PREDICTION_WIRING_LINE`: `const PredictionWiring=FilmPredictionWiring.createPredictionWiring(FilmPredictionWiring.DORMANT_SEAM);` | `DORMANT_SEAM.route()` answers `{route:'legacy',token:'dormant'}` and reads nothing. No planner, no selection context, no recovery provider. The line is in the bundle exactly once; P11 replaces it with the persisted marker seam. |
| Wiring module | `src/film-prediction-wiring.js` | Per request: the P17a facade over the P2 repository's **read projection** (`readOnlyRepository`: the 18 `read*` methods, frozen; no commit, settle, import or profile writer is reachable from a reader); the P17b film-state reader with the trusted storage-identity bridge (`resolveStorageKeys`: resolved, absent, conflict, retired, otherwise throw); the P17d computed diagnostics with the P5 planner from the seam, or an unavailable planner that throws `planner_providers_unavailable`; the selection context from the seam, or `selection_context_unavailable`; the P17c view read with the seam's recovery provider. |
| Reader globals | `PredictionFilmState`, `PredictionComputedDiagnostics`, `PredictionViewRead` (three lines of `PREDICTION_READER_GLOBALS`) | The consumers delivered in P17b/c/d already check `typeof … !== 'undefined'`, pin the route, run the legacy branch only when the pinned route IS `legacy`, and read the route again after. Defining the globals is the whole integration for them. |
| Scoped modules | `scopedPredictionReaders()` in `scripts/bundle-scope.mjs`, inserted by `build.mjs` after the Prediction auxiliaries | Model input, shadow backfill (for its pure helpers), reconciler (as `Rec` of the repository), repository, facade, film state, selection planner, computed diagnostics, view reader, wiring. |
| P17a consumers | `src/worker.js` `predictionReadOf(env)`; the internal Film aggregate route, `catalogFilmPage` readiness and `GET /api/enrichment/history` (`createFilmHistorySources(env,{predictionRead})`) | The factory is injected; the routed legacy branch is the old read. |
| Readiness | `src/film-readiness-composition.js` | The legacy prediction evidence (`beginPredictionEvidence`) is read only when the facade route is `legacy`; any other route or a route problem gives no legacy evidence. |
| Legacy whole-catalog readers | `legacyPredictionRoute(env,pin)` in `src/enrichment.js`: `derivedViewIndex` (view, catalog, moods, health, limbo index) and `predictionRecoveryOverlay` | Pinned before, re-read after. Not `legacy`: `prediction_legacy_route_closed`; moved: `prediction_view_route_moved`; unreadable: `prediction_route_unreadable`. The `ratingsOnly` index (letterboxd-facts, rated admission) reads no prediction fact and is not routed. |
| Pipeline status | `pipelineQueueRead(env,pinned)` in `src/enrichment.js`, used by `discoveryPipelineStatus` | The queue counts and the next hot ids come from one pinned operation; the old parallel read of the queue document (the one bypass the sweep found) is gone. |
| Latent defect fixed | `catalogAvailableRoute` (`src/worker.js`) | The Watchlist read is started before the view route is pinned; a refused route returned before awaiting it and left an unhandled rejection. It now has a handler; `others` still awaits and propagates it. |

## Proof

| Check | File | Result |
| --- | --- | --- |
| Bundle text: seam line and each reader global exactly once, factory defined once and called once, `__P17E_SEAM__` never in production text | `tests/prediction-p17e-bundle.mjs` §1, `tests/prediction-p17e-route-sweep.mjs` | pass |
| Dormant = unwired (the same bundle with the seam and global lines removed): Film history, aggregate, `readFilmState`, `queueStatus`, `derivedViewIndex`, footer answer the same facts with the same number of legacy statements, and the dormant bundle reads no `film_prediction_*` table. The one designed difference: the routed legacy history also fences on the route token (`legacy:dormant`, P17a), so its opaque `sources` digest differs | `tests/prediction-p17e-bundle.mjs` §2 | pass |
| Simulated `film_id` (test seam, real repository, real 0064 rows committed by the real P2 writer): history, aggregate and `readFilmState` read the 0064 tables and no legacy table or R2 object; the relational authority answers (rating 4, never the legacy 1); the aggregate's non-prediction sections (Personal facts, identity) equal the legacy route's | §3 | pass |
| Fail closed: unknown route, unreadable route, re-tokened route, moved route. No consumer falls back to the legacy authority (for `moved` the first pin is `legacy`, so its read is the pinned branch; the re-read refuses the answer); no prediction claim is returned | §4 | pass |
| Scenarios under `film_id`: Personal-only (ratings/watchlist, legacy pointer, no relational pointer) is typed `absent`, no phantom holder, Personal facts kept; prediction-only without a holder `present`; dual legacy holders `l5` and `tmdb_5` give one relational answer under every public key; redirect `film:old:5` answers `film:tmdb:5`; alias; unresolved `404`; identity conflict `409`, `readFilmState` `film_state_unknown`; prediction conflict typed with its reason, no current, lineage `history_route`; token = route token plus pointer digest, stable for the same rows | §5 | pass |
| The real P5 planner behind the seam (test providers in place of X1–X4): the queue and the footer prediction block are computed from the 0064 tables, no legacy read | §6 | pass |
| **No ordinary bypass.** Every GET read route (76, the ADR 0107 inventory) and every MCP read tool of the real bundle, in the D1 scenario and the canonical Film world, under `film_id`, an unknown and an unreadable route: no statement on a legacy prediction table, no R2 read of a legacy per-Film object, the queue mirror or the view index, and no effect beyond the dormant baseline. The dormant bundle does read the legacy authority for the queue and diagnostics routes (the sweep is not blind) | `tests/prediction-p17e-route-sweep.mjs` | pass; one bypass found and fixed (pipeline status read the queue document in parallel) |
| The old no-import assertions replaced by a reachability proof (never deleted): a module is named only by its pre-P17e readers and the two bundle entrances, no Worker entry imports it, it is scoped only by `scopedPredictionReaders`, the seam is `DORMANT_SEAM`, the readers get only the read projection, the wiring writes nothing | `tests/prediction-p17e-reachability.mjs`, used by `film-prediction-repository`, `-selection`, `-reconciler`, `-film-state`, `-computed-diagnostics` and `prediction-shadow-backfill` (bundled only as the repository's dependency) | pass |

### Legacy-only operator path

`GET /api/admin/prediction-recovery-intent/cohort?id=…` reads the receipt of an owner-confirmed recovery cohort by its id (`prediction_recovery_cohort`). It holds no Film prediction fact and stays on the old authority until P12; it is the only entry of the sweep's allowlist. The other legacy-only paths (identity observations, parity, recovery assessment, schema probes; inventory row 11) are diagnostics of the historical holders under ADR 0245 decision 1.3 and are not reached by an ordinary route under `film_id` (the sweep).

### Consumers whose `film_id` answer needs P11 or an open decision

Under the simulated `film_id` route these answer a **typed refusal or a typed `unknown`**, and read neither authority:

| Consumer | `film_id` answer before P11 | Missing piece |
| --- | --- | --- |
| `GET /api/enrichment/queue/status`, `/api/enrichment/status`, `/api/enrichment/pipeline/status`, MCP `enrichment_status`, `enrichment_queue`, `epg_pipeline_status` | `502 selection_context_unavailable` | the P11 selection context and X1–X4 planner providers (with them the computed answer is proven, §6) |
| `GET /api/enrichment/view`, `/api/enrichment/moods/diagnostics`, the view index of `/api/catalog/available` (scoped part delivered in P17c) | `502 prediction_legacy_route_closed` | the whole-catalog consumers of the [P17c part 2 inventory](air-919-p17c-part2-consumer-inventory-2026-12-12.md) (`/view` key set, moods aggregate, health `entries`) have no scoped equivalent yet; their `film_id` design is an open decision, not chosen silently here |
| Footer coverage, collection and new-unseen blocks | `200` with those blocks `unknown` and `degraded` `index`, `freshness`, `queue` | same; the prediction counters come from the computed reader once the providers exist |
| `GET /api/admin/limbo` (and the shared load of `/api/admin/identity-work`) | `503 storage_unavailable`; identity-work answers with its coverage `unavailable` | computed Limbo overlay needs the P11 planner providers |
| Admin recovery preview | refuses `recovery_film_id_route_not_ready` (P17b contract) | recovery writer on `film.id` |
| Film readiness prediction evidence | no legacy evidence (the readiness answer is `unknown` for that part) | the relational verdict is the P5 compatibility logic (P11) |

These are not visible today (the route is `legacy`). They are prerequisites of the P11 flip: flipping before they answer would turn visible footer, view, moods and Limbo answers into refusals.

## Profiles

Synthetic production-shaped fixtures of `scripts/footer-memory-profile.mjs` (new option `--route film_id`: the same bundle with the seam line replaced; Buffer replacement, so the bundle text adds nothing to the measured heap). Node 22, `--max-semi-space-size=1`, one isolate, frozen clock. `livePeakMB` is the deterministic live heap after a full GC at every read (`--expose-gc --phases`); `peakMB` is the 1 ms sampled heap and depends on GC timing. Warm is the second request in the same isolate. Recorded by `tests/prediction-p17e-profile.mjs` (non-functional).

`GET /api/enrichment/footer/status`:

| Candidates, route | Cold statements / rows / body bytes | Cold wall / CPU | Warm statements / rows / wall | Sampled peak | Live peak | Legacy prediction statements | Degraded |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 9,300, legacy | 226 / 69,376 / 3,030 | 778 / 1,145 ms | 222 / 69,360 / 657 ms | 80.4 MB | 62.6 MB | 31 | none |
| 9,300, `film_id` | 165 / 56,707 / 3,045 | 427 / 635 ms | 161 / 56,691 / 353 ms | 55.4 MB | 53.3 MB | 0 | index, freshness, queue |
| 21,000, legacy | 207 / 69,198 / 3,066 | 511 / 748 ms | 203 / 69,182 / 402 ms | 58.8 MB | 54.6 MB | 31 | catalog |
| 21,000, `film_id` | 127 / 39,343 / 3,055 | 287 / 381 ms | 123 / 39,327 / 217 ms | 84.0 MB | 39.2 MB | 0 | index, catalog, freshness, queue |

The legacy footer at 21,000 already degrades `catalog` (its existing catalog cap); that is today's behaviour, not a P17e change. The `film_id` footer is cheaper because its view-dependent blocks refuse (above); the figures are not a measurement of a future scoped footer. Serialization is the body size; both routes serialize about 3 KB.

70 MB owner Limbo pair (`/api/admin/limbo?limit=25&attention=now` then `/api/admin/identity-work?limit=25`, sequential, `--max-old-space-size=70`, 9,300 fixtures):

| Route | Statuses | Statements / rows | Body bytes | Wall | Sampled peak | Legacy prediction statements |
| --- | --- | --- | --- | --- | --- | --- |
| legacy (the bundle as built) | 200, 200 | 291 / 42,839 | 137,367 / 78,639 | 955 ms | 70.1 MB | 28 |
| `film_id` | 503, 200 | 62 / 1,557 | 31 / 1,528 | 155 ms | 53.5 MB | 0 |

Neither route runs out of memory under the 70 MB cap with the larger bundle (10.36 MB, was 9.93 MB). The nightly `owner-limbo-memory-production-size` scenario keeps its assertion.

## Visual QA

Local Worker (`npm run dev`, wrangler 4.86.0, local fixture store), headless Chromium, desktop 1280×800 and mobile 390×844. Checked: the main page with its film cards, the footer (Коллекция 3 фильма, Прогнозы 0/1 с актуальным прогнозом, Новые 4.0+, EPG, Автоматизация), a Film detail page opened from a card and scrolled. No horizontal overflow (0 px at both widths on both pages), no page or console error, no `/api` 5xx. The fixture store is small (14 objects, 25 rows): partial states with real catalog volume are not exercised. The bundle under test is the dormant one, so this is a regression check of the visible UI; the `film_id` states are covered by the bundle tests above, not rendered. No screenshots.

## P17a–d regressions

`tests/film-prediction-read-facade.mjs`, `film-prediction-film-state.mjs`, `film-prediction-film-state-callers.mjs`, `film-prediction-computed-diagnostics.mjs`, `film-prediction-repository.mjs`, `film-prediction-selection.mjs`, `film-prediction-reconciler.mjs`, `film-aggregate-prediction-route.mjs`, `film-history-prediction-route.mjs`, `catalog-film.mjs`, `catalog-available-scoped.mjs`, `film-aggregate-bundle.mjs`, `film-aggregate-bundle-scope.mjs` and `get-write-audit.mjs` pass on this tree, together with the full `npm run test:all`.

## Rollback

Before the marker exists, rollback is a code revert: the seam is one line and nothing persists a route.
