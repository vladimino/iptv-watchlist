# AIR-772 stage 2: decision 9 telemetry, offline evidence (2026-12-06)

Scope: [ADR 0238](../../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) decision 9, telemetry slice on top of merge commit `92e48ea6`, revised after independent review of PR 1314. This is **offline** evidence from tests; no production state was read or written and **no latency was measured**. Migration 0067 is still unapplied; its delivery is [AIR-873](https://trello.com/c/ErCrobvC).

## What was delivered

`src/canonical-producer-telemetry.js` (pure builders) wired into `reconcileProducerChain` and `runProducerWorkflow`, plus two observation hooks in the driver (`onSlice`, `onComplete`) that forward rows the driver already holds. Events: `canonical_producer_recovery_transition`, `canonical_producer_claimed`, `canonical_producer_epoch_end`. Contract, observation semantics (at-least-once, stable `eid`), privacy assumptions and the Stage 3 boundary: [runbook](../../runbooks/producer-progress-ledger-migration.md#decision-9-telemetry-implemented-offline-measurement-still-open).

## Offline proof

| Property | Test |
| --- | --- |
| Typed fields, wide correlation key checked against SHA-256, epoch validation, platform constants equal `build.mjs`, allowlisted causes (a regex-valid hostile value is dropped), every literal chain stop code allow-listed, size and no raw id | `tests/canonical-producer-telemetry.mjs` (pure) |
| Onset is the stop or lease expiry + margin, never the attempt; exact-transition attribution; observed (not fresh) rows carry null times; negative latency is null | same |
| Progress from acknowledged slices: first useful timestamp, `n_noop`/`n_kept` useful, failed-only, pass-only, replan, unknown counters, unobserved work | same (`noteSlice`/`progressFacts`) |
| Real reconcile on old and new schema: recover, takeover, relaunch; replay, held and lost CAS emit nothing; failing sink never breaks the tick; statement count equal old vs new | same |
| Real Workflow, new schema: whole multi-instance chain (committed useful slices, hand-offs, completion): one claim and one end per epoch, unique `eid`, exact first-progress window, hand-off and completion times equal the stored rows, baseline of 3.1 present | same (`producerWorld`/`driveChain`) |
| Fresh-memory replay: claim event byte-identical on re-emission, replayed stop certified by the stored row, progress unknown not false; same-memory retry emits one claim and one end | same |
| Lost acknowledgement of a stop (commit then lost reply): observed, stored time and class | same |
| Hand-off whose create fails: `handoff_unverified` with the stored successor time; a later predecessor replay attaches and emits nothing | same |
| Receipt backlog across recoveries: allowed causes and classes; slice vs other acknowledgements | same |
| First useful slice commits and its reply is LOST (U advanced in SQLite): unknown progress, no first time, stop certified | same |
| Same-memory retry with time advancing: claim <= original attempt start <= first progress <= stop; the retry does not overwrite the attempt | same |
| Lost hand-off acknowledgement with the successor already claimed: hand-off time null, end observed | same |
| Cached work result replayed in fresh memory: claim and epoch end re-emitted identically | same |
| Uncertain slice, a readback not exactly one revision past the slice, a growth before an uncertain slice (pure) | same |
| Whole Workflow on a refusal, old schema: one claim and one end, stop time equals the stored row | `tests/canonical-producer-chain.mjs` |

## Limitations

- Failed-only slices, replan and rebase are covered at the pure (`noteSlice`) level only, not by a real Workflow fixture.
- The observation record travels with the work step result; a crash between the work step and the end of the body can leave a later emission with fewer facts (reader rule in the runbook).
- Offline fixtures only; no natural production sample. The natural-event read plan (including the existing `canonical_producer_lease_summary` for the §2.6 lease acceptance) is in the runbook and the production evidence stays OPEN.
- A completion committed by the driver reports the stored completion time through `onComplete`; a completion path that reads an already complete row reports it `endObserved`.
- Streak notices are not asserted (Stage 3); only raw streak facts are emitted. A second streak on an already completed row is indistinguishable (the stored streak is not cleared at completion).
- A replay in fresh memory does not observe the work: its progress is unknown, never false.
