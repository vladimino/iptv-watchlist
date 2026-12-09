# AIR-887: D1-native Predictions P17, read facade and ordinary-reader inventory (offline evidence, 9 Dec 2026)

Captured 9 Dec 2026 (UTC). Level L0: repository files and a migrated sqlite D1 stand-in only. No production read or write, no schema apply, no marker, flag, Task or Access change, no model, TMDB or Discovery call. The runtime default is unchanged: every reader still reads the legacy authority.

Scope: node P17 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (sections 1, 3, 11 to 12 and 14 to 16), card [AIR-887](https://trello.com/c/GP460Atl). **This record is a work-in-progress inventory, not a completion claim**: the card acceptance (every ordinary reader migrated, fixtures across marker states, exact parity) is not met yet; the table says which reader is delivered, which is deferred and why.

## Delivered so far

| Item | File | Proof |
| --- | --- | --- |
| Read facade by `film.id` with authority routing: typed per-Film `present`, `conflict`, `absent`, `redirected`, `unknown_film`, `unknown`; route read before and after the branch read; a moved, unreadable or invalid route is `unknown`, never a fallback or a mixed answer; the relational branch is the P2 repository, injected | `src/film-prediction-read-facade.js` | `tests/film-prediction-read-facade.mjs` |
| `film_id` branch of the Film aggregate predictions section behind an injected `predictionRead(db)` factory: by `film.id`, no alias, no ratings coverage in the section, statements charged to the request budget, after-read compares the typed answer and route token; the default and route `legacy` serve the unchanged section at the unchanged cost | `src/film-aggregate.js` (`predictionsSectionByFilmId`, `readSections`) | `tests/film-aggregate-prediction-route.mjs` (a mutant without the branch fails it); `film-aggregate`, `-bundle`, `-bundle-scope`, `-route-audit` unchanged and green |

The route is injected. The marker that P11 flips does not exist in the schema yet; this card defines none, reserves no migration number, and the default route reader always answers `legacy`. The P2 repository is not scoped into the Worker bundle: wiring it in is an activation step (see deferred row 1) and would change the P2 and 0064 inertness tests and the heap margin of the 70 MB scenario `owner-limbo-memory-production-size`.

## Inventory (line numbers verified against the tree of this commit; a static read, not every function body traced)

Key: **L** = keyed by the legacy storage id (Letterboxd id or `tmdb_<n>`), **F** = by `film.id`. "Routed" = reaches the old authority through `PredictionD1.routeRead` or `readPredictionAuthority`.

| # | Reader | Reads | Callers | Key | Routed | P17 disposition |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `predictionsSection` `src/film-aggregate.js:412` | `prediction_pointer` rows of the authorized storage ids plus the marker | `readSections`, the internal film aggregate route `src/worker.js:2956` | L (aliases) | marker mode/generation inside the statement | **Migrated**: `film_id` branch (`predictionsSectionByFilmId`, line 440) behind the injected facade |
| 2 | `readFilmState` / `readFilmStateCurrent` `src/enrichment.js:414` | `loadJSON(<film key>/fingerprint.json, predictions.json)`; `loadJSON` `src/worker.js:29` calls `PredictionD1.routeRead` at line 77 | freshness and queue code in `src/enrichment.js`, `src/prediction-diagnostics.js`, `src/admin/prediction-recovery-intent.js` (writers and planner share it) | L | yes | **Deferred**: returns legacy document shapes shared with writers; needs a document-shape adapter over the facade and the planner (P5/P6) as co-consumers |
| 3 | `derivedIndex` `src/prediction-d1.js:1109`, `derivedViewIndex` `src/worker.js:18` | `prediction_pointer` and `prediction_fingerprint` rows for the whole catalog, built into the view index | `GET /api/enrichment/view` (`src/enrichment.js:4437`), `GET /api/catalog/available` (`src/worker.js:878`), Finds, Similar, `footerStatus` (`src/enrichment.js:2599`), `src/admin/health.js:114`, `src/admin/limbo.js` | L | d1 only (throws otherwise) | **Deferred, heavy**: a whole-catalog derivation, not a keyed read; needs its own memory evidence (the 70 MB production-size scenario) and the computed-facts design of P5 |
| 4 | `createFilmHistorySources` `src/film-history-sources.js:102` | D1 pointer, lineage and profile rows under d1; the R2 `predictions.json` per film under r2 | `film-history-aggregate`, `GET /api/enrichment/history` (`src/enrichment.js:4662`, `4675`) | L | yes (`readPredictionAuthority`, line 14; explicit r2/d1 branch) | **Deferred**: byte ceilings and tokens over R2 body heads; in the relational branch the body is `payload_json` in D1, so tokens and ceilings are redefined |
| 5 | `loadPredictionDiagnosticSnapshot` `src/prediction-diagnostics.js:129`, `loadPredictionQueueSnapshot` `:169`, `predictionHotParity` `:477` | queue document, profile, per-film state via #2 | MCP `prediction_queue_overview`, `prediction_film_diagnostics`, `prediction_pending`, `prediction_hot_parity` (`src/mcp.js:12`, `:40`) | L / queue | yes | **Deferred**: depends on #2 and on the queue document, which P12 retires |
| 6 | `queueStatus` `src/enrichment.js:1937`, `enrichmentStatus` `:4346`, `footerStatus` `:2599` | queue, profile, lease, latest run | `/api/enrichment/queue/status`, `/api/enrichment/status`, footer, MCP `enrichment_status`, `enrichment_queue` | queue | yes | **Deferred to P12**: the queue document retires; counts become computed facts |
| 7 | `predictionFacts` `src/monitor.js:28` | queue, latest run, lease | `Monitor.status`, `/api/monitor/status` | queue | yes | **Deferred to P12** |
| 8 | admin health `src/admin/health.js` (`routeRead` at line 116, `derivedViewIndex` at 114) | view index, profile, queue | `GET /api/admin/health` | queue / L | yes | **Deferred to P12** |
| 9 | admin limbo `src/admin/limbo.js:92` | R2 mirror `enrichment/prediction-queue.json` (written best-effort by `mirror()` on every commit, so it may lag, it is not frozen) | `GET /api/admin/limbo` | queue | **no** (R2 object) | **Known mirror reader, retired by P12** (ADR 0245 decision 12). A tried fix that routed the queue through `routeRead` was reverted: under the D1 authority it decodes the whole queue document and exceeded the 70 MB heap of `owner-limbo-memory-production-size` (it passes on `origin/main`; the revert passes) |
| 10 | `beginPredictionEvidence` `src/film-readiness-reader.js:78` | marker, active profile, fingerprint and pointer rows, genres | `film-readiness-composition`, `film-readiness-binding` (dormant: no route, no consumer until activation) | L (aliases) | yes | **Dormant, no live consumer**: its relational verdict is the compatibility logic of P5, not a source switch |
| 11 | `readPredictionIdentityObservations` `src/prediction-identity-reader.js:146`, `src/film-dimension-parity.js:58`, `src/admin/prediction-recovery.js:53`, `src/prediction-recovery-intent.js` overlay, `src/d1-enrichment.js` schema probe | the marker and legacy rows for identity, parity, recovery and projection diagnostics | diagnostics and operator paths | L | yes | **Diagnostics of the legacy authority**: ADR 0245 decision 1.3 keeps historical-holder reads for diagnostics and reconciliation; not ordinary readers |
| 12 | `public/app.js`, `public/admin-limbo.js` | API JSON only | UI | n/a | n/a | No storage access |

### Not yet traced (stated, not assumed)

`src/prediction-coverage-reader.js` (S2c, used by `prediction-commit-fence`), how Finds and Similar join the view index beyond `src/worker.js:889`, `src/letterboxd-facts.js:141` (view index consumer) and `src/film-detail-route.js` (no direct Predictions read found). Each needs a read before the inventory can be called exhaustive.

## Findings worth keeping

1. **Routing through `routeRead` is not free.** It loads the queue as one whole document. A reader that moves onto it from an R2 read of the same document adds a whole-document decode, the AIR-748 incident class, and can exceed a production-size heap. Readers of the queue belong to P12, not to a routing change.
2. **The facade must not be wired into the Worker bundle by the way.** The bundle is a hand-scoped concatenation (`scopedFilmAggregate()`), the P2 and 0064 tests assert no runtime file names the repository or its tables, and the 70 MB scenario has almost no margin. Wiring is an explicit activation step with its own evidence.
3. **Independence from ratings.** The `film_id` aggregate section carries no `coverage`, so a ratings movement (which degrades only coverage-carrying sections) cannot touch it (ADR 0245 decision 12, retirement of the `predictionsSection` coupling).

## Open before the card can close

Rows 2 to 8 migrated or explicitly re-scoped by the Coordinator, the untraced readers above, fixtures across marker states for each migrated reader, current/lineage/generation parity against the legacy answer, and documentation updates in the Predictions reference and architecture pages. Documentation impact so far: this record and `docs/reference/data/film-prediction-repository.md` (the facade is its first consumer). No Mermaid diagram changed.
