# AIR-772 stage 2: decision 9 telemetry, offline evidence (2026-12-06)

Scope: [ADR 0238](../../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) decision 9, telemetry slice on top of merge commit `92e48ea6`. This is **offline** evidence from tests; no production state was read or written and **no latency was measured**. Migration 0067 is still unapplied.

## What was delivered

`src/canonical-producer-telemetry.js` (pure builders) wired into `reconcileProducerChain` and `runProducerWorkflow`: events `canonical_producer_recovery_transition`, `canonical_producer_claimed`, `canonical_producer_epoch_end`. Contract, fields and the Stage 3 boundary: [runbook](../../runbooks/producer-progress-ledger-migration.md#decision-9-telemetry-implemented-offline-measurement-still-open).

## Offline proof

| Property | Test |
| --- | --- |
| Typed fields, `corr` format, platform constants equal `build.mjs` | `tests/canonical-producer-telemetry.mjs` |
| Onset is the stop / lease expiry + margin, never the attempt; unknown is null | same |
| Old, new and invalid schema (ledger facts null unless proven new) | same |
| Replay, held (capped) chain and a lost revision CAS emit nothing; recover, takeover, relaunch emit once | same (real `reconcileProducerChain`) |
| A throwing console or failing sink never breaks the tick; statement count equal old vs new | same |
| Hostile cause/class dropped; event under 700 characters; no raw programme run id | same |
| Whole Workflow: one claim and one epoch end, in order, shared `corr`, `onset` notice at a first stop, `progressAdvanced` null on old schema | `tests/canonical-producer-chain.mjs` |

## Limitations

- `firstDurableProgressAt` is always null; `progressAdvanced` is an upper bound.
- The notice cannot separate a second streak on an already completed row (Stage 3 state).
- No production figure exists; the natural-event read plan is in the runbook and the §2.6 measurement acceptance stays open.
