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

`saveProven` (`src/prediction-d1.js`) is a separate entry from `saveMutable`. It requires a guard, a structured proof that the module validates and turns into SQL itself, and a prediction authority that is ready and in d1 mode (the marker's `writes` value, open or held, is not part of that rule; see the authority paragraph below), and it never returns `handled:false` and never falls back to R2. `saveMutable` does not read a proof and is unchanged. No caller of `saveProven` exists in the Worker, the runner or any script, and `src/prediction-commit-fence.js` is not imported by the Worker.

**Partial evidence is refused at the write boundary.** The writer does not trust a supplied relation; it re-derives each one from the evidence in the proof: the authorized set from the Film's own claim rows and the retire and restore ledger (the complete D1 set of both is compared at commit, so a truncated list cannot match the store), the seed set against the authorized set, the index roots and the records they reach (the closure over the hop edges, at most four records), the candidates (the index aliases that point at a reached record, minus the Film's own seeds), the candidate pairs and their settlement on another Film, and the request's owner reaching the survivor through the redirect rows. The alias witnesses and hop edges are carried per record by the S2c token. What this does not do: it does not reparse the link index in SQL and it is not an attestation against a hostile caller. A caller that fabricates a consistent witness for a record whose etag is bound can still pass; the etag, the index and the records are bound to the store, the relations among them are not independently re-read.

**Bound facts.** The pointer, fingerprint and lineage rows of every authorized spelling, the selected key included, are compared as sets with body identity (`r2_key`, `content_sha256`), the stamp and the mutable version attributes read by currentness, denial and reuse: for a pointer the taste profile version and hash, the fingerprint hash, the fingerprint schema version, the prediction prompt version and the predicted rating; for a fingerprint the hash, schema and prompt versions, `invalidated_at` and the stored features (whose provenance fields are outside the immutable body); for a lineage row the predicted rating, the taste profile version and the fingerprint hash. Not bound, on purpose: `display_json` of a pointer and of a lineage row, a projection of the verified body that no decision reads (a test shows a display-only change does not refuse). A pointer in the proof must carry the body verification of S2b.

**Authority and generations.** The batch binds prediction mode d1, Film/Person d1/open and the ratings marker d1/open at the bound generation. The prediction marker's `writes` column is the import fence of the r2 mode and is not part of the rule that serves the domain ([ADR 0162](../../adr/0162-d1-only-authority-retire-rollback-toolchain.md) decision 1): `mode` d1 with `writes` held is the normal state after activation, so the reader (`src/prediction-identity-reader.js`) and the writer accept both values and never defer or refuse on `held`. This corrects the first delivery (2026-12-02, `b9c659e`), which required `open` and would have refused every proven write on the production marker. The real holds are unchanged: the Film/Person and ratings cutover holds, a marker that is not d1, the lease the guard names, identity, coverage, versions, the profile generation and the generation compare-and-swap. Tests run the reader, the coverage qualification and both guarded saves on a d1/held marker, and show a flip of `writes` mid-read is neither a hold nor a movement. A prediction (not a fingerprint) also binds the profile generation it was made under, so a profile that moved after the proof refuses the write. The prediction and Film/Person generations are deliberately not bound: they advance on every unrelated write, and every identity input the proof used is bound by value. Tests show an unrelated prediction generation advance does not refuse a proven write, while a real competing save under the same Film does.

Not claimed: cross-store atomicity (the immutable R2 body written before the batch may stay unreferenced after a refusal), protection against a writer that never carries the fence, or a replacement for the lease-epoch handover.

## Measured bounds of the fence

Offline, on the real migration chain and on a constructed maximum, from `tests/prediction-commit-fence.mjs` section 14. The domain's own limits apply (100 binds and 100 KiB per statement); no new cap was introduced.

| Proof | Statements | Max binds | Max bytes in one statement | Total bytes |
| --- | --- | --- | --- | --- |
| D6-A, one Film, two spellings | 11 | 5 | 801 | 5,128 |
| Complete coverage with one settled candidate | 14 | 5 | 801 | 6,681 |
| Constructed maximum: 16 spellings, 80-row history, a 2 KB feature projection, 4 records, 8 candidates | 17 | 5 | 24,333 | 35,955 |

The statements are executed inside the batch that already exists; they add no round trip. The cost of each statement is an indexed lookup by primary key or by the `film_external_id` scheme and value index. The active-retirement predicate reads `tmdb_retirement_decision` by movie id and checks supersession with `supersedes_seq`, which has no index (noted in `src/film-aggregate.js`); that table holds owner decisions only. No timing was gated and none is claimed for production.

## Verification

`tests/prediction-commit-fence.mjs` runs both writes with a real guard and lease row. Mutation check, 24 mutants each run in an isolated copy with an unmutated control that must pass first (a run whose control fails is discarded): disabling any one of the 14 predicates, the profile generation clause, the version attributes, or any of the eight relation checks of the writer makes it fail. A first run of this check on 2026-12-02 was invalid because the copies lacked a support file and failed on their own; the control exists for that reason, and two relation checks (the pairs derived from the candidates, and the seed set against the authorized set) then showed as untested and got their own regressions. It covers moved identity, facts, versions, ratings and settlement, real competing saves that advance the generation, a refused prediction that leaves the fingerprint, lineage and staged row unchanged, a successful prediction that settles its staged row in the same batch (after a fresh proof of the now-unique holder), truncated and altered proofs, and the typed refusals of the proof builder. It also holds the writer's small copies of the candidate-pair and settled-elsewhere rules equal to the aggregate's on a matrix.
