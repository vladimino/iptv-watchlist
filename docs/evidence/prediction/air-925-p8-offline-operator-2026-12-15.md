# AIR-925 — Predictions P8 offline operator

| | |
| --- | --- |
| Date | 15 Dec 2026, offline |
| Scope | Dormant `src/prediction-shadow-operator.js` on the real migration chain (including 0064, 0068 and 0075) with a legacy-writer-shaped fixture of one Film. No production read or write, no ENABLE, no corpus read, no flag, no Scheduled Task. |
| Proof | `tests/prediction-shadow-operator.mjs` |

## What was shown

- A dry review builds a balanced baseline, a verified snapshot token, one operation binding and a typed baseline receipt, and writes no shadow row and no acknowledgement.
- The same pin produces the same binding. An unbalanced loader result does not become an operation.
- `commit: true` imports one Film through the guarded writer and acknowledges the activation point in `prediction_shadow_ack`. A second cycle is a replay: no new version row, the same ack row.
- A later fingerprint journal group is replanned and acknowledged. A blocked replan leaves the acknowledgement and the version rows unchanged. After the plan succeeds, forward reconciliation acknowledges that group.
- A `recovery_intent` group is recorded as deferred (`recovery_family_not_in_0064`, `applied: false`) and is not replanned. The composed import keeps `recovery.claimable: false`.
- Another page budget is another operation and is refused with `binding_mismatch` against the stored ack.
- On a second activation, `maxPages: 1` returns `holdpoint` before the last group; resuming the same operation reaches `acknowledged_to_watermark` on `tight-2`. `cutoverReady` stays false.
- Nothing in `src/` except the operator, and nothing in `build.mjs`, imports the module.

## What this is not

Not a corpus dry-run, not a live binding, not ENABLE, not a shadow write against production, and not the completion of P8. Those belong to AIR-926. The counts above are the one-Film fixture, not production accounting.
