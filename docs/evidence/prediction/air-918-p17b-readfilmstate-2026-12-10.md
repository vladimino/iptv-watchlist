# AIR-918: D1-native Predictions P17b, addressed readFilmState and per-film consumers (offline evidence, 10 Dec 2026)

Level L0: repository files and a migrated sqlite D1 stand-in only. No production read or write, no schema apply, no marker, flag, Task or Access change, no model, TMDB or Discovery call. Runtime default unchanged: the Worker bundle does not contain the adapter, and every reader still reads the legacy authority. Scope: reader #2 of the [AIR-887 inventory](air-887-p17-reader-inventory-2026-12-09.md), node P17 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md). P17 is not complete: P17c (AIR-919), P17d (AIR-920) and P17e (AIR-921, real bundle wiring) remain.

## Delivered

| Item | File | Proof |
| --- | --- | --- |
| `readState(filmId)`, the bounded addressed state of one Film | `src/film-prediction-repository.js` | `tests/film-prediction-film-state.mjs` on the real 0064 chain: statement text and count are identical for a one-version and a six-version Film; no lineage, retry, reconciliation, legacy or queue table is read |
| `state(filmId)` on the facade (route read before and after) | `src/film-prediction-read-facade.js` | same test: moved, unreadable and invalid routes are typed `unknown`, never answered from the other branch |
| Typed per-Film adapter and the legacy-shape boundary | `src/film-prediction-film-state.js` | present / absent / conflict / redirected / unknown_film / unknown; bound versus independent current generation; one-way invalidation visible; exact binding (Film, version, generation id, hash, schema) with five injected disagreement cases; identity bridge only under `film_id` (absent, retired, conflict, unreadable, resolver missing); budget refusals propagate |
| Dormant seam in `readFilmState` / `readFilmStateCurrent` | `src/enrichment.js` | caller level through the real functions in a vm: global undefined or `legacy` route reads the old keys (`currentOnly` kept), `film_id` route performs zero `loadJSON` reads, unknown never falls back; real `predictionDiagnosticReadRecord` answers `recorded` / `unavailable` |
| Fail-closed guard for the one history reader | `src/enrichment.js` (submit writer, before the history read) | the addressed shape carries `historyOmitted:true`; the writer throws `prediction_history_unavailable` instead of rebuilding an empty history |

Mutants killed by the test: no hash binding, identity bridge called under the legacy route, no seam in `readFilmState`, unknown answered as absent.

## Caller inventory (file:line verified on this tree)

`src/enrichment.js` calls of `readFilmState` / `readFilmStateCurrent`: 789, 1175, 2958, 3749, 3965, 4098, 4183, 4323, 4464 (nine, asserted by the test); `src/prediction-diagnostics.js:52` (`predictionDiagnosticReadRecord`); `src/admin/prediction-recovery-intent.js:48` (`readFilmStateCurrent`). All read `.fingerprint` and `.predictions.current`. Only the submit writer at `src/enrichment.js:3788` reads `.predictions.history`.

## Boundaries and open items

* P6 owns that writer and the commit path: under the `film_id` route it is replaced by `commitVersion`, so the fail-closed guard only prevents silent data loss until then. P5 owns freshness and selection: the adapter reports facts and never judges currency. A `conflict` state is thrown at the legacy boundary; how the planner or runner treat a conflicting Film is P5/P6, the typed `state()` is the non-throwing API for them.
* Shared with AIR-919 (P17c): the facade gained one additive method (`state`) and the repository one additive read (`readState`); P17c should add its bulk view beside them without touching these.
* P17e wires the real bundle (`PredictionFilmState.readerFor`), the persisted marker seam and the integrated reachability tests; P11 flips the route.

Documentation impact: this record, the [reader inventory](air-887-p17-reader-inventory-2026-12-09.md), [film-prediction-repository reference](../../reference/data/film-prediction-repository.md). No Mermaid diagram changed (no runtime topology change: the adapter is dormant). UI: none, no API response changed.
