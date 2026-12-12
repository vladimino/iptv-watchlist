# AIR-897: D1-native Predictions X2, field coverage of the canonical `modelMetadata`

Captured 11 Dec 2026 (UTC) on main `0fd01f70bb6b3090269ea8d59173043e9bb5e026`. Level L0: repository code, schema and tests plus a migrated sqlite D1 stand-in. **No production read or write**, no model, TMDB, Letterboxd, Enrichment, Discovery or EPG call, no flag, Task, Access, lease, retry, schema change or migration reservation. Nothing here activates P11.

Scope: the external gate X2 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) sections 5, 7, 14 and 16, over the delivered P3 adapter ([AIR-833](https://trello.com/c/IHVtVOTJ), [reference](../../reference/domain/prediction-model-input.md)) and the Enrichment contract of [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) ([AIR-769](https://trello.com/c/z96Skw6c)). The question is whether every field of the model input has an authoritative canonical source, a writer that fills it, typed states and provenance, not whether the P3 mapping is internally consistent. No whole-document fallback is assumed.

## Overall disposition

**X2 is OPEN (not PASS).** The reader side is proven; the coverage side is not, for three concrete reasons, each linked below: (1) the credits completeness is not attested by any stored fact the adapter reads (G6, G7); (2) `original` has no writer that attests an original-language title (G2); (3) no live coverage has been measured, so every "present" below is a reader property, not a population fact. Nothing was inferred from interface agreement or from D6 progress.

PASS means: the source, the writer that fills it, the typed states and the basis binding are all verified in code and by a real-schema test. GAP means a concrete defect or missing source was found. UNPROVEN means the code path is right but the population coverage can only be shown by a read of production that this card does not authorize.

## Field matrix

Shape keys are those of `modelMetadata` (`src/enrichment.js` `modelMetadata()`, asserted equal to the adapter shape by the P3 test). "Writer" lists the delivered paths that can fill the canonical source.

| Shape key | Material | Canonical source (adapter) | Delivered writers of that source | Typed states and binding | Disposition |
| --- | --- | --- | --- | --- | --- |
| `id` | no | `film.id`, identity seam `catalogFilmIdentityProofs`, `resolveRedirects` | one-Film admission (ADR 0241) | refusals `redirected`, `redirect_cycle`, `identity_conflict`, `retired`; no basis on a refusal | **PASS** |
| `title` | no (display) | `displayTitles` (owner, reviewed, automatic), else the original title | localization sources, owner review | `present`, `original_fallback`, `unknown` (`title_conflict`, `canonical_read_owner_fanin`), `missing` | **PASS** (display, never in the basis) |
| `original` | yes | `film.original_title` (raw text) | admission fills only a missing value from the admitted title (`COALESCE(film.original_title, ...)`: `src/film-admission.js:124,185,293`, `src/film-admission-unified.js:302`); ranked canonical Film writer (`src/canonical-film-writers.js:194-212`, rank by the identity dimension `titleSource`); `mutateFilm` (`src/canonical-mutations.js:267`); dictionary producer | `present` / `missing` / `unknown`, proof `raw`; no field row, tier or change time | **GAP** (G2). No Catalog Enrichment source reads an original title: `grep` of `catalog-enrichment-sources.js`, `-producer.js`, `-plan.js` for `original_title` finds nothing, and ADR 0244 does not mention it. The text is whatever admission or a ranked writer stored; the provenance that ranks it (`titleSource` in the identity dimension) is neither read by the adapter nor bound in the basis. Whether it is an original-language title is therefore **not attested** by any delivered writer. Live share of Films where it is not: UNPROVEN |
| `year` | yes | `film_metadata.year` + `film_metadata_field(year)` | Enrichment `core` part (TMDB, Letterboxd), canonical metadata writers (`src/film-metadata-provenance.js`) | `present` (`bound` or `unproven`), `missing`, `unknown` (`provenance_mismatch`); digest of the stored value, source `field_row` or `value` | reader **PASS**; coverage **UNPROVEN** (needs census O1) |
| `runtime` | yes | as `year` | as `year` | as `year` | reader **PASS**; coverage **UNPROVEN** (O1) |
| `synopsis` | yes | as `year` (addressed read) | as `year` | as `year`; language is provenance, not basis | reader **PASS**; coverage **UNPROVEN** (O1) |
| `genres` | yes | `film_metadata.genres_json` + field row | as `year` | as `year`; empty array is `missing` | reader **PASS**; coverage **UNPROVEN** (O1) |
| `directors` | yes | `film_person_credit` (role `director`), paged by (role, ordinal); names `displayPersonNames` | Enrichment `credits` part from TMDB (full cast and every recognized director: `readCredits`, `src/catalog-enrichment-sources.js:60-68`) and from the Letterboxd page with `actors: Infinity` (`:182`); additive writer `creditStatements` (`src/canonical-mutations.js:196-215`) | `present`, `missing`, `unknown` (`read_failed`); usable coverage `present` / `partial` / `missing`; identity is `person_id` in `credits_signature` | reader **PASS** (no cap, paged: P3 section 9); completeness **GAP** (G6, G7); live coverage **UNPROVEN** (O2) |
| `actors` | yes | as `directors` | as `directors`, plus two writers that still use the parser default of **ten actors** (`src/sources.js:366`): the legacy watchlist metadata refresh (`src/worker.js:1493`) and the rated-candidate page parse (`src/letterboxd-rated-candidates.js:982`) | as `directors` | reader **PASS**; completeness **GAP** (G6, G7); live coverage **UNPROVEN** (O2) |
| `letterboxdUri` | no | `film_metadata.url` (letterboxd.com only) | metadata writers | `present` / `missing` (`no_url`, `url_not_letterboxd`) | **PASS** by the accepted contract (not a readiness gate) |
| `tmdbUri` | no | typed trusted TMDB claim of the identity seam | admission, external-id writers | `present` / `missing` (`no_tmdb_claim`) / `unknown` (`external_id_conflict`) | **PASS** by the accepted contract |

Poster, source URL and search-alias readiness are not gates beyond the accepted contract (not in the shape or display-only), as the card requires.

## Concrete gaps

**G6, credits completeness is not attested (new).** Credit rows are `(film_id, person_id, role, ordinal)`: no source, no completeness, no capture time (`migrations/0001_schema_v1.sql:46`). The writer is additive (`creditStatements` inserts missing pairs with the next ordinal and never removes unless asked). A cast capped at ten actors by the legacy parser therefore reads `present` exactly like a complete cast, and when Enrichment later appends the rest the credits signature changes: a **material** change that makes the committed prediction stale and queues regeneration. The adapter is correct in that ("a added credit is material", ADR 0245 decision 7), but X2 needs the completeness fact to be readable, otherwise coverage cannot be stated per Film. Locked by `tests/prediction-model-input.mjs` section 11b (2): the first ten keep their ordinals, the remainder is appended, the model gets all 25, and `compareBasis` reports exactly `credits` changed.

**G7, the typed Enrichment settlement is not an input (new, refines G1).** `catalog_enrichment_state` already records, per Film, part and source, `complete`, `complete_with_gaps`, `not_applicable` and reasons (for example `credits_namespace_not_applicable` after [AIR-814](https://trello.com/c/qW7SvUlp) `a5a3409`, `no_russian_title`). The adapter never reads it, so a Film whose credits part settled as "nothing to store" reads `missing`, identical to a Film never enriched. G1 stays true for the stored facts (no field row records absence); the source of a typed settlement exists but is unread. Locked by section 11b (1): a settled-empty Film and a never-enriched Film have the same basis states, and no statement touches `catalog_enrichment_state`. This is a P5/P11 input question, not a change of the basis (a settlement must not become a material fact by itself).

**G2 sharpened, `original`.** See the matrix. Decision needed from the Coordinator: either an Enrichment source reads and attests an original title (new Enrichment work, none exists today in D6 [AIR-814](https://trello.com/c/qW7SvUlp), D8b [AIR-817](https://trello.com/c/Rqg2B3EJ) or ADR 0244), or the accepted contract states that `original` is the admitted title with its `titleSource` provenance bound into the basis. This card does not choose; it is a change of what a material field means.

**Forward dependency, not a gap today.** The adapter reads the legacy `film_person_credit` and `displayPersonNames`. Until ADR 0236 O3 the legacy table is the authority ([d1-schema](../../reference/data/d1-schema.md), [canonical Person](../../reference/domain/canonical-person.md) reader gate: the Person authority mode is reported, not enforced). After O3 the credit source changes to the effective projection of `film_person_credit_record`; the adapter's credit source and signature must then be re-proven. UNPROVEN until O3 is scheduled.

## What the tests lock

`node tests/prediction-model-input.mjs`, section 11b (the existing P3 suite, real migrated schema, no new abstraction):

1. A settled-empty Film (`catalog_enrichment_state` core and credits `complete`, no stored values) reads `missing`, never `explicit_absent`, equals a never-enriched Film in basis states, and the typed settlement is not read (G7, G1).
2. Capped credits completed by appended credits: ordering, no cap in the model input, a material `credits` change only (G6).
3. A credit whose Person has no usable name keeps its identity in the signature and degrades only usable coverage to `partial` (name is display, identity is material).
4. Provenance binding of the four metadata facts: `bound`, `unproven` (digest source `value`) and `unknown` (`provenance_mismatch`) give the same model input but different proof, so coverage is read from proof and never inferred from a value. A bound field row over an empty value reads `unknown`, not `missing` (found while writing the case; writers only bind nonblank values).

Mutation check run by hand: capping the credit read in `creditsOf` at ten rows is caught by the P3 section 9 assertion `no credit is silently lost`, which runs before section 11b, so case 2 was not isolated against that mutant; it asserts the same property for the capped-then-completed path.

## Residual risk and the observations X2 still needs (not performed)

Each is read-only, bounded and needs the Controller's authorization of an L1 production D1 read; none was run, and no result is claimed.

| Id | Needed to move | Question | Query shape and cost | Boundary |
| --- | --- | --- | --- | --- |
| O1 | year, runtime, synopsis, genres to PASS | Per field: Films `present` and `bound`, `present` and `unproven`, `missing`, `unknown` | one aggregate `COUNT` over `film` left-joined to `film_metadata` and `film_metadata_field`, one statement, a single read whose cost grows with the Film count, not one read per Film (the exact count is part of the result) | owner or Controller authorization of the read; D6 catch-up still moving, so the result is a dated snapshot, not a final state |
| O2 | directors and actors to PASS | Credits part status per Film (`catalog_enrichment_state`) against stored credit rows: complete with rows, complete with none, never settled, capped by a legacy writer (credit count exactly 10 with no `complete` credits row) | one aggregate over `catalog_enrichment_state` (part `credits`) and a grouped count of `film_person_credit`; the D8b census ([AIR-817](https://trello.com/c/Rqg2B3EJ)) is the same question, so reuse it instead of running a second one | D8b is queued; reuse its census when it lands |
| O3 | `original` to PASS | Distribution of `film_dimension` identity `titleSource` for `film.original_title`, and the count of Films whose `original_title` equals the display title | one aggregate over `film` and `film_dimension` | the answer decides the G2 decision above; no external lookup is needed or allowed |

If O1 to O3 are answered as expected and the G2 decision is taken, X2 can be accepted without more code. If completeness must be a stored fact rather than a join, that is a new material design decision and goes to Concept Review, not into this card.

## Limitations

- L0 only: real migrated schema with seeded rows, not production conformance and not live coverage. D6 ([AIR-814](https://trello.com/c/qW7SvUlp), catch-up ongoing) and D8b ([AIR-817](https://trello.com/c/Rqg2B3EJ), queued) are neither prerequisites of this card nor counted as delivered coverage.
- The writer inventory is by code reading and `grep` on this commit; a writer outside the canonical writers is not fenced (G5).
- The two ten-actor writers are named from code; whether they still run in production and on how many Films is part of O2, not claimed here.

Documentation impact: the [prediction model-input reference](../../reference/domain/prediction-model-input.md) (X2 section, G6 and G7, G2), this page, the [evidence registry](../README.md) and the [prediction evidence index](README.md). No ADR change, no Mermaid or architecture diagram change, no runbook change (no operational procedure changes).

[Registry](../README.md). No production write is authorized.
