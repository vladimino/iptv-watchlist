# AIR-919 (P17c) part 2: whole-candidate consumers, inventory and measured alternatives (12 Dec 2026)

Status: **L0 offline analysis and measurement, no runtime change.** Route stays `legacy`, nothing is wired into the Worker bundle (AIR-921), no production operation, schema, flag, Task or write. This record is the "inventory first" step the Coordinator required before `/api/enrichment/view`, and the concrete measured alternatives for the consumers whose semantics are a whole catalog. Code of part 1 (`readViewEntries`, the P17a facade, the canonical recovery provider contract) is unchanged by it.

## What each remaining consumer actually needs (traced in `src/`, not from memory)

| Consumer | Prediction facts it reads | Key set it iterates | Scoped-by-candidate possible? |
| --- | --- | --- | --- |
| `GET /api/enrichment/view` (`enrichmentView`, `src/enrichment.js:4464`) | per entry: `fingerprint` (`plotMechanics`, `execution`), `prediction` fields, mood facet, `stale` (`freshness.indexed` with the alias-holder film context) | **every key of the derived index**, i.e. every legacy storage id that has a rating, a watchlist flag or a prediction or fingerprint row, plus `aliasHolder` entries added by `watchlistPredictionAliases` | **No, not equivalently.** The response lists keys that exist only because a prediction row exists under that legacy spelling (no catalog or rating row). The candidate set cannot be derived from the owning domains without changing membership. |
| `footerViewIndex` and the footer coverage, collection and new-unseen blocks (`:2611`, `canonicalCoverageSummary`, `footerCollection`, `footerNewUnseen`) | `prediction`, `fingerprintHash`, `impactFeatures` for **catalog and programme film ids** (`index[String(film.id)]`, `index?.[id]` per identity group), currency through `freshness.indexed` | catalog and programme films (candidates) plus ratings/watchlist flags of all entries (Ratings domain, not Prediction) | **Yes in principle**: the prediction lookup is per candidate id. Cost is the issue (below). |
| `src/admin/health.js:114` and `:141-142` | `entries` (`Object.keys(index).length`), the D1 version token `d1:p<gen>.q<gen>.r<gen>`, and `adminHealthDimensions(record.storedId,film,index,freshness)` over every programme record (so health is a candidate-dimension consumer too, not only a key count) | the whole key set for `entries`; programme records for the dimensions | Population and candidate dimensions are computed separately on canonical Films (direction C, see below). The queue portion of health is AIR-920. |
| `src/admin/limbo.js:79,96` | per queue-listed film: existence of `prediction`, `prediction.generatedAt`, presence of `fingerprintHash` | the ids of the prediction queue document | Candidates are the computed queue of AIR-920 (P17d). **Not migrated in AIR-919**: no new queue reader or mirror here. P17c delivers only the prediction-fact seams; P17e wires them. AIR-920 is not a prerequisite of AIR-919 (no cycle). The footer and health queue portions are AIR-920 as well. |
| `moods/diagnostics` (`moodDiagnostics`, `:15`) | the mood facet of every entry's fingerprint and prediction, counted across the catalog | every key of the index | **No equivalently**: it is a whole-catalog aggregate over labels derived in application code (`canonicalMoodFacet`), not expressible as a bounded read by candidate. |
| `src/worker.js:1662` (rated-admission scan) | `CanonicalRatedAdmission.departedWatchlistLids(view,listedIds)`: Ratings-domain fields (watchlist flags) | whole index | Ratings only; no prediction field. Not a Predictions dependency. |
| `letterboxd-facts` (`ratingsOnly`) | none | n/a | Already independent of Predictions. |

## Measurements (synthetic L0, `scripts/prediction-view-scoped-measure.mjs`, the shared identity contract, 21,000 Films, every Film has a prediction and a fingerprint)

Scoped reader, candidate set = the keys the consumer would ask for:

| Candidate keys | Statements | Rows read | Reader output (JSON) | Elapsed |
| ---: | ---: | ---: | ---: | ---: |
| 25 | 12 | 86 | 37 KB | 12 ms |
| 5,000 | 1,511 | 16,414 | 7.4 MB | 1.8 s |
| 10,000 | 3,019 | 32,822 | 14.8 MB | 3.4 s |
| 21,000 | 6,055 | 68,638 | 31.2 MB | 6.7 s |

Legacy whole read (`PredictionD1.derivedIndex`, from the baseline record): **14 statements for 2,000 Films and 68 statements for 10,000 Films** (4,012 / 20,012 rows), and a `prediction_domain_budget` **refusal at 21,000** (hard cap 20,000 rows per table). There is no measured successful legacy baseline at 21,000; the legacy and scoped figures are not a ratio and must not be quoted as one.

Where the statements go: about **87 % are identity** (the shared `resolveFilmIdentityBatch` costs about 0.25 statements per key because it captures at most 16 Films per round), about 7 % are the four view statements per 200 Films. The reader output is not a projected footer record: it carries the full verified payload and fingerprint body of every Film. These are reader-level numbers, **not** whole-endpoint costs: the Ratings overlay, metadata, the catalog and programme reads and serialization are not included, and no peak-heap measurement of the endpoint exists yet.

## Coordinator direction of 12 Dec 2026 (supersedes the A to D framing of the first version of this record)

- **Direction C at the model level is accepted** (ADR 0245 decisions 1.3, P17, P11): ordinary facts and population are by canonical `film.id`; historical holders are reconciliation and diagnostics only. **D is rejected** (P17 is a prerequisite of P11; P12/P13 only delete the unreachable legacy path). C is not approval to break the external API: canonical ownership is separated from projection keys at the boundary, using only proven links and the keys real consumers use (`public/app.js:919,1098,1233,1958,2076`).
- **No** whole-holder-key-set reader and no phantom holder entries kept only to preserve a number.
- **Footer:** the A/B fork is wrong. 6,055 statements and 31.2 MB of full bodies on a polling endpoint is not the target, and no new batch resolver is built without proven need. First remove the cause: candidates from owning domains (canonical Film, availability, Personal), already-proven `film.id` not re-resolved, historical holders untouched, the existing shared bridge only at a real legacy spelling. A narrow projection or SQL aggregate for exact counts and bounded traversal for residual freshness. Then measure the whole endpoint offline.
- **Limbo and the queue portions of footer and health:** AIR-920 (P17d).
- No arbitrary statement budget on Paid; look at real limits, latency, heap, CPU and the 70 MB regression.

## Footer: the minimal correct path, first step (measured, offline, 12 Dec 2026)

`readFooterFacts(filmIds)` (`src/film-prediction-repository.js`, `FOOTER_STATEMENT`) is the footer's field-narrow projection **by canonical `film.id`**, with **no identity resolution** (the candidates are already canonical Films; a historical spelling is not re-resolved and a payload spelling that is not the Film is `unknown`, never guessed). Three statements per 200 Films (films, redirects, one projection). The statement returns only the outcome columns, the bound and current generation identity and the small facets the freshness and effective-confidence rules read (`confidenceAssessment`, the current generation's `plotMechanics` and `execution`, extracted inside SQL); the payload body and the features body are never returned. The payload digest is deliberately not recomputed (hashing 21,000 bodies in the Worker is the cost the footer does not need for a currency count; ownership and binding facts are compared from the extracted values). `tests/film-prediction-footer-facts.mjs` proves parity with the typed view read (`readViewFacts`) on native, imported, imported-with-spelling, foreign-Film, bad-binding, conflict, absent, redirected, unknown, no-current and assessment fixtures.

Measured with `MODE=footer node --expose-gc scripts/prediction-view-scoped-measure.mjs 2000,10000,21000` (synthetic 21,000-Film L0, every Film with a prediction and a fingerprint; sqlite stand-in, **not** Worker CPU):

| Films | Statements | Output (JSON) | Elapsed |
| ---: | ---: | ---: | ---: |
| 2,000 | 30 | 1.6 MB | 60 ms |
| 10,000 | 150 | 8.0 MB | 292 ms |
| 21,000 | 315 | 16.8 MB | 621 ms |

Against the earlier identity-resolving reader (6,055 statements, 31.2 MB, 6.7 s at 21,000) the cause is removed, not tuned: statements fall about 19 times because identity is no longer resolved. The remaining payload is the impact facet the freshness rule genuinely reads. It is not a statement-budget target; this is **a reader-level figure, not the whole endpoint**.

Still open for the footer: wiring `footerViewIndex`, `canonicalCoverageSummary`, `footerCollection` and `footerNewUnseen` to candidates from the owning domains (canonical Film, availability, Personal) through this reader behind the route seam (AIR-921 wires it into the bundle), the whole-endpoint measurement (Ratings overlay, metadata, serialization, cold and warm, closing fences, heap), the 70 MB `owner-limbo-memory-production-size` regression and the old-route regression.

## `/api/enrichment/view`, health and moods: canonical readers (offline, dormant, 12 Dec 2026)

Direction C at the model level, without a holder-key-set reader and without phantom holder entries. Added to the repository (`src/film-prediction-repository.js`), all by the owning tables and primary keys:

- `readPopulation()` (`POPULATION_STATEMENT`): indexed aggregates over the pointer and generation tables: `pointers`, `conflicts`, `designated`, `generationFilms`. It is the canonical population; health `entries` is replaced by it at wiring (AIR-921) and the visible number is a count of **Films**, not of legacy storage keys. Candidate dimensions of health are computed separately per programme record from `readFooterFacts` (its entries have exactly the `{prediction,fingerprintHash,impactFeatures}` shape `adminHealthDimensions` reads), so no key set is read.
- `readMoodPage(after,limit)` and `canonicalMoodDiagnostics(readPage)` (`src/enrichment.js`): a keyset traversal over the pointer, each canonical Film visited once, only the mood labels of the current designated generation and the pointed payload. The fold is the old one (`moodDiagnosticsFold`, `canonicalMoodFacet` reused, no second formula, no map); `moodDiagnostics(index)` now uses the same fold, behaviour unchanged (`tests/mood-vocabulary.mjs`).
- `readViewPage(after,limit)`: one keyset page of Films with their typed facts (the existing `readViewFacts`) and **public projection keys taken only from the Film's own trusted, non-conflicting TMDB and Letterboxd ids** (`tmdb_<n>`, lid). An untrusted, conflicting or malformed id is not a key. Aliases of one Film therefore carry identical canonical facts; Personal facts (`actualRating`, `watched`, Ratings domain) stay independent and are joined at wiring.

Tests: `tests/film-prediction-population-moods.mjs` (450 Films over three pages plus a conflict pointer and a generation-only Film): the page traversal equals the whole-index fold, every pointer is visited once, one statement per page, population counts, and the key rules.

`MODE=view node --expose-gc scripts/prediction-view-scoped-measure.mjs 2000,21000` (synthetic, sqlite stand-in, not Worker CPU): 2,000 Films 61 statements, 2.5 MB total, 0.26 s; **21,000 Films 631 statements, 25.9 MB total in pages of at most 247 KB (the traversal holds one page at a time, the response itself is the public whole-catalog body), 2.3 s**.

Not done here and stated plainly: wiring into the routes (the route seam, Personal join, `stale` through `freshness.indexed` with the canonical overlay and the exclusion rule for Similar) is AIR-921; the before/after fixtures for dual holder, ratings-only, prediction-only admitted Film, no holder, unresolved and alias pairs exist only at the reader level (the key and conflict rules above), not yet as full route fixtures; a ratings-only Film with no prediction row has no pointer and is therefore **not** visited by this traversal, so the `/view` entries for such Films (watched and rating only) must come from the Personal domain at wiring. That is a possible visible change of the `/view` key set and is the item for the owner brief if the Personal join does not reproduce it.

## Old-route regression (12 Dec 2026, tree `e6bd24d`)

Nothing in this PR is wired into the Worker bundle, so the footer, `/view`, health and moods still run the old authority unchanged. The nightly `owner-limbo-memory-production-size` scenario of `tests/footer-memory.mjs` (the 70 MB production-shaped case) and the core `footer-memory.mjs` equivalence checks both passed inside the full `npm run test:all` of the merged tree (core 854 files, nightly all files, `EXIT=0`). This is the old-route regression; it says nothing about the new reader, whose whole-endpoint cost can only be measured once the route seam exists (AIR-921).

## What stays open in AIR-919 after this record

- Migration of `/api/enrichment/view`, health and moods to canonical-Film population, with before/after fixtures (dual holder, ratings-only, prediction-only admitted Film, no holder, unresolved or conflict, alias pairs, Similar exclusions).
- The minimal footer path and its whole-endpoint measurement above 2,000 candidates and at 21,000 production-shaped fixtures (Ratings, metadata, serialization, cold and warm, closing fences, heap, rows, statements, elapsed), plus the 70 MB `owner-limbo-memory-production-size` scenario and the old-route regression.
- Rendered UI QA at 1280 and 390 for any UI-visible consumer.
- The canonical recovery provider (P17e) and bundle wiring (AIR-921) are unchanged downstream obligations.

Documentation impact: this record, `docs/evidence/README.md`.
