# Runner and submit contract on film.id (dormant, node P6 of ADR 0245)

Module: `src/film-prediction-runner.js` ([AIR-886](https://trello.com/c/vkjZoEgb), [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decisions 7, 8, 10, 14, 15 and 16, Accepted). Built on the relational repository of [P2](film-prediction-repository.md), the computed selection planner of [P5](film-prediction-selection.md), the canonical material-input adapter of P3 (`src/prediction-model-input.js`) and the existing lease, migration-control, marker, stage, manifest and outbox builders. Offline proof: `tests/film-prediction-runner.mjs`; evidence: [AIR-886](../../evidence/prediction/air-886-p6-runner-submit-2026-12-10.md).

**Status: dormant.** No Worker file, route, script, reader or MCP tool imports it (asserted), it names no table of the 0064 schema (it reaches them only through the repository) and it has no R2 or network call. The legacy runner (`src/enrichment.js`, the queue document) is untouched and remains the live path until P11 activates this one and P12 retires it.

## What it is and is not

One run on canonical `film.id`: `start`, `hold`, `submit` and `complete`. It is **not** a queue, a second fence, a lease writer, a selector or a validator of its own. Everything it needs is injected: `planner` (P5 `select` and `inspect`), `readInputs` (P3 batch input reader), `contracts` (the **legacy** pure validators `deriveFingerprintSource`, `fingerprintIssues`, `predictionIssues`, `assessmentIssues`, `pickPrediction`, `callerFailureIssues`, `callerFailureClaim`, so P0 parity is parity with the live submit), `compat` (the ADR 0035 verdict per film: `{verdict:'generate'}` or `{verdict:'reuse', eventId, hash, schema}`; anything else skips the film as `compat_unknown`; a reuse that does not match the stored, not invalidated generation of that film skips it as `reuse_invalid`) and `cutover` (the P11 film_id marker provider).

## Authority seam (P11)

The film_id cutover marker is P11's and does not exist yet. Every entry re-reads `cutover.read()` and requires `{state:'open', keyScheme:'film_id'}` plus the auxiliary D1 marker; the generation is pinned on the run, so a moved or closed authority is `authority_moved` / `authority_closed` with zero writes. An in-batch SQL guard on that marker is a P11 obligation (the table is not here).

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

## Typed refusals

`invalid_input`, `payload_too_large`, `lease_lost`, `gate_lost`, `run_not_found`, `run_finished`, `run_recovered`, `authority_closed`, `authority_moved`, `selection_unknown`, `selection_moved`, `retry_heal_pending`, `predecessor_foreign`, `manifest_conflict`, `stage_full`, `idempotency_collision`, `not_in_manifest`, `input_digest_mismatch`, `unavailable`.

## Seams and what is not delivered

Lease issuing (P17e/P11), the film_id marker and its in-batch guard (P11), the owner facts behind the planner (P8 re-key), reader integration (P17e), retirement of the legacy runner and queue (P12) and any live activation. Nothing here authorizes a production operation.
