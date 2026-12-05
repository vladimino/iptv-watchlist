# Prediction canonical model input and material basis

Status: **dormant** (AIR-833, node P3 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) sections 5, 7 and 14). Implementation: `src/prediction-model-input.js`. Nothing in the Worker imports it; the runner, the batch manifest and the queue builders still read the legacy film objects. P5 (planner), P6 (runner) and P10 (baseline) consume this contract. ADR 0245 stays normative: this page states how the adapter implements it and records the gaps. It is not a production-conformance claim.

## What it does

`readModelInputs(db, filmIds)` reads, by `film.id` only, the canonical Film facts and returns per Film the existing `modelMetadata` shape, a state per field, a coverage summary and the **material basis**. `buildModelInput(snapshot)` is the pure core and `compareBasis(stored, current)` the pure comparison. It writes nothing, reads no R2, programme, admission payload, watchlist, ratings or EPG table, and calls no network. A historical key (`tmdb_6950`, `21io`) is not accepted: it must be resolved to `film.id` by admission (ADR 0241) first, otherwise the read is refused with `prediction_model_input_invalid_id`.

The shape keeps the keys of the legacy `modelMetadata`: `id`, `letterboxdUri`, `tmdbUri`, `title`, `original`, `year`, `genres`, `synopsis`, `directors`, `actors`, `runtime`. `id` is `film.id` (the legacy work key is a historical spelling, not model input and not part of the basis). A missing scalar is `null`, a missing list is `[]`; the field state, not the value, says whether it was missing.

## Field-by-field source mapping

| Field (shape key) | Material (ADR 0245 decision 7) | Canonical source | Digest of the basis | Missing means |
| --- | --- | --- | --- | --- |
| `originalTitle` (`original`) | Yes | `film.original_title` | value digest of the stored text (no provenance row, gap G2) | NULL or blank |
| `year`, `runtime`, `synopsis`, `genres` | Yes | `film_metadata` column; provenance row `film_metadata_field` | `film_metadata_field.value_digest` when bound, else the value digest of the stored value (same contract: SHA-256 of the canonical JSON text) | no `film_metadata` row, NULL, blank or empty array |
| `directors`, `actors` | Yes (credits) | `film_person_credit` by `(film_id, role, ordinal)`; names from the effective person localization (`CREDIT_NAME_SQL`) | digest of the ordered `person_id` list; `film_metadata.people_version` rides beside it | no credit rows of that role |
| `localizedTitle` (`title`) | No | `film_dimension` localization (reviewed over provisional), else the original title | never in the basis | no localization and no original |
| `poster` | No | `film_metadata.poster` | never in the basis; not in the shape | - |
| source URLs (`letterboxdUri`, `tmdbUri`) | No | `film_metadata.url` (only `https://letterboxd.com/`), the single trusted non-conflicting TMDB claim in `film_external_id` | never in the basis | no URL or no single trusted claim |
| search aliases | No | not read | never in the basis | - |
| availability, shows, lanes, Watchlist membership, EPG publication | No (priority only) | not read at all | none | - |

The classification is ADR 0245 decision 7 verbatim (`classifyField`); an unclassified field throws, so a new field cannot reach the model input unclassified. Names of credited people are display (effective localization); the credit identity is `person_id`, so a transliteration change creates no work and a changed, added or removed credit does (an interpretation of the ADR table, which lists credits as material and localized display text as not).

### Field states

- `present`: the owning row was read and holds a usable value.
- `missing`: the owning row was read (or the Film has no such row) and holds no value. This is **not** proof that the fact does not exist.
- `unknown`: the read of the fact failed, or its provenance row contradicts the stored value (`provenance_mismatch`). It is never fresh and never stale by itself; the value the model would read is still reported.
- `explicit_absent` (proven absence) is **not produced**: no canonical source records it today (gap G1), and the adapter never infers it from an empty value.

Per Film the record also gives `filmFound` (a Film that does not exist is `filmFound: false`, never created), `metadataRowPresent`, and `coverage.material` (`present`, `missing` and `unknown` field names out of the seven). Coverage reported here is the runtime coverage of the rows read; it is **not** proof of X2 (AIR-769 metadata coverage for every `modelMetadata` field), which remains mandatory before cutover.

## Material basis and the two freshness levels

`basis` is `{basisVersion, fields:{<material field>:{digest, state}}, credits:{peopleVersion}, digest}`. It carries **no role**: the version that was generated records it as `generated_with`, P10 as `observed_baseline`; this module never assigns one and never writes it. `digest` is the comparison key over the seven material field digests and the basis version; display fields, EPG data and `peopleVersion` are not in it (`peopleVersion` is recorded for diagnostics and indexed comparison by P2, and a bump with identical credits creates no work).

Two digests keep the two levels of decision 7 apart:

- `modelInputDigest`: over everything the model is shown (including the display title and URIs). It serves the batch-level input check (`inputHash`, `filmInputHash`) for work in flight and moves with a display edit, as the existing check does.
- `basis` / `materialInputDigest`: material fields only. It serves the freshness of a committed version and does not move with a display-only edit or an EPG publication.

`compareBasis(stored, current)` returns `same`, `changed` or `unknown` with the changed and unknown fields:

- a stored basis that is absent or has another `basisVersion` is `unknown` (`no_recorded_basis`): a legacy version is neither fresh by claim nor stale by that fact;
- a field that is `unknown` on either side keeps the comparison `unknown` unless another field is proven different, and a proven difference stands (`changed`);
- present to missing and missing to present are changes;
- the role of the stored basis does not change the comparison, so a later change is detected against an `observed_baseline` exactly as against `generated_with`.

Already-proven staleness (ADR 0245 decision 7 B1 case 1) is evaluated by P10 before any baseline is written. This module exposes per-field `tier`, `observedAt` and `updatedAt` of the provenance row for that purpose; `originalTitle` and credits have no recorded change time (G2, G3).

## Access pattern and bounds

Per chunk of 50 Films (`FILM_CHUNK`, an engineering batch size, not a limit) the adapter runs five statements, each addressed by `film_id IN (SELECT value FROM json_each(?))`: `film` with `film_metadata`, `film_metadata_field` (absent schema is tolerated), `film_person_credit` with the effective person name, `film_dimension` localization, `film_external_id` TMDB claims. Every real table is reached through its primary key or the `(film_id, role, ordinal)` index (query plans are asserted). Cost depends on the Films asked for, never on the catalog size. Credit rows are read with a per-chunk row budget; a result above it is refused whole (`prediction_model_input_too_large`) instead of truncated. A failed read is a typed refusal (`prediction_model_input_unavailable`) and never a partial record, and there is no fallback to a whole document.

## Known gaps (recorded, not closed by a permanent projection)

- **G1** No canonical source records proven absence of a field or of credits.
- **G2** `film.original_title` has no `film_metadata_field` row, tier or change time.
- **G3** Credits have no per-Film credit version or change time beyond the nullable `film_metadata.people_version`.
- **G4** `film_metadata_field` covers year, runtime, synopsis, poster, url and genres only, and exists only when migration 0049 is applied; without a row the digest is computed from the stored value with the same contract.

Closing G1 to G3 on the enrichment side belongs to AIR-769 (ADR 0244 decision 11); P3 reuses a per-Film version or digest when it exists and does not introduce a competing metadata authority.

## Verification

`tests/prediction-model-input.mjs` (core suite): real migrated schema, every field and state, edit without EPG, display-only and Watchlist changes, owner tier, unknown and legacy provenance, statement set and query plans, typed refusals, dormancy, and the P0 cases of matrix rows 23 to 25 on this adapter plus mutants. Evidence: [AIR-833 P3 evidence](../../evidence/prediction/air-833-p3-model-input-adapter-2026-12-05.md).
