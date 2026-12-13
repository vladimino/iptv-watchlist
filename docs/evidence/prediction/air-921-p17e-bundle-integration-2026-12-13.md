# AIR-921: D1-native Predictions P17e, inert reader integration in the real Worker bundle (offline evidence, 13 Dec 2026)

Captured 13 Dec 2026 (UTC) on a branch from `main` `a40745af`, refreshed from `main` `189ed2d4` for the review fixes. Level L0: repository files, the built Worker bundle and migrated sqlite D1 stand-ins with synthetic rows. No production read or write, no schema number, no marker, flag, Task or Access change, no model, TMDB or Discovery call. The runtime default is unchanged: the bundle's one route seam answers `legacy`, and the legacy route answers what the pre-P17e bundle answers.

Scope: node P17e of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), card [AIR-921](https://trello.com/c/q4zkqt7e). It integrates the dormant deliveries of P17a ([PR #1421](https://github.com/vladimino/iptv-watchlist/pull/1421), [evidence](air-887-p17-reader-inventory-2026-12-09.md)), P17b ([PR #1439](https://github.com/vladimino/iptv-watchlist/pull/1439), [evidence](air-918-p17b-readfilmstate-2026-12-10.md)), P17c part 1 ([PR #1454](https://github.com/vladimino/iptv-watchlist/pull/1454), [evidence](air-919-p17c-scoped-view-reads-2026-12-11.md), [part 2 inventory](air-919-p17c-part2-consumer-inventory-2026-12-12.md)) and P17d ([PR #1478](https://github.com/vladimino/iptv-watchlist/pull/1478), [evidence](air-920-p17d-computed-diagnostics-2026-12-12.md)). Out of scope and untouched: P6 writer wiring, the P11 marker and flip, the P11 X1–X4 planner providers, P12 retirement.

## What is wired

| Piece | Where | Behaviour |
| --- | --- | --- |
| The ONE route seam | `scripts/bundle-scope.mjs` `PREDICTION_WIRING_LINE`: `const PredictionWiring=FilmPredictionWiring.createPredictionWiring(FilmPredictionWiring.DORMANT_SEAM);` | `DORMANT_SEAM.route()` answers `{route:'legacy',token:'dormant'}` and reads nothing. No planner, no selection context, no recovery provider. The line is in the bundle exactly once; P11 replaces it with the persisted marker seam. |
| Wiring module | `src/film-prediction-wiring.js` | Per request: the P17a facade over the P2 repository's **read projection** (`readOnlyRepository`: the 18 `read*` methods, frozen; no commit, settle, import or profile writer is reachable from a reader); the P17b film-state reader with the trusted storage-identity bridge (`resolveStorageKeys`: resolved, absent, conflict, retired, otherwise throw); the P17d computed diagnostics with the P5 planner from the seam, or an unavailable planner that throws `planner_providers_unavailable`; the selection context from the seam, or `selection_context_unavailable`; the P17c view read with the seam's recovery provider. |
| Reader globals | `PredictionFilmState`, `PredictionComputedDiagnostics`, `PredictionViewRead` (three lines of `PREDICTION_READER_GLOBALS`) | The consumers delivered in P17b/c/d already check `typeof … !== 'undefined'`, pin the route, run the legacy branch only when the pinned route IS `legacy`, and read the route again after. Defining the globals is the whole integration for them. |
| Scoped modules | `scopedPredictionReaders()` in `scripts/bundle-scope.mjs`, inserted by `build.mjs` after the Prediction auxiliaries | Model input, shadow backfill (for its pure helpers), reconciler (as `Rec` of the repository), repository, facade, film state, selection planner, computed diagnostics, view reader, wiring. |
| P17a consumers | `src/worker.js` `predictionReadOf(env)`; the internal Film aggregate route, `catalogFilmPage` readiness and `GET /api/enrichment/history` (`createFilmHistorySources(env,{predictionRead})`) | The factory is injected; the routed legacy branch is the old read. |
| Readiness | `src/film-readiness-composition.js`, `PredictionWiring.readinessVerdictFor` | One route pin before the evidence and one after it fence the WHOLE evidence operation; a moved or re-tokened route at any point, or an unreadable closing pin, drops the evidence. `legacy`: the legacy capture as before. `film_id`: the canonical Film's designated relational fingerprint (one read by `film.id`, covering every authorized spelling), the P5 planner's `inspect` verdict under the seam's selection context (`compatible` only for proven no-work, `incompatible` for a proven refresh, otherwise `unknown`), and the coverage of the canonical recovery provider (`complete` only when canonical, ready and not denying the Film). A healthy relational Film reaches P6. |
| Whole-catalog readers | `src/enrichment.js` (`canonicalEnrichmentView`, `canonicalFooterIndex`, `moodDiagnosticsRead`), `src/admin/health.js` | `legacy`: `legacyPredictionRoute` pins the old index as before. `film_id`: `PredictionViewRead.select` scopes the read; `/view` reads the Personal keys plus `readViewPage` candidate keys and joins Personal facts (no phantom holder, conflicts not served); the footer reads the canonical identity ids, Personal keys and catalog TMDB keys; moods fold `readMoodPage` pages; health reads its record ids plus `readPopulation`. Freshness comes from the canonical recovery provider; `still()` closes identity, recovery and route before the answer. No cap on the key set. |
| Pipeline status | `pipelineQueueRead(env,pinned)` and `queueCount` in `src/discovery.js` / `src/enrichment.js` | The queue counts and the next hot ids come from one pinned operation; the old parallel read of the queue document (the one bypass the sweep found) is gone. A computed count that is unknown stays `null` (typed unknown), never `0`. |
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

### `film_id` answers with and without the P11 inputs

With synthetic P11 inputs (X1 admission relation for the real P5 planner, a selection context, a canonical recovery provider) the bundle tests prove positive `film_id` answers from the 0064 tables, with no legacy statement or R2 object, for: pipeline status (populated `nextHotPredictions` and counts, unknown counts `null`), moods (success, unverified conflict, moved route refused), `/view` (Personal-only, dual holder, prediction-only, no-holder orphan not listed, conflict not served, re-token and missing recovery refused), the full footer (coverage from relational currency, the same collection as legacy, re-token degrades `index`), admin health (`200`, canonical population, re-token `503`) and readiness (P6 for a healthy Film, P5 `false` for a refresh, `unknown` for an unclassified verdict, a recovery denial, a recovery that is not ready, a missing verdict or context and a re-token). `tests/prediction-p17e-bundle.mjs`, `tests/film-aggregate.mjs` (fence points).

Without those inputs the planner-backed consumers answer a typed refusal (`502 selection_context_unavailable`, Limbo `503 storage_unavailable`, `/view` `503` with `prediction_view_recovery_unproven`, footer blocks `degraded`) and read neither authority. The admin recovery preview keeps refusing `recovery_film_id_route_not_ready` (P17b contract).

### Open P11 prerequisites found by the profiles

The `film_id` readers are correct at production size but not yet cutover-ready:

- **D1 query limit.** D1 allows 1,000 queries per Worker invocation on Workers Paid ([limits](https://developers.cloudflare.com/d1/platform/limits/); a `db.batch()` counts as one). The `film_id` footer at ~21,000 candidates issues ~5,000 queries and the `film_id` Limbo pair ~11,000, against 236 and 281 on legacy. Most are per-key identity resolution and per-Film historical spelling proofs (`spellingProof`, the film-state `proveSpelling`), each its own query, re-proving keys the view read has already resolved to `film.id`.
- **Memory and latency.** The `film_id` Limbo pair needs ~93 MB live heap and does not fit the 70 MB owner scenario; its Limbo body is ~772 KB against ~137 KB. Admin health takes ~13.7 s against ~0.4 s on the same fixtures.
- **Bounds that are not P17e's.** Above 20,000 Discovery rows the catalog read (`READ_CAP`) and the canonical title read (`TITLE_READ_MAX_FILMS`) bound the footer on both routes equally.

The fix is a batched identity and spelling proof (prove each distinct spelling once per request inside the identity batch, re-use proven `film.id`). That is a material design change of the shared identity read path, so it is raised to the owner as a brief before P11, not done silently here. Flipping the marker before it lands would make the footer, health and Limbo fail in production.

## Profiles

Synthetic production-shaped fixtures of `scripts/footer-memory-profile.mjs`, built with `RELATIONAL=1`: the same current predictions exist on both authorities, the relational rows committed through the real P2 writer. `--route film_id` replaces the seam line with a test seam carrying synthetic P11 inputs (X1 admission relation, selection context, canonical recovery provider). Node 22, `--max-semi-space-size=1`, one isolate, frozen clock. `livePeakMB` is the live heap after a full GC at every read (`--expose-gc --phases`); the sampled peak depends on GC timing. Warm is the second request in the same isolate. Queries counts every statement; invocations counts as D1's per-invocation limit does (a batch = one). Footer candidates = Discovery rows + 1,100 Watchlist films + 1,500 Personal lids. Recorded by `tests/prediction-p17e-profile.mjs` (non-functional, passing on this tree).

`GET /api/enrichment/footer/status`, every block computed (no `degraded`) on both routes:

| Discovery rows (candidates), route | Cold queries / invocations / rows / body bytes | Cold wall / CPU | Warm queries / wall | Sampled peak | Live peak | Legacy prediction statements | Coverage confirmed / current |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 9,300 (~11,000), legacy | 226 / 200 / 69,377 / 3,030 | 759 / 1,146 ms | 222 / 656 ms | 79.1 MB | 63.1 MB | 31 | 9,800 / 4,061 |
| 9,300 (~11,000), `film_id` | 3,992 / 3,826 / 88,260 / 2,984 | 4,200 / 5,141 ms | 3,988 / 4,013 ms | 83.4 MB | 73.5 MB | 0 | 9,800 / 4,051 |
| 18,800 (~21,000), legacy | 262 / 236 / 83,030 / 3,036 | 1,002 / 1,484 ms | 258 / 892 ms | 74.1 MB | 63.7 MB | 31 | 19,206 / 4,061 |
| 18,800 (~21,000), `film_id` | 5,222 / 5,032 / 106,367 / 2,990 | 5,105 / 6,185 ms | 5,218 / 4,896 ms | 83.7 MB | 76.8 MB | 0 | 19,206 / 4,051 |

The collection block is identical on both routes. The 10 fewer current predictions under `film_id` are fixture Films whose TMDB claim conflicts, which the relational authority does not serve. `newUnseen` differs because the relational seed rounds ratings to half steps. With 21,000 Discovery rows both routes answer `200` with only `catalog` degraded (the existing Discovery `READ_CAP`). The `film_id` query counts exceed D1's limit (open P11 prerequisite above).

Owner Limbo pair (`/api/admin/limbo?limit=25&attention=now` then `/api/admin/identity-work?limit=25`, sequential, 9,300 fixtures):

| Route, heap cap | Statuses | Queries / invocations / rows | Body bytes | Wall | Sampled peak | Legacy prediction statements |
| --- | --- | --- | --- | --- | --- | --- |
| legacy, 70 MB | 200, 200 | 291 / 281 / 42,839 | 137,367 / 78,639 | 923 ms | 70.6 MB | 28 |
| `film_id`, 128 MB | 200, 200 | 11,195 / 11,195 / 92,046 | 772,416 / 78,781 | 28.2 s | 82.5 MB | 0 |

`film_id` runs out of memory at 70 MB (live peak ~93 MB measured separately with `--phases`); open P11 prerequisite above. The nightly `owner-limbo-memory-production-size` scenario (legacy) keeps its assertion.

## Visual QA

Both route states rendered by the built bundle over the 18,800-row production-size fixtures (~21,000 candidates), served by a local Node harness around `scripts/footer-memory-profile.mjs` (legacy = the bundle as built, `film_id` = the test seam with synthetic P11 inputs). Headless Chromium at 1280×800 and 390×844. Checked: the main page (581 film cards), the footer scrolled into view and hovered, a film card opened (in-page detail) and scrolled. Results, at both widths on both routes: no horizontal overflow (0 px), no page or console error, no `/api` 5xx. Footer legacy: «Коллекция 19 281 фильм · Прогнозы 4 061/19 206 с актуальным прогнозом · 21,1% · Новые 4.0+ 127 · 4.5+: 120»; `film_id`: «Прогнозы 4 051/19 206 · 21,1% · Новые 4.0+ 307 · 4.5+: 116», the same layout. The same harness answered `200` on `/api/enrichment/view` (4.6 MB legacy, 0.9 s / `film_id` 3.7 s), `/moods/diagnostics`, `/api/catalog/available` and `/api/admin/health` (0.36 s / 13.7 s) on both routes. No screenshots.

## P17a–d regressions

`tests/film-prediction-read-facade.mjs`, `film-prediction-film-state.mjs`, `film-prediction-film-state-callers.mjs`, `film-prediction-computed-diagnostics.mjs`, `film-prediction-repository.mjs`, `film-prediction-selection.mjs`, `film-prediction-reconciler.mjs`, `film-aggregate-prediction-route.mjs`, `film-history-prediction-route.mjs`, `catalog-film.mjs`, `catalog-available-scoped.mjs`, `film-aggregate-bundle.mjs`, `film-aggregate-bundle-scope.mjs` and `get-write-audit.mjs` pass on this tree, together with the full `npm run test:all`.

## Rollback

Before the marker exists, rollback is a code revert: the seam is one line and nothing persists a route.
