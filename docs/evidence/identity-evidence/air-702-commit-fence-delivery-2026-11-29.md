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

Each scoped effect adds exactly two statements: the witness insert and the consume assertion. The caps are not relaxed: Discovery `STATEMENT_CAP` 40, `MUTATION_STATEMENT_CAP` 60, `SLICE_STATEMENT_CAP` 48. The decision document path keeps its flush rule (`pending.length + addition.length + 2 > STATEMENT_CAP`), so a batch of N decisions is split exactly as before with the larger per-decision addition; the E2a statement-cap test and the E2c range test (updated to the new per-effect count) pass under the unchanged caps.

## Not done (owner-gated)

The 0056 apply, the scratch D1 proof of the deferred-FK mechanism on real D1, activation of any writer and the witness-less fallback.
