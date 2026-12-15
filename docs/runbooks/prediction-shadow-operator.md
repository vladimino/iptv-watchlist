# Predictions P8 shadow operator (offline)

**Not a production procedure.** [`src/prediction-shadow-operator.js`](../../src/prediction-shadow-operator.js) is dormant: no Worker, route, script or tool imports it, and `runOfflineCycle` writes only when the caller passes `commit: true` on handles that caller injected. This page authorizes no ENABLE, no corpus read, no shadow write and no marker change. The live operation is [AIR-926](https://trello.com/c/5osYjpA7) under its own owner GO. The protocol it runs is the [shadow backfill contract](../reference/data/prediction-shadow-backfill.md).

## What the cycle does

1. **Pin.** `readInventoryIdentity` on the injected legacy handle. `readMappingDigest` is called and must be a function; if it differs from `mappingDigest` the cycle returns `mapping_moved` and writes nothing.
2. **Dry-run.** One loader pass through the reconciler and `baselineCountsOf`. A problem (`loader_incomplete`, `loader_coverage_unproven`, `loader_rows_unbalanced`, `loader_p4_unbalanced`) or a page holdpoint returns with `receipt: null` and no write. The checkpoint resumes the next pass.
3. **Bind, without a receipt.** A complete proven pass binds `snapshotToken` and `operationBinding`. `completedReceipt` and `goTemplate` run only after a later confirming pass has the same manifest and the same counts. The limits in the binding are the only budgets; a different budget is a different operation (`snapshot_moved`, no write).
4. **Stored ack before writes.** If `prediction_shadow_ack` already holds this pass, its `binding_digest` must equal the supplied operation. A mismatch returns `binding_mismatch` and writes nothing. Catch-up keeps that operation; it does not mint a new token from counters the journal has already moved.
5. **Import, only when asked, and only with the reviewed operation.** `commit: true` without that operation is `operation_required` and writes nothing. `planHistoricalImport` then `importHistorical`, including a guard-only replay. A write resumes only from an import checkpoint of the same operation, and the stored version id of each earlier Film must still be the one read back. A read-only review checkpoint is `checkpoint_kind`. Before the receipt, the completed write pass must show the reviewed manifest and proven coverage, and each Film must read back as the disposition just written (present version id, conflict or absent). A page budget returns `holdpoint` with film ids, holder digests and those dispositions, no bodies retained, no receipt and no ack. A later consume checks the caller artifact against that digest index.
6. **Acknowledge, only when asked.** `consumeJournal` writes the activation-point ack only with that receipt. A later group is applied onto the snapshot artifact the caller passes back (`snapshotItems`). A fingerprint event is applied only when its evidence invalidates a generation hash that artifact holds. `pointer`, `lineage` and `retry_or_hold` stop as `change_unproven` until they can be composed the same way. `recovery_intent` and `deletion` stop as `unresolved_family`. `stage` and the auxiliary families stop as `outside_scope`. A stop throws before any statement returns, so the ack does not move. `recovery.claimable` stays false.

A resume of an import page passes the same `operation` and the import checkpoint. A resume of catch-up passes the snapshot artifact and its digest index. The stored operation token stays the baseline identity when live inventory counts move; the delta is the journal group. A fingerprint, pointer or lineage row that names `r2_key` and `content_sha256` is applied only when the retained object hashes to that digest. Sibling chunks are reassembled before that check. A historical `evidence.filmId` is resolved through the pinned mapping.

## Stop, recovery, readback

Stop on `plan_blocked`, `replan_refused`, `binding_mismatch`, `ack_unknown`, `applied_vector_invalid`, `applied_vector_mismatch`, `generation_out_of_order`, or any status other than `acknowledged_to_watermark` that the consumption report names (`holdpoint`, `resource_limited`, `refused`, `journal_moved`, `binding_changed`, `coverage_incomplete`). `cutoverReady` is always false.

Recovery is forward reconciliation from the stored `prediction_shadow_ack` row of that pass: read it, resume `consumeJournal` with the same operation, and do not delete shadow rows. There is no destructive rollback and no automatic retry.

Readback of an offline cycle: one ack row, `binding_digest` and `baseline_receipt` equal to the template, `applied_main/aux/recovery` equal to the closing counters when the status is `acknowledged_to_watermark`, and the shadow pointer count equal to the films the plan marked written. Costs are `dry.loader.work` and `consume.report` (pages, rows, bytes, statements). They are measurements of the injected fixture, not of the production corpus.

## Live preflight this page does not replace

Before any live dry-run or shadow write, AIR-926 still has to read, under its own authorization:

- the live control row, both authority markers, the three stream counters and the journal high-water;
- ENABLE (L2) and its read-back, before the first snapshot;
- a dry-run of the real corpus whose counts are reviewed before the shadow-write GO;
- an exact binding of that reviewed dry-run. An offline manifest, receipt or count is not that binding.

G4-A: recovery records are proven against the existing 0024 family in place (`covered_in_place`, never written by the import); the operator still refuses a batch that claims recovery coverage (`recovery_claim_refused`) until the separate producer repair is delivered. G5-A: with the staged decision-history table a changed decision is appended; without it a changed observation stays `reconciliation_decision_changed`. Both schema candidates are staged and unnumbered; apply is a separate gate.
