# Prediction canonical model input and material basis

Status: **dormant** (AIR-833, node P3 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) sections 5, 7 and 14). Implementation: `src/prediction-model-input.js`. Nothing in the Worker imports it; the runner, the batch manifest and the queue builders still read the legacy film objects. P5 (planner), P6 (runner) and P10 (baseline) consume this contract. ADR 0245 stays normative: this page states how the adapter implements it and records the gaps. It is not a production-conformance claim.

## What it does

`readModelInputs(env, filmIds, {creditPage})` returns, per `film.id`, the existing `modelMetadata` shape, a state per field, coverage, and the **material basis** in the exact representation P1 persists (`film_prediction_basis`, [#1286](https://github.com/vladimino/iptv-watchlist/pull/1286), installed by migration 0064). `buildModelInput(snapshot)` is the pure core, `persistedBasisOf(record)` the columns to store, `basisFromRow(row)` the stored side, `assertCommittable(record)` the commit guard, `assertBatchInput(record)` the batch-input guard and `compareBasis(stored, current)` the pure comparison. It writes nothing, reads no R2, programme, admission payload, ratings, alias or EPG table, and calls no network. A historical key is not accepted: it must be resolved to `film.id` by admission (ADR 0241) first.

Nothing of the canonical policy is re-implemented here. Identity and the retirement ledger come from the catalog identity seam, redirects from `resolveRedirects`, the display title from `displayTitles`, Person names from `displayPersonNames`:

| Concern | Shared seam | What it checks |
| --- | --- | --- |
| Identity | `catalogFilmIdentityProofs` (`src/canonical-catalog-reader.js`, bulk form of `catalogFilmIdentityBridge` and `catalogStartedFilm`, sharing their predicates) | not a redirect source; every tmdb/letterboxd claim of the Film trusted and non-conflicting, one value per scheme; no other Film and no untrusted or conflicting row claims either value; no active retirement of its movie id (an owner restore supersedes it); `canonical_identity` agrees with its trusted TMDB claim. A Film with no external claim is `ok` (its identity is `film.id`) |
| Redirects | `resolveRedirects` | redirected, cycle, too deep |
| Display title | `displayTitles` | owner evidence with its authority proof, reviewed, automatic, `owner_conflict` |
| Person names | `displayPersonNames` (`src/canonical-read-model.js`, the Person counterpart of `displayTitles`, without a filmography) | the same precedence, resolved in bounded batches |

Refusals are typed and carry no basis: `redirected`, `redirect_cycle`, `identity_conflict` (with `detail`: `claim_conflict`, `claimed_elsewhere`, `canonical_identity_disagrees`), `retired` (`tmdb_retirement`). An ambiguous TMDB claim is a refusal, not a silent `missing`. The test proves each answer equal to the bridge and to the started-Film reader on real fixtures, and that an owner restore makes the Film ready again.

The shape keeps the legacy `modelMetadata` keys: `id`, `letterboxdUri`, `tmdbUri`, `title`, `original`, `year`, `genres`, `synopsis`, `directors`, `actors`, `runtime`. `id` is `film.id`. A missing scalar is `null`, a missing list `[]`; the field state, not the value, says whether it was missing.

## Field-by-field source mapping

| Field | Material (decision 7) | Canonical source | Basis columns (P1) | Missing means |
| --- | --- | --- | --- | --- |
| `originalTitle` | Yes | `film.original_title`; diagnostic ranked proof from `film_dimension.identity.provenance_json.titleSource` (AIR-933) | `original_title_state`, raw `original_title` (proof is diagnostic only) | NULL or blank |
| `year`, `runtime`, `synopsis`, `genres` | Yes | `film_metadata`; provenance row `film_metadata_field` | `<f>_state`, `<f>_digest` (SHA-256 of the canonical JSON of the stored value), `<f>_digest_source` (`field_row` when a row binds the stored value, else `value`) | no `film_metadata` row, NULL, blank or empty array |
| `directors`, `actors` | Yes (credits) | `film_person_credit`, paged by (role, ordinal); names from `displayPersonNames` | `credits_state`, `credits_signature` = `role:person_id` joined by `\|` in (role, ordinal) order; `credits_people_version` diagnostic | no credit rows |
| `localizedTitle` (`title`) | No | `displayTitles`, else the original title | never | none and no original |
| `poster` | No | `film_metadata.poster` | never | not in the shape |
| source URLs | No | `film_metadata.url` (letterboxd.com only), the identity seam's TMDB id | never | no URL / no trusted claim |
| search aliases, availability, shows, lanes, Watchlist membership, EPG publication | No | not read | never | - |

`FIELD_SOURCES` and `KNOWN_GAPS` carry the same table in code, and `classifyField` throws for an unclassified field. Credit **identity** is `person_id`; the credited name is display. A transliteration or name change creates no work, an added, removed or re-ordered credit does.

### States

- Fact state (`*_state`): `present`, `missing` (read, no value; **not** proof the fact does not exist), `unknown` (read failed, or the provenance row contradicts the stored value). A value column is NULL exactly when the state is not `present`, which the P1 table enforces by CHECK. `explicit_absent` is never produced (G1).
- Field state in a record also has `partial` for credits whose names are partly unusable; `coverage` separates `material`, `model` (what the model is given, with reasons) and `identity` (credit identity counts, `peopleVersion`).
- `proof` (diagnostic): `bound`, `unproven` (stored value, no provenance row: digest source `value`, no authoritative provenance claimed; or an original title with no readable `titleSource`), `missing`, `ranked` (original title with a readable `titleSource` carrier — source name is reported, never rewritten as TMDB when the carrier is owner/dictionary/reviewed), `signature`, `unknown`. Material `compareBasis` and `modelMetadata.original` ignore ranked proof; same-value attestation does not move `modelInputDigest`.

## Material basis and comparison

`persistedBasisOf(record)` is exactly `BASIS_COLUMNS`: `basis_version` (1) and the state/digest/source columns above. There is no aggregate digest and no role: the version that was generated records `generated_with`, P10 records `observed_baseline`; this module assigns and writes neither. No SHA is computed in SQL. A test round-trips the output through the **actual `film_prediction_basis` table installed by migration 0064** (every CHECK and the immutability triggers; fresh generation ids, never DELETE), for both roles, and fails if a P1 column changes.

`compareBasis(stored, current)` returns `same`, `changed` or `unknown` with the facts. Per fact from the two states: a stored or current `unknown` (or an invalid state, or a present state with no digest) is `unknown`; present against missing either way is `changed`; missing against missing is `same`; present against present compares the digests of the **stored value**, whatever the source. So an unchanged value that lost or never had a provenance row is `same`, a real edit with no provenance row is `changed`, a stored `unknown` followed by `missing` is not equal, and a proven change stands over an unknown fact. A stored row of another `basis_version`, or no stored basis, is `unknown` (a legacy version is neither fresh nor stale by claim). The role does not change the comparison. P1's SQL prefilter proves `same` only for `field_row` digests equal to the current field row, an equal raw title and an equal signature; every other candidate is decided by `compareBasis`.

`modelInputDigest` (decision 7 level 1) is over everything the model is shown and serves the batch check (`inputHash`, `filmInputHash`); the basis serves committed-version freshness (level 2). A display edit moves the first, not the second.

## Coherence: two guarantees

1. **Material basis (`stable`).** Read at the start (the opening revision token is read BEFORE the Film row, so a title can never be stamped with a newer token than the one it was read under) and again after the last read: the Film revision token (`canonical_revision`, bumped atomically by every canonical Film writer), the typed identity read-set (claims, redirect, retirement ledger, `canonical_identity`) and the `film_person` marker. Any movement gives a typed `unknown` (`revision_moved`, `identity_moved`) with no basis and `assertCommittable` throws, so it is never eligible as `generated_with` or `observed_baseline`. Identity is fenced by the actual read-set, not by a promise that a writer bumps the Film revision: the append-only retirement ledger and a competing claim are tested without any revision bump.
2. **Batch input (`inputCoherent`).** Additionally the revisions of the credited Persons (read per Film before that Film's names, with no name cache shared across Films) and the owner-review marker generation, because resolved names and the title are display, not material. A moved display leaves the record `ready` with a committable basis but `inputCoherent: false`, `modelInputDigest: null` and `assertBatchInput` throws: a stable material basis is not a coherent batch input.

Tests drive the interleavings deterministically through the real writers (`mutateFilm` credits, original title and claims; `recordLocalizationSources` for a Person name) at the points (immediately before the first revision query, between the opening token and the Film row, before the first Person revision query, between the Person revision and name reads, between two Films sharing a Person, before the first statement, after the opening witnesses, after the addressed reads). A writer outside the canonical writers is not fenced (G5). P2/P6 commit CAS remains separate.

## Access pattern and bounds

Films are read in chunks of 50 (`FILM_CHUNK`, an engineering batch size, not a limit). Per chunk: redirects, the identity seam (fixed statements), addressed `film`, `film_metadata`, `film_metadata_field` and revision statements by `film_id IN (SELECT value FROM json_each(?))`, the titles, and the first credit page of every Film in one window statement. Per Film: further keyset credit pages `(role, ordinal)` while a page is full (`CREDIT_PAGE` 200, option `creditPage` 1..1000), Person names in batches of 80, and the Person revision witness. No Film's cast is read in one statement, and none is truncated or capped. Cost depends on the Films asked for, never on the catalog size (asserted), and the plans scan no real table (the one exception is the shared retirement predicate's `NOT EXISTS` over the owner's append-only ledger, evaluated only for retire rows of the asked movie ids).

Failure isolation: a failure that belongs to one Film (a credit page, names, the Person witness) makes that Film `unknown` (`read_failed`, with the error code: an honest incomplete result) and leaves its neighbours byte-identical; a failing chunk statement is retried Film by Film. One Film's redirect ancestry that exceeds the owner fan-in makes only its **title** `unknown` (typed reason `canonical_read_owner_fanin`); its material basis and its neighbours are served. A failure of the shared authority (marker not open or moved, owner evidence unreadable) fails the whole call closed. There is no fallback to a whole document.

## Known gaps (recorded, not closed by a permanent projection)

- **G1** No canonical source records proven absence of a field or of credits.
- **G2** `film.original_title` has no `film_metadata_field` row, tier or change time; its **material** basis remains the raw text (`BASIS_VERSION` 1). Catalog Enrichment core now attests a verified TMDB `original_title` through the existing receipted `writeFilmFacts` path (`source=tmdb`, `titleSource` carrier; AIR-933) without a second title store or an extra TMDB request. P3 reads `titleSource` as diagnostic ranked proof (`ranked` / `unproven` / `missing` / `unknown`) and never treats legacy `titleSource=tmdb` alone as proof of a TMDB `original_title` observation. Population coverage of Films already processed before AIR-933, and X2 acceptance, remain separate observations; protected owner/dictionary/reviewed values stay ranked as their own source.
- **G3** Credits have no per-Film credit version or change time.
- **G4** `film_metadata_field` covers year, runtime, synopsis, poster, url and genres, and exists only with migration 0049; without a binding row the digest is computed from the stored value (source `value`).
- **G5** Coherence is fenced for the canonical writers (revision token, identity read-set, Person revisions, owner-review generation). A writer outside them, or an owner-review entry written in place inside one marker generation, is not fenced.
- **G6** Credit rows carry no source or completeness, but Catalog Enrichment already persists the complete expected credits plan as durable chunk rows (`catalog_enrichment_state.expected_json`: digest, total, items; epoch; superseded slots). P3 does not consume that witness, so a cast bounded by a legacy path reads `present` like a complete one and its later completion is a material credits change (AIR-897). No new fact or schema is implied.
- **G7** The typed settlement of Catalog Enrichment (`catalog_enrichment_state`) is not an input of the adapter: a Film whose parts settled with nothing to store reads `missing`, the same as a Film never enriched. Refines G1 (AIR-897).

G1 to G4 on the enrichment side belong to AIR-769 (ADR 0244 decision 11); P3 introduces no competing metadata authority.

## X2 coverage disposition (AIR-897, 11 Dec 2026)

The external gate X2 of ADR 0245 is **open**. The reader side is proven field by field; AIR-933 delivers the Enrichment writer path and the P3 diagnostic `titleSource` binding for `original`, but population coverage of already-processed Films and credits completeness (G6, G7) are not closed by that code alone, and no live coverage was measured (L0 only). The dated per-field matrix (PASS, GAP, UNPROVEN), the writer inventory, the verifications still needed (actual pair coverage, digest-bound field proof, residual original-title attestation) and their authorization boundary are in the [AIR-897 evidence](../../evidence/prediction/air-897-x2-model-metadata-coverage-2026-12-11.md) and the [AIR-933 offline evidence](../../evidence/catalog-enrichment/air-933-g2-original-title-tmdb-core-2026-12-12.md). Until then, `ready` in a record means the canonical read was coherent, not that the Film's metadata coverage is complete. Credits will have another source after ADR 0236 O3 and must be re-proven then. The bounded read-only envelope for the observations (O1 as a scalar-only population audit with the identity-eligible subset deferred, O3 diagnostic), the offline traces of the `original` and EPG credits paths, and the O2 alignment with the D8b census are in the [observation envelope](../../evidence/prediction/air-897-x2-observation-envelope-2026-12-12.md); nothing in it is authorized or run. X1 (the canonical catalog identity cut-over) is reused through the shared seam without a dependency on its merge.

## Verification

`tests/prediction-model-input.mjs` (core suite): real migrated schema, every field and state, identity states equal to the single-Film seams, edits without EPG, display-only, EPG and Watchlist rows present, owner tier, the P1 round trip, deterministic interleavings through real writers, paged and large casts, group against single equality, per-Film failure and fan-in isolation, fail-closed shared authority, statement bounds and plans, forbidden-table scan, dormancy, the P0 cases of matrix rows 23 to 25, and the X2 coverage cases (section 11b: reader non-consumption of the enrichment settlement, capped then completed credits, unnamed credited Person, bound versus unproven versus mismatching provenance). Evidence: [AIR-833 P3 evidence](../../evidence/prediction/air-833-p3-model-input-adapter-2026-12-05.md), [AIR-897 X2 evidence](../../evidence/prediction/air-897-x2-model-metadata-coverage-2026-12-11.md).
