# AIR-833: D1-native Predictions P3, canonical model-input adapter and material basis

Captured 5 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in only. No production read or write, no model, TMDB, sync or discovery call, no Task, flag, Access, lease, retry, D1 or R2 mutation, no schema change and no migration. AIR-748 and PR #1222 are untouched.

Scope: node P3 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (sections 5, 7, 14 to 16). Delivered **dormant**: `src/prediction-model-input.js` is imported by no runtime or script path (asserted by the test). The ordinary runtime reader is unchanged. Contract and field-by-field mapping: [reference](../../reference/domain/prediction-model-input.md).

## What was shown (rework after owner review, v2)

| Obligation (ADR 0245 / card / review) | Result |
| --- | --- |
| `modelMetadata` shape preserved, built by `film.id` through the canonical reader plus addressed synopsis/provenance reads | the eleven keys of the legacy builder; owner/reviewed/automatic title precedence, owner conflict, redirects and Person names come from `readFilms`, not a reimplementation |
| Persisted basis compatible with P1 (0062) | `year/runtime/synopsis/genres` digests = `film_metadata_field.value_digest` or NULL, raw `original_title`, `credits_signature` by `role:person_id`; no aggregate digest, no SHA in SQL |
| Source, missing, unknown and coverage documented and reported per field | `FIELD_SOURCES`, `state` and `proof` per field, `coverage.material/model/identity`; `explicit_absent` not produced (G1) |
| Torn read | revision token before, after and marker re-check; three deterministic interleavings each give `unknown` (`revision_moved`) with no basis; `assertCommittable` throws |
| No credit ceiling, failure isolation | 450-actor Film read and fingerprinted in full; a failing Film is `unknown` (`read_failed`), neighbours byte-identical |
| Metadata edit without EPG changes the basis (row 24); display-only and EPG do not (rows 23, 25) | year, runtime, synopsis, genres, original title, a new credit and an owner-tier synopsis change the basis; title, poster, URL, alias, Watchlist and real EPG rows do not; `modelInputDigest` still moves with the display title |
| Unknown and legacy preserved (row 26, adapter side) | absent or foreign stored basis, unbound or contradicted field, missing-then-present all compare `unknown`; a proven change stands; `observed_baseline` compares like `generated_with`; no role assigned |
| Bounded, addressed, canonical-only | statement count bounded; plans scan no real table; no availability, programme, ratings or prediction table is read |
| P0 harness | matrix rows 23 to 25 pass on this adapter; mutants (display in basis, ignored synopsis, ignored credits, EPG in input) each fail an assertion |

Tests: `node tests/prediction-model-input.mjs` (core suite). Mutation check run by hand: dropping the credits comparison fails `a new credit is a material change`.

## Limitations

- Offline evidence only: proves the adapter on the real migrated schema with seeded rows, not production conformance and not X2 (AIR-769 coverage of every field, mandatory before cutover).
- Gaps G1 to G5 of the reference are open; G5 lists the two interface points to confirm with P1 (NULL ambiguity, no signature version column).
- The revision token fences writers that bump `canonical_revision`; Person name revisions are display and not part of it.
- P0 matrix `delivery` values are unchanged; row 26 is proven on the adapter side only (the baseline is P10).
- Local sqlite does not reproduce D1 latency or limits; counters are statement counts.

Documentation impact: the reference page above, the [reference domain index](../../reference/domain/README.md), this page, the [evidence registry](../README.md) and the [prediction evidence index](README.md). No ADR change, no Mermaid or architecture diagram change.

[Registry](../README.md). No production write is authorized.
