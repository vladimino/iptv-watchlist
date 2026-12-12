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

## Footer: the minimal correct path (measured, offline, 12 Dec 2026, revised after the Coordinator's review of `fb0e9e6`)

`readFooterFacts(filmIds,{proveSpelling})` (`src/film-prediction-repository.js`) reads the footer's facts **by canonical `film.id`**, with **no identity resolution** (the candidates are already canonical Films), through the **existing integrity contract of `readViewFacts`**, and then projects. An earlier version of this record described a SQL `json_extract` projection that did not recompute the payload digest or check content identity; the Coordinator's review rejected that as a weakening of the read integrity contract and it was **removed**, not tuned. There is now one contract, not two:

- Per chunk of 200 Films: films, redirects, the pointer/version statement and the designated-fingerprint statement (4 statements). Payload and content digests, identity and outcome agreement, the oversize bounds in the statements (`VIEW_PAYLOAD_MAX_BYTES`, `VIEW_FEATURES_MAX_BYTES`, octets always reported, no silent truncation) and the typed `conflict`, `redirected`, `unknown_film`, `undesignated` and `unknown` states are those of `readViewFacts`.
- Only then are the facts projected to what the freshness, effective-confidence, coverage and dimensions rules read (a fixed key list of the verified payload; the current generation's `plotMechanics` and `execution`). The verified bodies are dropped before the next chunk: no global payload map is held.
- An unproved fact is `unknown`, never absent, zero or fresh. An imported payload that names a historical spelling is `unknown` (`payload_film_spelling_unproved`) unless the injected shared identity bridge `proveSpelling(spelling,filmId)` answers exactly `true` for that Film; the reader has no second resolver.
- Trusted typed scalar row facts (the outcome columns, bound hash and schema) are separate from the JSON facets, and the JSON facets are only taken from a body that passed verification.

Tests: `tests/film-prediction-footer-facts.mjs` (native, imported, imported with and without proof, foreign Film, bad binding, valid JSON with a changed payload and an unchanged digest, mismatched outcome column, corrupt designated content, undesignated current, invalidated generation, conflict, redirect, unknown Film, oversize payload, and the query plans). `tests/film-prediction-consumer-composition.mjs` composes the existing pure blocks (`freshness.indexed`, `effectivePredictionConfidence`, `canonicalCoverageSummary`, `adminHealthDimensions`, `moodDiagnostics`) over the reader's facts on real schema fixtures and shows that a tampered, undesignated or conflicted fact is never current. An oversize content body is structurally unreachable (migration 0064 caps `features_json` at 12,000 characters against a 48,000-octet allowance); the statement bound is the defence and its text is asserted.

Measured with `MODE=footer node --expose-gc scripts/prediction-view-scoped-measure.mjs 2000,10000,21000` (synthetic 21,000-Film L0, every Film with a prediction and a fingerprint; sqlite stand-in, **not** Worker CPU, heap not measured by this script):

| Films | Statements | Projected output (JSON) | Elapsed |
| ---: | ---: | ---: | ---: |
| 2,000 | 40 | 1.3 MB | 270 ms |
| 10,000 | 200 | 6.7 MB | 1.18 s |
| 21,000 | 420 | 14.1 MB | 2.48 s |

The earlier identity-resolving reader needed 6,055 statements, 31.2 MB and 6.7 s at 21,000. The unverified SQL projection that was rejected had measured 315 statements and 0.6 s; **the verification costs roughly four times its elapsed time in the stand-in** (hashing and parsing 21,000 bodies), which is the concrete trade-off of not weakening the contract. Whether that is acceptable on a polled endpoint is decided by the whole-endpoint measurement in AIR-921 (Ratings, metadata, serialization, cold and warm, closing fences, heap, Worker CPU), not by this reader-level figure.

Still open for the footer (AIR-921): wiring `footerViewIndex`, `canonicalCoverageSummary`, `footerCollection` and `footerNewUnseen` to candidates from the owning domains behind the route seam, the typed-unknown reporting (an unproved fact is a `degraded`/unknown block, never zero), the whole-endpoint measurement, and the new-route 70 MB regression.

## `/api/enrichment/view`, health and moods: canonical readers (offline, dormant, revised after the Coordinator's review)

Direction C at the model level, without a holder-key-set reader and without phantom holder entries. All reads are by the owning tables' primary keys and are verified through `readViewFacts` (one integrity contract):

- `readPopulation()` returns **named sets**, not a Film count: `pointers` (Films with a pointer row), `conflicts`, `designated` (present pointers designating a current generation) and `generationFilms` (Films with a generation occurrence). None of them is "all canonical Films": a Film with no prediction-domain row is in none. Health `entries` is **not** replaced by one of them here; what health shows for population is decided with the Personal join in AIR-921, with the semantics proved there. The statement is a set of index-only aggregates (the query plan scans the pointer and generation indexes once; it is not polled per film).
- `readMoodPage(after,limit)` + `canonicalMoodDiagnostics(readPage)` (`src/enrichment.js`): a keyset traversal over the pointer, each canonical Film visited once. Mood labels come **only from verified facts**; a prediction or fingerprint that is conflicted, unknown, undesignated, spelling-unproved or whose labels are not an array of strings contributes no labels and marks the Film `unverified`. The fold reports `unverifiedFilms`; it is never "no moods". The fold itself is the old one (`moodDiagnosticsFold`, `canonicalMoodFacet` reused, no second formula); `moodDiagnostics(index)` uses the same fold.
- `readViewPage(after,limit)`: one keyset page of Films with their typed facts (`readViewFacts`) and **`candidateKeys` taken only from the Film's own trusted, non-conflicting TMDB and Letterboxd id rows** (`tmdb_<n>`, lid). They are candidates: the existing `resolveStorageKeys` proof (retirement, redirect, grammar) must run at P17e before any is projected as a public key. An untrusted, conflicting or malformed id is not even a candidate.

Contract tests: `tests/film-prediction-population-moods.mjs` (450 Films over three pages plus conflict and generation-only Films: page traversal equals the whole-index fold, one visit per pointer, five statements per page, population sets, key rules; and the mood negatives: digest-mismatched payload, corrupt designated content, undesignated, unproved spelling, malformed labels, conflict, each counted as unverified).

Query plans (real `EXPLAIN QUERY PLAN` on the migrated schema, asserted in `tests/film-prediction-footer-facts.mjs`): the pointer/version statement `SEARCH p USING PRIMARY KEY`, `SEARCH v USING PRIMARY KEY`, the bound-generation subselect `SEARCH g USING PRIMARY KEY`; the fingerprint statement `SEARCH p/g/f USING PRIMARY KEY` and `SEARCH h USING COVERING INDEX film_prediction_generation_by_content`; the page `SEARCH film_prediction_pointer USING PRIMARY KEY (film_id>?)`; the keys `SEARCH film_external_id USING INDEX sqlite_autoindex_film_external_id_1`. None scans a prediction table.

`MODE=view node --expose-gc scripts/prediction-view-scoped-measure.mjs 2000,21000` (synthetic, sqlite stand-in, not Worker CPU): 2,000 Films 61 statements, 2.5 MB total, 0.26 s; **21,000 Films 631 statements, 25.9 MB total in pages of at most 247 KB (one page held at a time; the response itself is the public whole-catalog body), 2.5 s**.

Boundary (Coordinator, 12 Dec 2026): ratings-only and watchlist-only Films need no prediction pointer; **Personal stays the owner of `watched`, `actualRating` and the watchlist flag**; AIR-919 creates no phantom holder, scans no legacy holder key and implements no Personal join. "No pointer" is not "no Film or no Personal facts". AIR-921 joins by canonical `film.id`, projects the proved public keys, does not drop Personal-only Films, and brings the before/after and UI evidence; a short owner brief only if a concrete visible difference remains. The prediction-only admitted Film, no-holder, conflict, redirect and unknown cases are covered at the reader level above.

## Old-route regression (12 Dec 2026)

Nothing in this PR is wired into the Worker bundle, so the footer, `/view`, health and moods still run the old authority unchanged. The nightly `owner-limbo-memory-production-size` scenario of `tests/footer-memory.mjs` (the 70 MB production-shaped case) and the core `footer-memory.mjs` equivalence checks both passed inside the full `npm run test:all` of the merged tree (core 854 files, nightly all files, `EXIT=0`). This is the old-route regression; it says nothing about the new reader, whose whole-endpoint cost can only be measured once the route seam exists (AIR-921).

## What stays open after this record (Coordinator boundary, 12 Dec 2026)

**AIR-919 (P17c) delivers** the typed bounded reader facts and the focused offline composition of the existing pure consumer blocks, with negative fixtures, query plans, byte bounds and measured trade-offs (this record, the tests named above). It does not wire the bundle.

**AIR-921 (P17e) owns the integration acceptance**: the real built Worker on both branches, full before/after route fixtures (`/view`, health, moods, footer, Similar), the whole-endpoint footer profile (Ratings, metadata, serialization, cold and warm, closing fences, heap, rows, statements, time, above 2,000 candidates and at 21,000), the 70 MB regression on the new branch, the Personal join by canonical `film.id` and rendered UI QA at 1280 and 390. The old-route regression above is not presented as a new-route result. A known defect of a reader or its resource bound is **not** deferred to AIR-921.

**AIR-920 (P17d)** owns the computed queue candidates and diagnostics (limbo and the queue portions of footer and health); there is no new queue reader or mirror here, and AIR-920 is not a prerequisite of AIR-919.

Documentation impact: this record, `docs/evidence/README.md`, `docs/reference/data/film-prediction-repository.md`.

## Second Controller review of HEAD 79a0732: residuals P1.5-P1.7 (12 Dec 2026)

- **P1.5.** `readFooterFacts` now carries the exact verified ids (`versionId`, `boundGenerationId`, `currentGenerationId`) beside `fingerprintHash`, each withheld with its fact. `tests/film-prediction-consumer-composition.mjs` has a second, canonical half that runs the EXISTING `canonicalRecoveryAdapter` over `ownerRecordOf` records and the unchanged `predictionFreshnessWith`: exact version denial, exact bound-versus-designated generation denial on a same-content/different-occurrence Film (two occurrences of one fingerprint hash, the version bound to g1, the pointer designating g2), material staleness, fail-closed refusal for a missing key, an unproved Film and a non-boolean verdict. The first half is renamed: it proves compatibility with recovery excluded, not canonical currency. Owner-key contract recorded in the reference: health must pass the public key at P17e; legacy health is untouched.
- **P1.6.** Page limits and cursors are validated (`invalid_page_limit`, `invalid_page_cursor`); a missing page result is `page_result_missing`; `readPopulation` requires exactly one row of four non-negative integers. Real empty-database and fault-injection fixtures are in `tests/film-prediction-population-moods.mjs`.
- **P1.7.** `readMoodPage` takes `proveSpelling` (same semantics as the footer) and exposes `spelling` / `unproved`; proven, unproved and wrong-owner cases are tested and the verified fingerprint labels are kept. `readViewPage` keys are `candidateKeys`; a redirected-Film candidate and a grammar-invalid candidate are shown not to be proved by the existing resolver.
