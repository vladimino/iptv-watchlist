# AIR-919 (P17c): scoped prediction view reads, part 1 (offline evidence, 11 Dec 2026)

Captured 10-11 Dec 2026 (UTC) on main `533c1c9`. Level L0: a migrated sqlite D1 stand-in with synthetic production-shaped rows. No production read or write, no schema apply, no marker, flag, Task or Access change, no model, TMDB or Discovery call, no R2. The runtime default is unchanged: the route stays `legacy`, the new seam (`PredictionViewRead`) is not defined in the Worker bundle, and every consumer serves the unchanged whole-index read (asserted byte for byte).

Scope of this delivery: node P17c of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), card AIR-919, **part 1**. P17c is **not** complete: see "Open" below. P17 is accepted only when AIR-918, AIR-919, AIR-920 and AIR-921 are all done.

## Delivered

| Item | File | Proof |
| --- | --- | --- |
| Field-narrow view read by `film.id`: typed prediction state, verified payload and the current fingerprint, independently (fingerprint-only, pointer-only, conflict, redirect, unknown Film, payload or content digest mismatch); one batch of four statements per chunk | `src/film-prediction-repository.js` (`readViewFacts`, `VIEW_STATEMENTS`) | `tests/film-prediction-view-facts.mjs`, including `EXPLAIN QUERY PLAN` of both view statements (primary-key searches, no scan of a prediction table) |
| Facade method `viewFacts`: the `film_id` route only, route read before and after, no legacy branch | `src/film-prediction-read-facade.js` | same test: a `legacy` route answers `legacy_branch_unavailable`, a token that moves during the read is `route_moved` |
| Key bridge legacy key to `film.id` (trusted, non-conflicting `film_external_id` claim; `conflict` and `unresolved` are typed, never read or guessed) and the pure entry layout of the legacy `overlayedItem` rule | `src/prediction-view-reader.js` | `tests/prediction-view-reader.mjs`: the entries of a scoped read equal `PredictionD1.derivedIndex` (the legacy oracle) for the same keys on the real 0064 chain; cost follows the scope; one Film by two keys is read once; the claim lookup is indexed |
| Worker seam `createPredictionViewRead` (`select` pins the route token, `read` refuses a moved token, `still` re-reads the route after the answer was composed) | `src/prediction-view-reader.js` | `tests/catalog-available-scoped.mjs`, `tests/catalog-film.mjs` section 5 |
| `GET /api/catalog/available` at the scoped route: ratings-only index, a dry run (`collectCandidates`) that stops at the first gate needing a prediction, only those keys read, the real gates run once on the merged index | `src/worker.js` (`catalogAvailableRoute`, `catalogAvailable`) | `tests/catalog-available-scoped.mjs`: response identical to the whole-index route on the same world except the request clock; watchlist, no-show, rated, unverified and out-of-window films are never read; an unproven key and a moved route are a typed 503; legacy and an absent seam are unchanged. `tests/catalog-available.mjs`, `catalog-available-user-facts.mjs` and `canonical-catalog-metadata.mjs` unchanged and green |
| `GET /api/catalog/film/<id>` at the scoped route: its own two spellings only | `src/worker.js` (`catalogFilmRoute`) | `tests/catalog-film.mjs` section 5 for five Films: identical page, only the page's own spellings read |

## Measurements

Harnesses: `scripts/prediction-view-baseline.mjs` (legacy) and `scripts/prediction-view-scoped-measure.mjs` (scoped, 25 requested keys). `node --no-warnings --expose-gc`. Heap is sampled in the Node process every millisecond; it is **not** the 70 MB Worker isolate scenario.

Legacy whole-catalog read (`PredictionD1.derivedIndex`, [baseline record](air-919-p17c-legacy-baseline-2026-12-10.md)):

| Films | Statements | Rows returned | Output | Heap peak | Outcome |
| ---: | ---: | ---: | ---: | ---: | --- |
| 2,000 | 14 | 4,012 | 2.3 MB | 15.7 MB | ok |
| 10,000 | 68 | 20,012 | 11.4 MB | 32.4 MB | ok |
| 21,000 | 134 | 40,212 | n/a | 35.2 MB | `prediction_domain_budget` (hard cap 20,000 rows per table) |

Scoped read of 25 keys over the relational catalog:

| Films in the catalog | Statements | Rows returned | Output | Heap peak above start | Outcome |
| ---: | ---: | ---: | ---: | ---: | --- |
| 200 | 5 | 100 | 30 KB | below the 1 ms sampling resolution | 25 present |
| 2,000 | 5 | 100 | 30 KB | same | 25 present |
| 10,000 | 5 | 100 | 30 KB | same | 25 present |
| 21,000 | 5 | 100 | 30 KB | same | 25 present (the legacy read refuses at this size) |

The scoped cost is a function of the requested keys (one claim statement per scheme plus one view batch of four), not of the catalog, and it has no row cap to inherit. It is a lower bound for a whole request: it excludes the ratings-only index, the programme and catalog documents, the metadata read and the JSON serialization of the response, which are unchanged by this card.

## Decisions taken (engineering, recorded for the Controller)

1. **Current fingerprint of a Film without a pointer** is the latest generation occurrence (`generated_at` descending, an import without a stamp last, then `generation_event_id` descending). The legacy view kept one current fingerprint row per Film (a fingerprint with no prediction is common), and the relational model gives such a Film no pointer, so the choice has to be computed; this rule reproduces the legacy meaning. It is asserted by `tests/film-prediction-view-facts.mjs` and documented in `docs/reference/data/film-prediction-repository.md`.
2. **Candidate universe for `catalogAvailable`**: decided by the response's own gates, not by a copy of them, through a dry run of the same function. A film whose gate outcome depends on its prediction (freshness) is therefore never cut before that gate, and the final page is never cut by a prediction ranking first (the response has no prediction ranking or top-N).
3. **`display` equals the verified payload.** The legacy `display_json` is the whole current prediction record; the relational branch serves the payload of the pointed version. The parity fixtures seed the same record for both. Where the P8 importer stores a legacy display with fields a payload does not carry, the scoped entry would differ; this is not yet proven against real imported rows and is listed as open.

## Open (P17c is not closed by this delivery)

- `GET /api/enrichment/view`, `footerViewIndex` (footer), `src/admin/health.js` (view part), `src/admin/limbo.js` and `moods/diagnostics` still use the whole-index read. `/api/enrichment/view` returns the whole catalog by contract, keyed by **legacy storage keys**; a `film.id` traversal has to present one legacy key per Film, and the legacy rows kept whichever key each prediction was written under (a Letterboxd id or `tmdb_<n>`). Which key is presented is a product-visible identity question, escalated to the Coordinator rather than chosen silently.
- Measured heap and statements of those consumers, the 70 MB scenario `owner-limbo-memory-production-size` for the traversal consumers, and the old-route regression of the whole-index path.
- A check of the display-versus-payload assumption (decision 3) against real P8 import output.
- Real Worker integration and its integrated rendered QA: AIR-921.

UI: no UI file changed; the Finds, Similar and film page responses are byte-identical on the default route (asserted), so no rendered UI check applies to this part. Mermaid: no diagram changed.

Documentation impact: this record, `docs/reference/data/film-prediction-repository.md`, `docs/reference/api/catalog.md`, `docs/evidence/prediction/air-887-p17-reader-inventory-2026-12-09.md`, the legacy baseline record.
