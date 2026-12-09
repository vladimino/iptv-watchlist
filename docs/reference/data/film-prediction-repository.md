# Relational Predictions repository (dormant, node P2 of ADR 0245)

Module: `src/film-prediction-repository.js` ([AIR-882](https://trello.com/c/FzNjqCGH), [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), Accepted). Schema: `migrations/0064_film_predictions_relational.sql` ([schema contract](d1-schema.md#relational-predictions-model-keyed-by-filmid-schema-v64-applied-7-dec-2026-under-air-873)). Offline proof: `tests/film-prediction-repository.mjs`; evidence: [AIR-882](../../evidence/prediction/air-882-p2-dormant-repository-2026-12-09.md).

**Status: dormant.** No Worker file, route, script, planner, runner, submit path or reader imports or names the module (asserted by name and by import closure from the Worker entries). The legacy authority (`prediction_pointer`, `prediction_fingerprint`, `prediction_lineage`, `prediction_queue`, `prediction_profile`, the R2 bodies) keeps serving unchanged. Importing the module changes nothing; a caller must hand it a D1 binding. The only edit to a live module is the exported `leaseGuardStatement` in `src/prediction-d1.js`, the byte-identical statement the legacy writer already builds, so the repository is fenced by the same lease, epoch and gate check and not by a copy.

## What it is and is not

It is the reads by canonical `film.id` and the guarded atomic D1 batches that ADR 0245 sections 2, 3 and 7 to 11 describe, over the eleven tables of 0064. It is not a second mutable authority, an alias-key owner, a queue, a storage snapshot, the comparator (P4), the selection planner (P5), the read facade (P17), the importer or baseline (P8, P10), the runner (P6) or the merge and split lifecycle. It never creates a Film and never accepts a key that is not `film:*` (a `tmdb_<n>` or historical storage key is resolved by the admission path first and is only the evidence column of a reconciliation row).

## Reads (indexed, by `film.id`, no scan)

`readCurrent(filmIds)` reads N Films as one D1 batch of three keyed statements per chunk of at most 200 ids (`json_each` on the primary keys of `film`, `film_redirect` and `film_prediction_pointer`); 450 Films are three batches and nine statements, and the cost of five Films does not grow with the catalog. The chunk size is an engineering batch size, not a limit. Per Film it returns one typed outcome:

| `state` | Meaning |
| --- | --- |
| `present` | A current version: `versionId`, the exact **bound** generation (`boundGenerationId`, hash, schema), the independent **current usable** generation (`currentGenerationId`), the outcome columns and `payloadSha256` |
| `conflict` | The pointer is marked `conflict` with its `reason` (no current version); the kept generation reference is reported |
| `absent` | A complete indexed empty result for a canonical Film |
| `redirected` | The id is a retired source of `film_redirect`; `to` names the survivor. It is not read as a Film of its own |
| `unknown_film` | No `film` row (or not a `film:*` id) |
| `unknown` | The owning read failed. A failed read is never `absent` |

`readFilm(filmId)` adds the exact version (its payload digest is verified on every read; a mismatch is `unknown`), the bound generation and the independent current generation with their content, the assessment, the `generated_with` and `observed_baseline` basis of each owner, the lineage window, the retry row and the first page of reconciliation rows. Also exact: `readVersion`, `readGeneration`, `readGenerationsByContent`, `readLineage`, `readRetry`, `readReconciliation` (keyset pages) and `readProfile`. The lineage window is the existing retention value (80 newest rows, `HISTORY_WINDOW`, equal to the legacy `PREDICTION_HISTORY_LIMIT`); `total` counts every evidence row, and no row is ever deleted. `READ_STATEMENTS` is exported and every statement has `EXPLAIN QUERY PLAN` evidence in the test.

## Writes (one guarded batch per Film)

Every write takes the caller's `fence`: a non-empty list of the **existing** guards, all of the form `UPDATE prediction_domain_cas SET ok=(...)` (lease, epoch and gate through `leaseGuardStatement`, the migration-control writer guard `writerGuardStatement`, any generation compare-and-set). A write without a fence, or a fence statement that is not such a read-only condition, is refused before anything is sent (`fence_required`, `fence_not_a_compare_and_set`). The batch then carries, in order: the fence, the **owner guard** (the Film exists and is not the source of a redirect), the **pointer guard** (the pointer is still what the caller read: `absent`, `conflict`, or `present` at the same version and current generation), the inserts, the pointer move, the lineage row of the replaced version (after the move, because the schema refuses a lineage row for the current version), the retry-row delete and the caller's staged-row delete. Any failed condition or statement rolls the whole batch back, so a refusal leaves no row behind. The refusal is classified afterwards by a read: `stale_owner`, `pointer_moved`, or `fence_lost`.

| Operation | Effect |
| --- | --- |
| `recordGeneration` | One new generation **occurrence** (origin `submit`: run, input digest, explicit discriminator, recorded stamp, `generatedAt`) with its content row (deduplicated by hash) and its own `generated_with` basis. When a pointer exists it moves only `current_fingerprint_generation_id`; the version stays current. A Film without a pointer gets none (a pointer needs a version); the caller binds the next version to the returned event id |
| `commitVersion` | Version, optional assessment (at most 3,000 bytes), `generated_with` basis, a new or referenced generation, pointer move (a conflict marker is cleared by the success), lineage `superseded` (or the caller's reason) of the replaced version, retry delete and staged-row delete, atomically |
| `invalidateGeneration` | The one legitimate attribute mutation: `invalidated_at`, NULL to a value, for the named occurrence only. Replay keeps the first timestamp |
| `markConflict`, `appendLineage`, `recordReconciliation` | The pointer becomes `conflict` and the replaced version lineage `conflict_evidence`; one lineage row of a stored non-current version; append-only reconciliation rows. The decision is the reconciler's (P4); the repository stores it |
| `saveRetry`, `clearRetry` | The ADR 0152 control state (`attempts`, `retry_at`, `failed_at`, `kind`, `last_run_id`, validation summary). A successful `commitVersion` deletes it in its own batch |
| `saveProfile`, `readProfile` | A D1-native profile version: a header and bounded chunk rows (at most 32,768 bytes, on code point boundaries), no R2 key, `active` written 0 (dormant; the legacy `prediction_profile` stays the only active-profile authority until the P11 marker). Reads reassemble and verify digest, size and chunk count; a mismatch is `unknown`, never a partial body |

**Idempotency and immutability.** A row that already exists is an exact replay (reused, nothing written, `outcome: replay`) or a collision (`idempotency_collision`, fail closed, nothing written). Compared: the submit identity `(run, Film, input digest, discriminator)` with hash, versions, `produced` and `generatedAt`; the content body and digest; the version columns, payload digest, assessment and basis; reconciliation rows and profile headers. An independent regeneration of identical content is a new occurrence (a new run or discriminator), never a content-equality collapse. The payload digest is computed here and compared with any digest the caller gives (`payload_digest_mismatch`). A stored version becomes current again only through the reconciler (`version_exists_not_current`). A new version cannot bind to a generation of another Film, an unknown one or an invalidated one (`binding_mismatch`); the schema's composite foreign keys are the second line.

**Redirect, merge and split.** Ownership moves by `film_redirect`; the repository rewrites no version, generation, basis or reconciliation row. A writer holding a stale owner is refused (`stale_owner`) by the pre-read and, for a race, by the owner guard in its own batch. Reads of a retired id answer `redirected`; after a split the same id answers `present` again with its original versions.

**Bounds.** A statement carries at most 100 bound parameters and 100 KB (`BIND_LIMIT`, `STATEMENT_BYTES`, equal to the legacy writer's constraints); a payload that does not fit is `payload_too_large`, never a truncation. The fingerprint content bound is the schema's 12,000 characters. There is no row cap, no stop ceiling and no statement-count ceiling invented here; a commit has a fixed statement shape whatever the catalog size. The Worker subrequest allowance that bounds a very large reconciliation page is a concern of the caller (P4, P8).

**Basis.** The repository stores exactly the `BASIS_COLUMNS` of the P3 adapter (`persistedBasisOf` / `assertCommittable`) with basis version 1 and checks the state, digest and source coherence the schema enforces; a row of another version is not written. It writes `generated_with` only; the observed baseline is P10.

## Typed refusals

`invalid_input`, `fence_required`, `fence_not_a_compare_and_set`, `stale_owner`, `pointer_moved`, `fence_lost`, `idempotency_collision`, `payload_digest_mismatch`, `payload_too_large`, `binding_mismatch`, `version_exists_not_current`, `generation_not_found`, `concurrent_commit` (a unique key was taken between read and commit: re-read and retry), `constraint_violation`, `unavailable`. A refusal is a returned value `{ok: false, refusal, detail}` and never leaves a partial write.

## Retirement and what is not delivered

This node adds no compatibility layer and retires nothing yet: the legacy readers and writers keep their authority until P11, and each one is retired by its own card (ADR 0245 decision 12). Not delivered here: the comparator and reconciler (P4), the selection planner (P5), the runner and submit contract (P6), the read facade and reader migration (P17), the shadow backfill and baseline (P8, P10), the cutover (P11). The schema is applied inertly in production (AIR-873); this repository has no live caller, so no production row is written or read through it, and this document claims offline and dormant conformance only.
