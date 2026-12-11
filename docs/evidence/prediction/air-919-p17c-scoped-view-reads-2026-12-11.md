# AIR-919 (P17c): scoped prediction view reads, part 1 (offline evidence, 11 Dec 2026)

Captured 10-11 Dec 2026 (UTC) on main `533c1c9`. Level L0: a migrated sqlite D1 stand-in with synthetic production-shaped rows. No production read or write, no schema apply, no marker, flag, Task or Access change, no model, TMDB or Discovery call, no R2. The runtime default is unchanged: the route stays `legacy`, the new seam (`PredictionViewRead`) is not defined in the Worker bundle, and every consumer serves the unchanged whole-index read (asserted byte for byte).

Scope of this delivery: node P17c of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), card AIR-919, **part 1**. P17c is **not** complete: see "Open" below. P17 is accepted only when AIR-918, AIR-919, AIR-920 and AIR-921 are all done.

## Delivered

| Item | File | Proof |
| --- | --- | --- |
| Field-narrow view read by `film.id`: typed prediction state and the **designated** current fingerprint, independently (fingerprint-only, pointer-only, conflict, redirect, unknown Film, explicit NULL designation, payload or content digest and identity mismatch, oversize); one batch of four statements per chunk; every text column bounded in the statement | `src/film-prediction-repository.js` (`readViewFacts`, `VIEW_STATEMENTS`, `VIEW_PAYLOAD_MAX_BYTES`, `VIEW_FEATURES_MAX_BYTES`) | `tests/film-prediction-view-facts.mjs`, including `EXPLAIN QUERY PLAN` of both view statements (primary-key searches, no scan of a prediction table), growth of per-Film history (41 occurrences cost the rows of one), oversize, corrupt designated content with an intact prediction |
| Facade method `viewFacts`: the `film_id` route only, route read before and after, no legacy branch | `src/film-prediction-read-facade.js` | same test: a `legacy` route answers `legacy_branch_unavailable`, a token that moves during the read is `route_moved` |
| Key bridge through the **existing** identity contract (`resolveFilmIdentityBatch`, pair veto) with the closing fence (`fenceFilmIdentity`), typed per key (`resolved` with `redirectedFrom`, proven-absent `unresolved`, `identity_conflict`, `unknown`), paging of the Films in the facade allowance under one route observation, and the pure entry layout of the legacy `overlayedItem` rule with hash, schema, prompt and invalidation taken from the verified rows | `src/prediction-view-reader.js` | `tests/prediction-view-reader.mjs`: entries equal `PredictionD1.derivedIndex` (the legacy oracle) on the real 0064 chain, including a Film whose stored body has no hash of its own (G3 `legacy_full_body` shape); two aliases of one Film, a redirected holder, contradictory spellings, conflicting and untrusted claims, an unreadable identity, pages with a route move, a claim that moves after the read |
| Worker seam `createPredictionViewRead({facadeFor,recoveryFor})`: `select` pins the route token, `read` remembers the identity read-sets, `recovery` supplies canonical recovery facts (typed `prediction_view_recovery_unproven` without a provider), `still` re-observes route and identity | `src/prediction-view-reader.js` | `tests/prediction-view-reader.mjs`, `tests/catalog-available-scoped.mjs`, `tests/catalog-film.mjs` section 5 |
| Currency over canonical recovery facts: the existing pure rule split as `predictionFreshnessWith(recovery,profile)`; `predictionFreshness(env,profile)` is the same rule over the legacy overlay, unchanged | `src/enrichment.js`, `src/worker.js` | `tests/catalog-available-scoped.mjs`: with an ACTIVE old recovery intent the old branch honours it, the new branch does not read it (counter 0) and answers from canonical facts; no canonical facts, typed 503 |
| `GET /api/catalog/available` at the scoped route: ratings-only index, a dry run (`collectCandidates`) that stops at the first gate needing a prediction, only those Films read, the real gates run once on the merged index, **closing checks after the whole composition** | `src/worker.js` (`catalogAvailableRoute`, `catalogAvailable`) | `tests/catalog-available-scoped.mjs` over the REAL reader and relational tables: response identical to the whole-index route (aliases, title suppression, ordering, mood facets) except the request clock; never-read Films; typed 503 for contested identity, failing identity read, contradicting spellings, corrupt content, a route that moves in the last phase and a claim that moves after the read |
| `GET /api/catalog/film/<id>` at the scoped route: its own two spellings only, closing checks after the composed page (Ratings overlay, aggregate, metadata); the aggregate path keeps the single authority | `src/worker.js` (`catalogFilmRoute`) | `tests/catalog-film.mjs` section 5 for five Films over the real reader |

## Measurements

Harnesses: `scripts/prediction-view-baseline.mjs` (legacy) and `scripts/prediction-view-scoped-measure.mjs` (scoped, 25 requested keys). `node --no-warnings --expose-gc`. Heap is sampled in the Node process every millisecond; it is **not** the 70 MB Worker isolate scenario.

Legacy whole-catalog read (`PredictionD1.derivedIndex`, [baseline record](air-919-p17c-legacy-baseline-2026-12-10.md)):

| Films | Statements | Rows returned | Output | Heap peak | Outcome |
| ---: | ---: | ---: | ---: | ---: | --- |
| 2,000 | 14 | 4,012 | 2.3 MB | 15.7 MB | ok |
| 10,000 | 68 | 20,012 | 11.4 MB | 32.4 MB | ok |
| 21,000 | 134 | 40,212 | n/a | 35.2 MB | `prediction_domain_budget` (hard cap 20,000 rows per table) |

Scoped read (reader level) over the relational catalog, identity through the existing resolver, `scripts/prediction-view-scoped-measure.mjs`:

| Films in the catalog | Keys read | Statements | Rows returned | Output | Outcome |
| ---: | ---: | ---: | ---: | ---: | --- |
| 2,000 | 25 | 12 | 86 | 30 KB | 25 present |
| 21,000 | 25 | 12 | 86 | 30 KB | 25 present (the legacy read refuses at this size) |
| 21,000 | 2,100 (> the facade allowance of 2,000, two pages) | 535 | 6,794 | 2.5 MB | 2,100 present |

Heap above start is below the 1 ms sampling resolution in all three. **These are narrow measurements** (reader level: identity, route and view facts): they exclude the ratings-only index, the programme and catalog documents, the metadata read and the JSON serialization of the response, which are unchanged by this card. A whole-endpoint measurement of the candidate set is a next-part item (see Open).

**Material finding for the Controller.** The cost of the existing identity contract is not constant: about **0.25 statements per key** (535 statements for 2,100 keys, of which 44 are the view batches), because `resolveFilmIdentityBatch` captures at most 16 Films per round and each round is one statement. A candidate set of several thousand Films therefore costs hundreds of statements per request, against 134 for the whole legacy read of 21,000 rows (which refuses above 20,000 rows per table). This is the price of reusing the one identity authority instead of a second resolver. It is a measured trade-off, not a silent decision: options are (a) accept it, (b) a batch-oriented reader added to the shared identity contract by its owner, (c) reduce the candidate set before identity (already the case: only the gate survivors are read). No second resolver is introduced here.

## Decisions taken (engineering, recorded for the Controller)

1. **No inferred current generation (review of PR 1454, P1.2).** The first version of this delivery chose the latest occurrence for a Film without a pointer; the independent review rightly rejected it: ADR 0245 decision 2 makes the pointer the designation of the current usable generation and historical occurrences are evidence. The branch now reads only the designated generation; no pointer or an explicit NULL is `undesignated` (withheld, never `absent`), no occurrence at all is `none`. **Reported gap for G1/G5/P11:** the legacy index served the fingerprint of a Film with a fingerprint and no prediction; this branch cannot until a designation exists.
2. **Candidate universe for `catalogAvailable`**: decided by the response's own gates, not by a copy of them, through a dry run of the same function. A film whose gate outcome depends on its prediction (freshness) is therefore never cut before that gate, and the final page is never cut by a prediction ranking first (the response has no prediction ranking or top-N).
3. **`display` equals the verified payload.** The legacy `display_json` is the whole current prediction record; the relational branch serves the payload of the pointed version. The parity fixtures seed the same record for both. Where the P8 importer stores a legacy display with fields a payload does not carry, the scoped entry would differ; this is not yet proven against real imported rows and is listed as open.
4. **Currency without a legacy authority (P1.1).** The scoped route never calls `predictionRecoveryOverlay`; it applies the same pure rule over canonical recovery facts supplied by the seam, and answers typed unavailable until a provider exists (coordination with AIR-918's compatibility-only boundary and P5; no independent algorithm).

## Open (P17c is not closed by this delivery)

- `GET /api/enrichment/view`, `footerViewIndex` (footer), `src/admin/health.js` (view part), `src/admin/limbo.js` and `moods/diagnostics` still use the whole-index read. `/api/enrichment/view` returns the whole catalog by contract, keyed by **legacy storage keys**; a `film.id` traversal has to present one legacy key per Film, and the legacy rows kept whichever key each prediction was written under (a Letterboxd id or `tmdb_<n>`). Which key is presented is a product-visible identity question, escalated to the Coordinator rather than chosen silently.
- Measured heap and statements of those consumers, the 70 MB scenario `owner-limbo-memory-production-size` for the traversal consumers, and the old-route regression of the whole-index path.
- A check of the display-versus-payload assumption (decision 3) against real P8 import output.
- The canonical recovery-facts provider (`recoveryFor`) is not defined yet, so the scoped routes answer `prediction_view_recovery_unproven` in any real wiring until AIR-918/AIR-921 supply it.
- A whole-endpoint measurement with a candidate set above 2,000 (Ratings overlay, metadata, serialization, cold and warm) and the rendered UI parity of the new route before AIR-919 acceptance; no UI file changes here.
- Real Worker integration and its integrated rendered QA: AIR-921.

UI: no UI file changed; the Finds, Similar and film page responses are byte-identical on the default route (asserted), so no rendered UI check applies to this part. Mermaid: no diagram changed.

Documentation impact: this record, `docs/reference/data/film-prediction-repository.md`, `docs/reference/api/catalog.md`, `docs/evidence/prediction/air-887-p17-reader-inventory-2026-12-09.md`, the legacy baseline record.
