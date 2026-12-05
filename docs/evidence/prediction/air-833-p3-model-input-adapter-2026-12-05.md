# AIR-833: D1-native Predictions P3, canonical model-input adapter and material basis

Captured 5 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in only. No production read or write, no model, TMDB, sync or discovery call, no Task, flag, Access, lease, retry, D1 or R2 mutation, no schema change and no migration. AIR-748 and PR #1222 are untouched.

Scope: node P3 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (sections 5, 7, 14 to 16). Delivered **dormant**: `src/prediction-model-input.js` is imported by no runtime or script path (asserted by the test). The ordinary runtime reader is unchanged. Contract and field-by-field mapping: [reference](../../reference/domain/prediction-model-input.md).

## What was shown

| Obligation (ADR 0245 / card) | Result |
| --- | --- |
| `modelMetadata` shape preserved, built by `film.id` from `film`, `film_metadata`, `film_metadata_field`, `film_person_credit` and effective localization | the eleven keys of the legacy builder, same order; values asserted on the real schema |
| Source, missing, unknown and coverage of every field documented and reported | `FIELD_SOURCES`, per-field `state`, `coverage.material`; `explicit_absent` is deliberately not produced (G1) |
| Metadata edit without EPG changes the material basis (row 24) | synopsis, year, runtime, genres, original title, a new credit and an owner-tier synopsis each change the per-field digest and the aggregate key |
| Display-only and EPG create no work (rows 23, 25) | localized title, poster, source URL and Watchlist membership leave the basis equal; `modelInputDigest` (batch-level check) still moves with the display title |
| Unknown and legacy provenance preserved (row 26, adapter side) | an absent or foreign stored basis, an unreadable field and a provenance row that contradicts the stored value compare `unknown`; a proven change stands over an unknown field; `observed_baseline` compares like `generated_with`; no role is ever assigned |
| No fallback to whole documents; bounded indexed access | five statements per chunk of 50 Films (120 Films = 15 statements), one more Film in the catalog adds none; tables read are the canonical Film and Person tables; no programme, admission, watchlist, ratings or EPG statement; query plans scan no real table |
| Typed refusals | historical key, failed read and credit budget exceeded each refuse with a typed code, never a partial record |
| P0 harness | the 16 cases of matrix rows 23, 24 and 25 (`input:edit:*`, `input:no_epg_dependency`) pass on this adapter (not the oracle); three mutants (display in basis, ignored synopsis, EPG in input) each fail a case; the B1 cases (P10) stay `not_delivered` |

Tests: `node tests/prediction-model-input.mjs` (core suite). Mutants run by hand against the module (display title in the aggregate key; `year` dropped from it) are each caught by an assertion.

## Limitations

- Offline evidence only: it proves the adapter on the real migrated schema with seeded rows, not production conformance and not X2 (AIR-769 metadata coverage of every field, mandatory before cutover). Real runtime coverage gaps are reported by the adapter per Film, not assumed away.
- Gaps G1 to G4 of the reference are open for the Enrichment owner; none was closed with a private projection.
- P0 matrix `delivery` values are unchanged (the harness has no delivered state); rows 23 to 25 are proven by the adapter test above, row 26 only on the adapter side (the baseline is P10).
- Local sqlite does not reproduce D1 latency or limits; counters are statement counts.

Documentation impact: the reference page above, the [reference domain index](../../reference/domain/README.md), this page, the [evidence registry](../README.md) and the [prediction evidence index](README.md). No ADR change, no Mermaid or architecture diagram change.

[Registry](../README.md). No production write is authorized.
