# AIR-897: D1-native Predictions X2, field coverage after delivered P3 / D6 / G2 / O2

Captured 21 Dec 2026 (UTC) on main `6629b923a274f6b4de1dd182815507df885ed134` (AIR-817 occupancy slice). Level L0: repository code, schema, tests, and **already accepted** live observations. **No new production read or write**, no model, TMDB, Letterboxd, Enrichment, Discovery or EPG call, no flag, Task, Access, lease, retry, schema change or migration reservation. Nothing here activates P11, ENABLE, shadow, or AIR-926.

Scope: the external gate X2 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) sections 5, 7, 14 and 16, over the delivered P3 adapter ([AIR-833](https://trello.com/c/IHVtVOTJ)) and Enrichment [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) ([AIR-769](https://trello.com/c/z96Skw6c)). Native prerequisites of [AIR-897](https://trello.com/c/vdnOqIlv) are 4/4 COMPLETE (P3, AIR-769, [AIR-933](https://trello.com/c/15rFLLYX) G2, [AIR-814](https://trello.com/c/qW7SvUlp) D6). This page **supersedes the disposition** of the [11 Dec L0 matrix](air-897-x2-model-metadata-coverage-2026-12-11.md); that page remains the reader-side inventory. It does not rewrite the [12 Dec observation envelope](air-897-x2-observation-envelope-2026-12-12.md).

No whole-document fallback (`programme.json`, `watchlist.json`, admission payload). No duplicate of D6 catch-up or D8b census.

## Overall disposition

**X2 source contract is delivered; X2 remains OPEN until Controller acceptance.** Every `modelMetadata` shape key has an addressed canonical source, typed missing/unknown, usable coverage, source authority and (where material) a digest or signature, locked by `FIELD_COVERAGE` in `src/prediction-model-input.js`. Remaining gaps are linked to existing Enrichment work and are not implemented here:

1. **G2 residual** (already-processed Films without value-bound TMDB `titleSource`) stays [AIR-933](https://trello.com/c/15rFLLYX) / a separately authorized re-arm. Writer + P3 diagnostic are delivered. Code delivery of AIR-933 is not universal coverage PASS.
2. **G6 / G7** (P3 does not consume the Enrichment credits completeness witness or typed settlement). The AIR-817 production census is **O2 with gaps**, not pair-parity PASS ([ADR 0269](../../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) Accepted). X2 does not add a second census or a P3 reader of `catalog_enrichment_state`.
3. **AIR-817 itself is not Done.** Live card is **В процессе**, `complete=false`. Open PR [#1833](https://github.com/vladimino/iptv-watchlist/pull/1833) (Recovery step 2, EPG `film_credits` retirement) is not merged. That retirement is Enrichment's, not X2. The results checklist item on AIR-897 stays incomplete until that card is Done or the owner accepts the census alone.

PASS / GAP below is of the **canonical source**, not of population completeness. `ready` in a P3 record still means the canonical read was coherent, not that the Film's metadata coverage is complete.

## Field matrix

Shape keys are those of `modelMetadata` (`src/enrichment.js` `modelMetadata()`, `MODEL_METADATA_SHAPE`). "Writer" is the delivered path that can fill the canonical source. Live population numbers are cited, not re-measured.

| Shape key | Material | Canonical source | Delivered writers | Typed states / proof / digest | Disposition |
| --- | --- | --- | --- | --- | --- |
| `id` | no | `film.id`, identity seam, `resolveRedirects` | one-Film admission (ADR 0241) | refusals `redirected`, `redirect_cycle`, `identity_conflict`, `retired` | **PASS** |
| `title` | no (display) | `displayTitles`, else original title | localization, owner review | `present`, `original_fallback`, `unknown`, `missing`; never in the basis | **PASS** |
| `original` | yes | `film.original_title`; diagnostic `titleSource` on `film_dimension.identity` | admission fill-only; ranked Film writer; Enrichment core `writeFilmFacts` with value-bound `titleSource` ([AIR-933](https://trello.com/c/15rFLLYX)) | material `present`/`missing`/`unknown`; proof `attested`/`unproven`/`missing`/`unknown` does not move `compareBasis` or `modelInputDigest` (`BASIS_VERSION` 1) | **GAP** (G2 residual). Reader + writer **PASS**. Residual already-processed Films: AIR-933 later GO. Natural G2: 131/131 attested notes matched; 147 core/tmdb rows in 81 ticks; 5 terminal without carrier; 11 due without coverage; full population not measured |
| `year` | yes | `film_metadata.year` + `film_metadata_field(year)` | Enrichment `core`; canonical metadata writers. D6 is the delivered catch-up | `present` (`bound` or `unproven`), `missing`, `unknown` (`provenance_mismatch`); digest of the stored value | reader **PASS**. O1 (12 Dec 2026, Controller PASS, `ee110bf`, 15 328 Films): metadata row 4 907 (32.01%); bound 4 903; unproven 1; empty 3; unknown 0. Missing rows were D6, not a P3 source. No post-D6 O1 (Controller: do not repeat) |
| `runtime` | yes | as `year` | as `year` | as `year` | reader **PASS**. O1: bound 4 904; unproven 1; empty 2; unknown 0 |
| `synopsis` | yes | as `year` (addressed) | as `year` | as `year`; language is provenance, not basis | reader **PASS**. O1: bound 4 905; unproven 1; empty 1; unknown 0 |
| `genres` | yes | `film_metadata.genres_json` + field row | as `year` | empty array is `missing` | reader **PASS**. O1: bound 4 900; unproven 1; empty 6; unknown 0 |
| `directors` | yes | `film_person_credit` (role `director`), paged; canonical: `film_person_credit_record` one holder per role. Names `displayPersonNames` | Enrichment `credits` (`expected_json` plan); additive `creditStatements`. EPG `peopleOf` until AIR-817 retirement | `present`/`missing`/`unknown`; usable `present`/`partial`/`missing`; identity is `person_id` in `credits_signature` | reader **PASS** (no cap). Completeness **GAP** G6/G7. O2 (21 Dec 2026 01:53–02:04 Europe/Madrid, `2ece1f9f`, cohort 15 873, catch-up closed, snapshot `observed`): `plan_current` 12 242, `plan_resumable` 1 992, `pending_no_expected:due` 1 225, `typed_gap:credits_other_namespace` 405, `plan_incomplete:untyped_outcome` 7, `identity_conflict` 2. `claims.liveParity=false`, `claims.retirementReady=false` |
| `actors` | yes | as `directors` | as `directors`. Ten-actor parser/Discovery projection is an Enrichment/O2 boundary, not a P3 cap | as `directors` | as `directors` |
| `letterboxdUri` | no | `film_metadata.url` (letterboxd.com only) | metadata writers | `present` / `missing` | **PASS** (not a readiness gate) |
| `tmdbUri` | no | typed trusted TMDB claim of the identity seam | admission, external-id writers | `present` / `missing` / `unknown` (`external_id_conflict`) | **PASS** (not a readiness gate) |

Poster, source URL beyond the two URIs, and search aliases are not shape keys (accepted P3 contract).

## What the tests lock

`node tests/prediction-model-input.mjs`, sections 10, 11b and 11c (real migrated schema):

1. Section 10: addressed reads; no programme, Watchlist, admission, EPG, ratings, prediction-domain or `catalog_enrichment_state` table; plans scan no real table.
2. Section 11b: synthetic Enrichment `complete` without a plan reads `missing` (G7/G1); capped-then-completed credits are a material `credits` change (G6); unnamed Person is identity-present, usable `partial`; bound vs unproven vs mismatching provenance give the same model input.
3. Section 11c: `FIELD_COVERAGE` keys equal the legacy shape; every row names source, writers and typed states; `original` / `directors` / `actors` stay `gap` linked to AIR-933 or AIR-817; scalars and identity/display URIs are `pass`; `WHOLE_DOCUMENT_FALLBACKS` and `X2_NOT_CONSUMED` are named and unused as reads; G6/G7 texts record O2-with-gaps and no D6/D8b duplicate.

## Linked Enrichment work (not started here)

| Gap | Owner | Why X2 does not implement it |
| --- | --- | --- |
| G2 residual population | AIR-933 later re-arm GO | Writer and P3 diagnostic already delivered; a second original-title producer would duplicate G2 |
| Credits completeness / typed settlement | AIR-817 D8b, ADR 0269 | Census consumed as O2 with gaps; consuming `expected_json` is P5/P11 or Enrichment. Retirement of EPG `film_credits` is Recovery step 2, not this card |
| Missing scalar metadata rows after O1 | AIR-814 D6 | D6 is a completed native prerequisite; X2 does not add a backfill |

## Limitations

- No new live D1 read. O1 remains the 12 Dec page-consistent scalar audit (not atomic, identity-eligible subset deferred). O2 remains the 21 Dec observed census. G2 natural coverage is the AIR-933 acceptance sample, not a full population.
- AIR-817 PR #1833 is open at capture; EPG credits retirement is not proven.
- Credits source after ADR 0236 O3 must be re-proven (unchanged forward dependency).
- Dormant adapter: nothing in the Worker imports this module. P11 is not authorized.

Documentation impact: [prediction model-input reference](../../reference/domain/prediction-model-input.md) (X2 section), this page, the [evidence registry](../README.md) and the [prediction evidence index](README.md). No ADR change, no Mermaid or architecture diagram change, no runbook change.

[Registry](../README.md). No production write is authorized.
