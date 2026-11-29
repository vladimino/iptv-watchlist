# AIR-702 commit-time fence: offline delivery evidence (2026-11-29 UTC)

Scope: offline implementation of [ADR 0227](../../adr/0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) option A. No production apply, activation, scratch D1 proof, flag, Scheduled Task or lease reset was performed.

## What the real-schema tests prove

`tests/identity-evidence-commit-fence.mjs` runs on the sqlite3-CLI D1 stand-in with the whole migration chain including 0056.

- History boundary: no witness, a payload, revision, writer, key, generation or control-writer mismatch, a key-less evidence witness and a replayed witness are refused; an exact exempt or evidence witness passes and is consumed; a surviving witness fails the batch at COMMIT with nothing persisted; `off`, `import` and `catalog_policy_exclude` and a writer whose own control is off are unaffected.
- Claim boundary: same matrix for the bridge claim; a transfer (`trusted = 0`), another source, a conflicting claim and another scheme are not gated.
- Activation gate: a dropped or altered pinned trigger and an incomplete pin refuse `activate`; `deactivate` is not gated.
- Real writer paths: compatible E2a chunk writes pass under `pending` and `on`; an older (witness-less) batch is refused whole and the next compatible run writes; a writer flip between plan and commit never strands a witness.
- Natural recovery (ADR 0227 section 4a): a decision document load refused at its data batch left the transfer `loading` before this change (only an owner recovery could reset it). `writeDecisions` now releases the transfer to `idle` under the same lease and generation fence; the test is red without that release and green with it.
- The existing suites for E2b (`identity-evidence-claim-bridge.mjs`) and E2c (`discovery-owner-evidence.mjs`) run every state through the fence with the real caller paths.

## Resource measurement (caps unchanged)

Each scoped effect adds exactly two statements: the witness insert and the consume assertion. The caps are not relaxed: Discovery `STATEMENT_CAP` 40, `MUTATION_STATEMENT_CAP` 60, `SLICE_STATEMENT_CAP` 48. The decision document path keeps its flush rule (`pending.length + addition.length + 2 > STATEMENT_CAP`), so a batch of N decisions is split exactly as before with the larger per-decision addition.

Offline measurement on the sqlite3-CLI stand-in (`writeDecisionDelta`, one fresh verified decision per key, recorded batches; the stand-in measures statement counts, not D1 latency, rows read or rows written, which were NOT measured here and need the real scratch D1 proof of AIR-703/704/705):

| Case | Statements per decision batch | Batches for N = 1 / 5 / 10 keys |
| --- | --- | --- |
| Before 0056 (schema 55), writer off | 8 | 1 / 5 / 10 |
| After 0056, writer off | 10 | 1 / 5 / 10 |
| After 0056, writer pending | 10 | 1 / 5 / 10 |

So the maximum effect per batch is one scoped effect (two extra statements, 8 to 10 of the cap 40) on the chunk path; the witness insert binds 11 values, the largest bind of the fence, far below the 100-bind cap. The fence adds one small `sqlite_master`/`schema_contract` status read per write call (memoised per call). Wall-clock times on the stand-in (a few ms per batch) are not a throughput claim. Paid-plan baseline; no SLA is invented.

## Residual: an invocation that predates the fence

An older invocation that opens a decision document load (`discovery_transfer` `loading`) and is then refused at its data batch never runs the new release (it is old code). The next compatible entry rejects `loading` (`discovery_incomplete`). The decisions load is indistinguishable from a catalog or status load in `discovery_transfer` (no origin marker for it exists), so resetting an arbitrary `loading` is unsafe and is NOT done. The release in `writeDecisions` therefore covers only the new code's own load: a definite fence refusal, pinned to the `batches` value this load opened, under the same lease and generation fence; an unknown outcome is never released. The old-invocation residual is controlled by the order in the runbook (compatible code deployed and older instances drained before any writer is `pending`) and, if it still occurs, by the existing owner recovery of a stalled transfer. This is raised to the reviewer in the PR.

## Not done (owner-gated)

The 0056 apply, the scratch D1 proof of the deferred-FK mechanism on real D1, activation of any writer and the witness-less fallback.
