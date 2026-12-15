# Predictions P8 shadow operator (offline)

**Not a production procedure.** [`src/prediction-shadow-operator.js`](../../src/prediction-shadow-operator.js) is dormant: no Worker, route, script or tool imports it, and `runOfflineCycle` writes only when the caller passes `commit: true` on handles that caller injected. This page authorizes no ENABLE, no corpus read, no shadow write and no marker change. The live operation is [AIR-926](https://trello.com/c/5osYjpA7) under its own owner GO. The protocol it runs is the [shadow backfill contract](../reference/data/prediction-shadow-backfill.md).

## What the cycle does

1. **Pin.** `readInventoryIdentity` on the injected legacy handle, plus the caller's mapping digest and the compatibility provider pin, become `sourcePinOf`. A different inventory is a different token.
2. **Dry-run.** The real loader `dryRun` and `baselineCountsOf`. A problem (`loader_incomplete`, `loader_coverage_unproven`, `loader_rows_unbalanced`, `loader_p4_unbalanced`) returns at phase `review` with no operation and no write.
3. **Bind.** `snapshotToken`, `operationBinding` and `baselineReceiptOf` on the measured counts. `goTemplate` names the digests an owner GO would have to repeat. It authorizes nothing. The limits in the binding (`pageLimit`, `maxPages`, and any `maxWriteStatements` / `maxGroupRows` / `maxGroupBytes` / `coverageSteps`) are the only budgets; a different budget is a different operation.
4. **Plan.** One `planHistoricalImport` per canonical Film. A fenced key (`film === null`) is counted and not imported. A refused or blocked plan returns at phase `plan` and is not composed. `composeImportPlans` keeps `recovery.claimable: false`.
5. **Commit, only when asked.** `importHistorical` one Film at a time. A refusal stops that Film; films already written stay. The next attempt is a replay, not a regeneration.
6. **Acknowledge and catch up, only when asked.** `consumeJournal` with `ackLedger` over `prediction_shadow_ack`. The first acknowledgement is the activation point. Later journal groups whose family is `fingerprint`, `pointer`, `lineage` or `retry_or_hold` are replanned for the named `film.id`. `recovery_intent` and `stage` are recorded as deferred (`recovery_family_not_in_0064`, `aux_stage_not_inventoried`) and write no row. A blocked replan throws before the acknowledgement of that batch moves.

A resume passes the **same** `operation` and `receipt`. Rebuilding the token after the journal has moved produces another binding, and the cycle reports `binding_mismatch` instead of acknowledging under it.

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

G4 remains open: recovery intent, cohort and revision rows are mapped and not applied, and a reconciliation observation that later changes is reported (`reconciliation_decision_changed`) rather than rewritten.
