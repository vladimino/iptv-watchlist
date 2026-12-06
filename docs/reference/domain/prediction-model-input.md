# Prediction canonical model input and material basis

Status: **dormant** (AIR-833, node P3 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) sections 5, 7 and 14). Implementation: `src/prediction-model-input.js`. Nothing in the Worker imports it; the runner, the batch manifest and the queue builders still read the legacy film objects. P5 (planner), P6 (runner) and P10 (baseline) consume this contract. ADR 0245 stays normative: this page states how the adapter implements it and records the gaps. It is not a production-conformance claim.

## What it does

`readModelInputs(env, filmIds)` returns, per `film.id`, the existing `modelMetadata` shape, a state per field, coverage, and the **material basis** in the exact representation P1 persists (`film_prediction_basis`, migration 0062). `buildModelInput(snapshot)` is the pure core, `persistedBasisOf(record)` the columns to store, `assertCommittable(record)` the commit guard and `compareBasis(stored, current)` the pure comparison. It writes nothing, reads no R2, programme, admission payload, ratings or EPG table, and calls no network. A historical key is not accepted: it must be resolved to `film.id` by admission (ADR 0241) first.

Identity, redirects, the effective display title, typed external ids and resolved Person names come from the **canonical reader** (`readFilms`, `src/canonical-read-model.js`): owner evidence with its authority proof, reviewed over automatic precedence, `owner_conflict`, redirect and cycle outcomes, the marker generation check. This module re-implements none of that. It adds only the facts that reader does not carry (synopsis, poster, per-field provenance rows) and the basis. The reader's own `in_watchlist` flag is read and ignored.

The shape keeps the legacy `modelMetadata` keys: `id`, `letterboxdUri`, `tmdbUri`, `title`, `original`, `year`, `genres`, `synopsis`, `directors`, `actors`, `runtime`. `id` is `film.id` (the legacy work key is a historical spelling, not model input and not in the basis). A missing scalar is `null`, a missing list `[]`; the field state, not the value, says whether it was missing.

## Field-by-field source mapping

| Field | Material (decision 7) | Canonical source | Basis representation (P1 column) | Missing means |
| --- | --- | --- | --- | --- |
| `originalTitle` | Yes | `film.original_title` via `readFilms` | raw text (`original_title`) | NULL or blank |
| `year`, `runtime`, `synopsis`, `genres` | Yes | `film_metadata`; provenance row `film_metadata_field` | `year_digest`, `runtime_digest`, `synopsis_digest`, `genres_digest` = the field row `value_digest` when the row binds the stored value, otherwise NULL | no `film_metadata` row, NULL, blank or empty array |
| `directors`, `actors` | Yes (credits) | `film_person_credit` via `readFilms`; names are the resolved canonical Person name | `credits_signature` = `role:person_id` joined by `|` in (role, ordinal) order, NULL when none or unreadable | no credit rows of that role |
| `localizedTitle` (`title`) | No | effective localization of `readFilms`, else the original title | never | none and no original |
| `poster` | No | `film_metadata.poster` | never | not in the shape |
| source URLs | No | `film_metadata.url` (letterboxd.com only), the typed TMDB external id | never | no URL / no trusted claim |
| search aliases | No | not read | never | - |
| availability, shows, lanes, Watchlist membership, EPG publication | No (priority only) | not used | never | - |

`FIELD_SOURCES` and `KNOWN_GAPS` carry the same table in code, and `classifyField` throws for an unclassified field. Credit **identity** is `person_id`; the credited name is display. A transliteration or name change creates no work, an added, removed or re-ordered credit does. `film_metadata.people_version` is a format stamp and is reported in `coverage.identity` only, never in the key.

### Field and proof states

- `state`: `present`; `missing` (read, no value; **not** proof the fact does not exist); `partial` (credits: some credited people have no usable name, which is usable coverage, not identity); `unknown` (read failed, provenance row contradicts the stored value, owner conflict).
- `proof` of a basis field: `bound` (a field row binds the stored value), `unproven` (a value is stored, no row binds it; digest NULL, a computed digest is a diagnostic only), `missing`, `raw` (original title), `signature` (credits), `unknown`.
- `explicit_absent` is **never produced**: no canonical source records proven absence (G1).

`coverage` separates `material` (present / missing / unknown names), `model` (what the model is actually given, with the reason, e.g. `no_metadata_row`, `no_credits`) and `identity` (credit identity counts, `peopleVersion`), so a Film whose credits exist but whose names are unusable is not reported as having no credits.

## Material basis and the two freshness levels

`basis` is `{contract:'prediction_basis/v1', yearDigest, runtimeDigest, synopsisDigest, genresDigest, originalTitle, creditsSignature, proof}`. There is **no aggregate digest and no role**: the version that was generated records `generated_with`, P10 records `observed_baseline`; this module assigns and writes neither, and never backdates one. No SHA is computed in SQL; comparison is by column in SQL (`IS NOT`) or by `compareBasis`.

- `modelInputDigest`: over everything the model is shown. It serves the batch-level check (`inputHash`, `filmInputHash`) for work in flight and moves with a display edit, as the existing check does (decision 7 level 1).
- the basis: material fields only. It serves committed-version freshness and does not move with a display edit or an EPG publication (level 2).

`compareBasis(stored, current)` returns `same`, `changed` or `unknown` with the changed and unknown fields. A NULL is never read as equal to a present value; it equals NULL only where the current read **proves** the field missing.

- no stored basis, or a different contract: `unknown` (a legacy version is neither fresh nor stale by claim);
- current `unknown` or `unproven`: that field is `unknown`;
- stored NULL against a bound digest: `unknown`, not `same`;
- a proven change stands over an unknown field; the role of the stored basis does not change the comparison.

Already-proven staleness (decision 7, B1 case 1) is evaluated by P10 before a baseline is written; the module exposes per-field `tier`, `observedAt` and `updatedAt` for that.

## Coherence

The reads are separate statements, so a coherent record is proven, not assumed. The film revision token (`canonical_revision`, bumped in the same atomic batch as every canonical Film writer) is read before the canonical read, again after the last addressed read, and the authority marker is checked once more. A record is `stable` only if the token is equal at all points. A moved token produces a typed `unknown` record (`revision_moved`) with **no basis**; `assertCommittable` throws for it, so it can never be committed as `generated_with` or `observed_baseline`, and the caller retries. The token fences every writer that bumps `canonical_revision`; it is not a claim about a writer outside that contract, and Person name revisions (display) are not part of it. Tests prove each interleaving deterministically (before the canonical read, between it and the addressed reads, after the addressed reads).

## Access pattern and bounds

Films are read in chunks of 50 (`FILM_CHUNK`, an engineering batch size, not a limit). Per chunk: the canonical reader, plus three addressed statements (`film_metadata`, `film_metadata_field`, the revision token twice), each by `film_id IN (SELECT value FROM json_each(?))` and reached through a primary key or index (plans asserted). The count does not scale per Film beyond the canonical reader's own fixed-size chunks.

There is **no credit ceiling**: a large cast is read and fingerprinted in full. A failure in a chunk is isolated: the chunk is read again one Film at a time, the failing Film becomes `unknown` (`read_failed`, with the error code) and its neighbours are served unchanged. Typed refusals: redirected, redirect cycle, identity conflict, not found, invalid id, and the canonical gate errors (generation moved, not authoritative, held). No fallback to a whole document.

## Known gaps (recorded, not closed by a permanent projection)

- **G1** No canonical source records proven absence of a field or of credits.
- **G2** `film.original_title` has no `film_metadata_field` row, tier or change time.
- **G3** Credits have no per-Film credit version or change time.
- **G4** `film_metadata_field` covers year, runtime, synopsis, poster, url and genres, and exists only with migration 0049; without a binding row a stored value is `unproven`.
- **G5** The persisted representation follows P1 (#1286) as written. Two interface points need P1 to confirm or amend: NULL does not distinguish absent from unknown (the adapter never reads NULL as equal to a present value), and the contract has no version column for the signature format. Neither blocks this dormant delivery.

G1 to G4 on the enrichment side belong to AIR-769 (ADR 0244 decision 11); P3 introduces no competing metadata authority.

## Verification

`tests/prediction-model-input.mjs` (core suite): real migrated schema, every field and proof state, edits without EPG, display-only, EPG and Watchlist rows present, owner tier, unknown and legacy provenance, deterministic torn-read interleavings, large cast and per-Film failure isolation, statement bounds and query plans, forbidden-table scan, dormancy, and the P0 cases of matrix rows 23 to 25. Evidence: [AIR-833 P3 evidence](../../evidence/prediction/air-833-p3-model-input-adapter-2026-12-05.md).
