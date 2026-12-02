# AIR-712 S3: writer audit of the prediction fact tables (2026-12-02 UTC)

Offline code audit against `main` at `bd968f6`, with path and line references. No production read, no production write, no run of any operator. It repeats and extends the 2026-11-29 audit in [ADR 0229](../../adr/0229-ordinary-prediction-work-uses-the-proven-storage-key.md) decision 8, which named `worker.js` `saveJSON` as a potential unguarded sink. The question is whether any reachable code path writes `prediction_pointer`, `prediction_fingerprint` or `prediction_lineage` without the batch commit guard, because the commit fence of S3 only binds a writer that carries it, and a lease-epoch handover only stops an invocation that carries a guard.

## Writers of the three tables

Every statement in `src`, `scripts` and the repository's other source files that inserts, replaces, updates or deletes one of the three tables:

| Statement | Location | Reachable from production |
| --- | --- | --- |
| `INSERT ... INTO prediction_fingerprint` (upsert) | `src/prediction-d1.js:524`, inside `saveFingerprint` (line 511) | Yes, only through `saveMutable` |
| `DELETE FROM prediction_pointer`, `DELETE FROM prediction_lineage` | `src/prediction-d1.js:552-553`, inside `savePredictions` (line 538) | Yes, only through `saveMutable` |
| `INSERT INTO prediction_pointer`, `INSERT INTO prediction_lineage` | `src/prediction-d1.js:559`, `:563`, inside `savePredictions` | Yes, only through `saveMutable` |
| `INSERT INTO prediction_fingerprint`, `INSERT INTO prediction_pointer` | `scripts/local-d1.mjs:169`, `:178` | No. The module opens the local store only (header comment, lines 1-5) |
| `INSERT INTO prediction_pointer`, `INSERT INTO prediction_fingerprint` | `scripts/footer-memory-profile.mjs:110-111` | No. Synthetic fixtures in a temporary sqlite file (header comment) |

`src/offline-importer.js` (lines 616, 913, 926) only compares stored bodies with the importer's expected set. `src/film-history-sources.js:24` only reads. `src/prediction-repository.js` is the offline importer's own database, not this domain. `prediction_recovery_intent` is a different table, written by `src/prediction-recovery-intent.js`, and no recovery path writes a fact table: `src/admin/prediction-recovery.js`, `src/admin/prediction-recovery-intent.js` and `src/domain/prediction-recovery.js` contain no call to `saveJSON`, `saveMutable` or `putStoredJson`.

The two production writers both compare-and-swap the prediction authority generation (`FENCE_SQL`, lines 522 and 550), add the commit guard statement when the environment carries `COMMIT_GUARD` (`guardStatements`, line 28, spread at lines 523 and 551), and `savePredictions` also spreads the stage extras of the same batch (`extraStatements`, lines 530 and 566).

## Callers of `saveMutable`

`saveMutable` (`src/prediction-d1.js:642`) is reached from exactly three sites:

- `src/worker.js:1004`, inside the Worker's `saveJSON` (line 980). This is the generic mutable-key entry. A film key reaches it only if some caller passes `enrichment/films/<id>/fingerprint.json` or `.../predictions.json` to `saveJSON`.
- `src/enrichment.js:132`, which passes the profile key only. It cannot reach a fact table.
- Tests.

The callers that construct those two film keys, by searching `src` for `fingerprint.json` and `predictions.json`: `src/enrichment.js:3903` (through `writeFingerprint`, defined at line 4641, which calls `saveJSON` at line 4647), `src/enrichment.js:3930` (the prediction bundle), and read-only uses at `:414-415`, `:4726`, `:4734`, `:4821`, `:4827`. There is no other writer. `writeFingerprint` has a single caller, line 3903.

Both writing sites run inside `batchSubmitItem` (`src/enrichment.js:3870`) under `batchGuardedCommit` (line 3858) and pass the `guarded` environment, which carries `BATCH_COMMIT_GUARD` (`Symbol.for('iptv.prediction.commitGuard')`, line 3717), the same symbol as `COMMIT_GUARD`. The guarded environment is built where a runner holds the lease and the submit gate:

| Path | Location of the guarded environment |
| --- | --- |
| Ordinary batch submit | `src/enrichment.js:4028` (`guarded:{...env,[BATCH_COMMIT_GUARD]:{runId,epoch,token}}`) |
| Held-stage drain (the staged row's deletion commits in the same batch as the prediction through `COMMIT_EXTRA_KEY`) | `src/enrichment.js:4206` (the drain context, `drainBatchStage` at line 4196); the stage extras at line 4234 |
| Claimed start (manifest and run records, not fact tables) | `src/enrichment.js:3624`, `:3688` |
| Stage merge (a stage document, not a fact table; its guard has `token:null` by design) | `src/enrichment.js:4303` |

So the ordinary, held-stage and recovery paths all reach the fact tables, if at all, through `batchSubmitItem` with a guard. A recovery intent changes what `batchSubmitItem` is allowed to do; it does not write a fact table itself.

## Legacy guard and epoch handover boundary

A batch that carries a guard commits only while the lease row still names that run, epoch and gate token and has not expired (`guardStatements`, `src/prediction-d1.js:28-33`). A rollout that advances the lease epoch therefore makes every guarded in-flight batch commit nothing. This is proven by the new tests for epoch advance, reassigned gate, another run, expired lease and removed lease, on both writes (`tests/prediction-commit-fence.mjs`, section 2).

The handover does not stop an invocation that never carried a guard. The audit finds no such invocation in the code above: both writing sites receive `guarded` and are wrapped in `batchGuardedCommit`. That is a statement about this checkout. It does not cover a Worker version that is still running from an older deploy, which this audit cannot see.

## Result

No reachable unguarded writer of the three fact tables in `main` at `bd968f6`. The only generic sink, `worker.js` `saveJSON`, is reached with a fact key by no caller other than the two guarded sites. The activation of the commit fence (S4) is not blocked by this audit. If a later change adds a caller of `saveJSON` or `saveMutable` that can name a film fingerprint or predictions key, or a new statement against the three tables, the audit must be repeated before activation.

## What the S3 writer adds, and what it does not claim

`saveProven` (`src/prediction-d1.js`) is a separate entry from `saveMutable`. It requires a guard, a structured proof that the module validates and turns into SQL itself, and a prediction authority that is ready, in d1 mode and open for writes, and it never returns `handled:false` and never falls back to R2. `saveMutable` does not read a proof and is unchanged. No caller of `saveProven` exists in the Worker, the runner or any script, and `src/prediction-commit-fence.js` is not imported by the Worker.

Not claimed: cross-store atomicity (the immutable R2 body written before the batch may stay unreferenced after a refusal), protection against a writer that never carries the fence, or a replacement for the lease-epoch handover. The prediction and Film/Person generations are deliberately not bound by the proof, because they advance on every unrelated write and every identity input the proof used is bound by value; a test shows an unrelated write advancing the prediction generation does not refuse a proven write.

## Measured bounds of the fence

Offline, on the real migration chain and on a constructed maximum, from `tests/prediction-commit-fence.mjs` section 8. The domain's own limits apply (100 binds and 100 KiB per statement); no new cap was introduced.

| Proof | Statements | Max binds | Max bytes in one statement | Total bytes |
| --- | --- | --- | --- | --- |
| D6-A, one Film, two spellings | 11 | 5 | 595 | 4,268 |
| Complete coverage with one settled candidate | 14 | 5 | 750 | 5,821 |
| Constructed maximum: 15 spellings, 80-row history, 4 records, 8 candidates | 17 | 5 | 18,314 | 26,812 |

The statements are executed inside the batch that already exists; they add no round trip. The cost of each statement is an indexed lookup by primary key or by the `film_external_id` scheme and value index. The active-retirement predicate reads `tmdb_retirement_decision` by movie id and checks supersession with `supersedes_seq`, which has no index (noted in `src/film-aggregate.js`); that table holds owner decisions only. No timing was gated and none is claimed for production.

## Verification

`tests/prediction-commit-fence.mjs` runs both writes with a real guard and lease row. Disabling any one of the 14 predicates makes it fail. It covers moved identity, facts, ratings and settlement, real competing saves that advance the generation, a refused prediction that leaves the fingerprint, lineage and staged row unchanged, a successful prediction that settles its staged row in the same batch, and the typed refusals of the proof builder.
