# Runner and submit contract on film.id (dormant, node P6 of ADR 0245)

Module: `src/film-prediction-runner.js` ([AIR-886](https://trello.com/c/vkjZoEgb), [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decisions 7, 8, 10, 14, 15 and 16, Accepted). Built on the relational repository of [P2](film-prediction-repository.md), the computed selection planner of [P5](film-prediction-selection.md), the canonical material-input adapter of P3 (`src/prediction-model-input.js`) and the existing lease, migration-control, marker, stage, manifest and outbox builders. Offline proof: `tests/film-prediction-runner.mjs`; evidence: [AIR-886](../../evidence/prediction/air-886-p6-runner-submit-2026-12-10.md).

**Status: dormant.** No Worker file, route, script, reader or MCP tool imports it (asserted), it names no table of the 0064 schema (it reaches them only through the repository) and it has no R2 or network call. The legacy runner (`src/enrichment.js`, the queue document) is untouched and remains the live path until P11 activates this one and P12 retires it.

## What it is and is not

One run on canonical `film.id`: `start`, `hold`, `submit` and `complete`. It is **not** a queue, a second fence, a lease writer, a selector or a validator of its own. Everything it needs is injected: `planner` (P5 `select` and `inspect`), `readInputs` (P3 batch input reader), `contracts` (the **legacy** pure validators `deriveFingerprintSource`, `fingerprintIssues`, `predictionIssues`, `assessmentIssues`, `pickPrediction`, `callerFailureIssues`, `callerFailureClaim`, so P0 parity is parity with the live submit), `compat` (the ADR 0035 verdict per film: `{verdict:'generate'}` or `{verdict:'reuse', eventId, hash, schema}`; anything else skips the film as `compat_unknown`; a reuse that does not match the stored, not invalidated generation of that film skips it as `reuse_invalid`) and `cutover` (the P11 film_id marker provider). Start, stage review, hold validation and submit pin the live input with `compareBasisProof`: canonical identity regrouping is same, a real edit is stale, an unproven credits witness is stale.

## Authority seam (P11)

The film_id cutover marker is the one row of migration 0109 (`createServingCutover` of `src/film-prediction-serving.js` implements the provider; nothing wires it yet). Every entry re-reads `cutover.read()` and requires `{state:'open', keyScheme:'film_id'}` plus the auxiliary D1 marker; the generation is pinned on the run, so a moved or closed authority is `authority_moved` / `authority_closed` with zero writes. An in-batch SQL guard on that marker is a P11 obligation (the table is not here).

## Run lifecycle

- **Order of writes.** `start` writes the create-only manifest first (guarded by the lease, without requiring a run row), then elects the run record. A crash between the two is recovered by the next `start` of the same run, which adopts the stored manifest; a run record never exists without its manifest.
- **Predecessor.** Never named by the caller: it is derived from the run family (`latest=1`). A foreign (non film_id) open predecessor is `predecessor_foreign`. Unhealed retries of the predecessor are healed first; it is then closed `partial` / `lease_lost_recovered` with `recoveredByRunId`, under the **successor's** lease, with a revision compare-and-set, the not-superseded guard and its stop Event row in the same batch.
- **In-batch run guard.** Every Film commit carries `fence.runOpen`, a statement proving in the same batch that the run is still `running` and not recovered, so a `complete` or recovery that raced a submit makes the commit fail as `run_finished`.
- **`start` pins.** The profile must equal the context profile; planner ending, recovery/ordinary shares, per-film input digest, persisted basis, observed pointer, fingerprint mode and reuse, the cutover generation and a `manifestHash` are in the manifest. Before writing, the inputs, pointers and `planner.inspect` are re-read; any movement is `selection_moved` with zero writes. Stage rows prepared under another profile or contract are dropped; the rest are `transferable`.

## Entries

| Entry | Contract |
| --- | --- |
| `start({runId,size,context,profile,lease,dryRun})` | As above. `dryRun` and `idle` write nothing; a replay returns the stored manifest and writes nothing. |
| `hold({runId,lease,items})` | At most 10 items and 56 KiB. Validates with the legacy contracts against the manifest pins; failures are reported, not staged. A held row is never replaced by another digest (`idempotency_collision`). |
| `submit({runId,lease,items \| useHeld})` | Per-film receipts record kind, version, input digest, **item digest** (prediction, fingerprint content, assessment, reuse) and the issuing `generatedAt`. The same item digest is a replay, a different one is `idempotency_collision` (also inside the crash window, where the stored version is rebuilt from its stored `generatedAt` and compared). Commit-time re-read gives `stale_input` / `input_unavailable` / `not_eligible` / `stale_owner` / `pointer_moved` without consuming an attempt. A held drain accepts only this run's rows or transferable rows whose pins equal the manifest. Duplicate film ids in one request are refused. Per-film exceptions are isolated; the answer reports the writes actually made. |
| failures and `retryHeal` | A validation failure is saved on the run first (`kind`, `itemDigest`, `failedAt`, `validation`, `healed:false`, run mark `retryHeal:'pending'`), then written as a retry row with a pointer compare-and-set; `stale_owner` / `pointer_moved` marks it healed with `obsolete`. The mark is cleared only when **all** failures are healed; `complete` and the next `start` heal all of them. A failed film cannot be resubmitted successfully inside the same run. |
| `complete({runId,lease,reason})` | Heals all failures, then one terminal transition with its single Event outbox row in the same batch; a repeat writes nothing. Event counters come from receipts (added = created, updated = recalculated). |

## Settlement window, marker seam and exact identity (review round 2)

- **Intent → commit → receipt.** A submit first records, under a run-revision CAS, a durable *intent* per Film (`pending[filmId]`: item digest, input digest, version id, kind, generatedAt) and its failures; then each Film commits in its own guarded batch; then the receipt replaces the intent. Success and failure of one Film are mutually exclusive through that revision CAS. Before any terminal transition (`complete` and the predecessor recovery) `reconcile` verifies each intent against the manifest and a primary-key read of the named version pair (`repository.readVersionPairs`; no scan by `run_id`), promotes it to its exact receipt (so an exact terminal replay is read-only and accepted, a changed binding is `idempotency_collision`), and the terminal batch carries `repository.versionPairsCountGuard`: a commit landing after that read fails the close. An issued intent is never overwritten: an identical retry finds the intent, promotes it to its receipt when the named version exists (a lost response) or is refused `settlement_in_flight`; every Film commit carries `fence.runOpen.intent` (the exact `pending[filmId].versionId`), so a commit without its authorized intent is refused in its own batch. A thrown or `unavailable` commit is an unknown outcome and keeps its intent (`outcome:'unknown'`); only definite refusals drop it. Reconcile accepts a version only with the intent's run id. A version that merely carries the run id, with no recorded intent, is never counted, and intents without a manifest block the terminal transition. The single terminal Event therefore counts every committed Film.
- **Mandatory marker seam.** `cutover` must provide `guard(generation)` returning `{condition, binds}`: a scalar `SELECT` that is 1 only while the film_id marker is open at that generation (P11 supplies the real SQL). The runner puts it into the batch of **every** write: the manifest, the run record, the stage (hold and drops), the retry write and the Film commit (`fence.gate`). No P11 schema or activation is delivered here.
- **Stage and run state.** Stage writes of a hold and every drop carry the run-open guard, so a `complete` that raced a hold leaves no new stage work on a terminal run. A transferable row is authorized only by its exact `(filmId, itemDigest, heldByRunId)` triple recorded in the manifest (`transferableStage`) plus equality of its basis and reuse choice with the manifest entry; a film the run recorded as failed is never drained from the stage.
- **Adoption.** An adopted or replayed manifest is accepted only for the same invocation (profile, contract, lease epoch, cutover generation); otherwise `manifest_conflict`. A start never overwrites an existing run row.
- **Failure identity.** The failure digest covers the original submitted content (kind included), so two different invalid bodies with the same issues are not an exact replay. A malformed caller failure claim is `invalid_input` (nothing recorded). A validation failure is recorded and consumes an attempt only after the live input, owner, pointer and eligibility checks; a stale film is reported and records nothing. `saveRetry` observes the exact retry row (`observedRetry`) so a concurrent retry transition is never overwritten.
- **Manifest pins.** The manifest hash covers the full planner traversal (ids, ending, recovery and ordinary shares, tail, unfilled, skipped migration), the invocation size and epoch, and the transferable stage identities. A reuse must name the film's authorized occurrence (the one its current version is bound to, or the pointer's current generation) and pins the stored fingerprint prompt version and the Worker-derived confidence assessment, which is also stored on the version (`confidenceAssessment`, from the legacy assessor).
- Typed refusals now also carry the writes made before the refusal (`wrote`).

## Typed refusals

`invalid_input`, `payload_too_large`, `lease_lost`, `gate_lost`, `run_not_found`, `run_finished`, `run_recovered`, `authority_closed`, `authority_moved`, `selection_unknown`, `selection_moved`, `retry_heal_pending`, `predecessor_foreign`, `manifest_conflict`, `stage_full`, `idempotency_collision`, `not_in_manifest`, `input_digest_mismatch`, `unavailable`.

## Model view (AIR-891, dormant)

`src/film-prediction-model-view.js` turns a stored manifest into what the model reads, part by part (`envelope`, `profile`, `contract`, one part per `film`), so no single tool result grows with the run. The stored manifest is the runner's pin: it carries no profile body, schema contract or stored fingerprint, and its `expected` and `basis` pins are not for the model. The view reads the profile version and the pinned fingerprint occurrence (both immutable) on each call, stores nothing, and refuses (`input_unavailable`, `stale_input`) instead of substituting. A film part is the legacy manifest's film without `lane`, plus `inputDigest`. Offline proof and sizes: `tests/film-prediction-model-view.mjs`. Nothing imports it.

## Seams and what is not delivered

`src/film-prediction-runner-providers.js` (dormant) supplies the input reader, the compatibility verdict and the observation seam; nothing imports it.

Lease issuing (P17e/P11), the film_id marker and its in-batch guard (P11), the owner facts behind the planner (P8 re-key), reader integration (P17e), retirement of the legacy runner and queue (P12) and any live activation. Nothing here authorizes a production operation.

## Observation seam and invocation (review round 4)

`createFilmPredictionRunner({..., observation})` requires `observation.read({context,profile}) -> {recoveryRevision,providerRevision}` (opaque printable strings, 1 to 128 characters) naming the state of the recovery and provider relations the selection depends on. `start` pins them (opening and closing read, `selection_moved` if they differ, `observation_unavailable` if missing or malformed) and so do the manifest and its hash; `hold` and `submit` refuse with `observation_moved` (detail `recovery` or `provider`, no write) when they have moved; adoption and replay report `manifest_conflict` (`observation`). `start` requires the typed `invocation` `{task,argumentHash,parts:{index,total},readiness:'ready'}` (task `[A-Za-z0-9_.:-]{1,64}`, 64-hex argument hash, `1<=index<=total<=100`, at most 2048 bytes), pinned the same way. The separate `evidence_json` of the exact reused occurrence is authoritative over inline evidence when the pinned confidence assessment is computed.

## Run and manifest identity

A run pins the `manifestHash` and run id it was created under. Every entry point that uses the stored manifest (`hold`, `submit`, `complete`, successor recovery of a predecessor) first applies one check: the manifest must carry the run's id and exactly the run's pinned `manifestHash`. A valid, internally consistent manifest that is not the run's own is refused with `manifest_conflict` / `run_pin` before any intent is reconciled, promoted or dropped and before a terminal Event is emitted; the refusal writes nothing and keeps the pending intents. No new storage or hash protocol is involved.

The check sits at the entry boundary, before any write: `complete` and successor recovery apply it (on each fresh run revision) BEFORE `healRetries` or any run persist, and the same-run `start` replay applies it next to its pin comparison. A pending retry heal under a mismatched pin therefore refuses `manifest_conflict`/`run_pin` with zero writes; restoring the pin restores the heal and the recovery.

## Statement cost (AIR-891)

D1 charges and limits by `rows_read`, so a statement over many Films reads each fact relation once:

- A provider relation may carry a `full` form (one pass over its source) beside the `keyed` one. Statements that visit the whole catalog use `full`; named Films (`inspect`), the recovery driver and the flat Cold partitions keep keyed lookups. The availability pass serves both Hot and earliest start.
- The content policy relation is one table with a `CASE`; title and synopsis normalization runs only in the branches that need text, behind a `LIMIT -1 OFFSET 0` barrier so SQLite cannot copy the replace chains into every reference.
- `inspect` reads the named Films only; `diagnostics` compares the stored synopsis digests of predicted Films first and reads facts for the differing ones alone. Named Films are one bound JSON value, at most 500 per statement, so the statement text does not grow with their number (D1 limits a statement to 100,000 bytes).
- A carried publication (`withStarts:false`, the pinned run not yet certified) has no `full` form of the availability relation: Hot stays keyed there, so the rows-read saving of the single availability pass does not apply to it.

A whole-catalog selection page is still proportional to the catalog (the planner orders by computed facts): see the [measured numbers](../../evidence/prediction/air-891-selection-rows-read-2026-12-25.md). `tests/film-prediction-selection-rows-read.mjs` caps them at a tenth of production shape. No migration or index is involved.

## film.id runtime at the `film_id` route

[`src/film-prediction-runtime.js`](../../../src/film-prediction-runtime.js) composes the planner, the runner and their providers; `src/enrichment.js` routes `prediction_batch_start`, `_manifest`, `_hold`, `_submit`, `_heartbeat` and `_complete` to it when the serving marker says `film_id`. An unreadable marker refuses with `prediction_route_unreadable`; there is no fallback to legacy.

- The answers keep the legacy shape, so the Scheduled Task prompt does not change. A canonical Film id is spelled with `--` for `:` on the wire; the Worker fills `inputDigest` from the stored manifest.
- `dryRun` of a submit is read-only (no lease, gate, run or storage write): the item validators against the stored manifest, `already_current` for a settled Film, `not_in_manifest`, and `liveInput` from the Film's current input digest.
- A repeat of the live run's start with the same Task label or `invocationKey` and the same arguments returns that run (`start_pending` before its manifest is stored); other arguments answer `task_args_mismatch` / `key_args_mismatch`. `capacity.remainingPercent: 0` answers `quota` and takes no lease.
- Refused: a pinned dry-run start (`pin_not_served`: the film.id planner has no pinned selection), and manifest `part=item` (`item_not_served`: a held item of this runner is committed from the stage by `prediction_batch_submit` with `useHeld`, never handed back to the model).
- Not adapted: queue refresh, `enrichment_queue`, the queue and pipeline status routes and the run telemetry of the legacy runner. The computed queue status of P17d answers only its own consumers.
- The bulk readers of the legacy route read the serving marker once per operation plus one closing re-check.
- Observation tokens name the authority each selection relation is read from, not its data revision; per-Film input, pointer and basis are re-pinned at commit.
- The canonical material-change fact compares stored year, runtime, synopsis and genres digests; credits and original title are not compared.
- A planner verdict of a Film that has no present prediction is `stale` and never a migration.
- A Film with unknown eligibility (no metadata, or a content policy the stored text cannot decide) is never selected and never blocks a start. When the ready Films do not fill the batch, the selection ends `unknown` (not `exhausted`) and the start still runs them, listing those Films in `unknownEligibility` (at most `size` of them). The MCP and HTTP `batch_start` answers carry the list as `unknownEligibility` (wire ids) when it is not empty: started (whole, envelope and rejoin), dry run and `idle`.
- Any other `unknown` selection ending (a failed read, a Film the planner cannot classify) makes the start refuse `selection_unknown`.
