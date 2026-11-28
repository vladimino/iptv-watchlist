# AIR-622: offline feasibility of the commit-time fence mechanism on SQLite, 29 Nov 2026

**Offline only** (Node 22 `node:sqlite`, in-memory database, no network, no credential, no production read or write). It tests the SQLite transactional mechanism that D1 shares (a `BEFORE INSERT` trigger that raises aborts the statement and, in a transaction, the batch; a trigger body can delete a row). It is a mechanism check, **not** a test of the delivered writers and **not** proof of the production invariant. Context: [Proposed ADR 0227](../../adr/0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) (not accepted).

## Model

Tables `ctl` (writer, state, generation), `ev` (evidence keys), `wit` (witness: key, writer, `effect_key` UNIQUE, `control_generation`, `mode`, two evidence key columns), `hist` (observation key, revision, writer; primary key on both). One trigger on `hist`, for writer `resolver_chunk` while `discovery_decision` is `pending` or `on`: it raises unless a witness exists whose `effect_key` equals `observation_key:revision:writer`, whose `control_generation` equals the control row's, and whose mode is `exempt` or whose evidence keys exist in `ev`; then it **deletes that witness inside the trigger** (consumption is the database's, not the writer's cleanup).

## Observed results

| Case | Result |
| --- | --- |
| Old-shape batch, no witness, writer `pending` | ABORT, no `hist` row |
| Compatible batch (evidence, witness, history) | COMMIT; witness consumed by the trigger (0 left) |
| Replay of the same effect without a new witness | ABORT |
| Witness of another effect | ABORT |
| Witness naming a missing evidence key | ABORT |
| Witness with a stale control generation | ABORT |
| Owner-writer history row while only `discovery_decision` is `pending` | COMMIT (independent control states) |
| Unrelated writer (`catalog_policy_exclude`) | COMMIT (not gated) |
| Witness inserted by a batch that ran no guarded statement | COMMIT, **the witness survives** |

## Consequence for the design

Single use and atomic consumption are achievable in the database. The last row is the real limit: a witness inserted without its guarded statement survives a committed batch, so the delivery must bind a witness to its exact effect (including the content hash) and generation, and the same batch must end with an assertion that its own witness was consumed, which makes that batch abort instead of leaving an orphan. Code that predates the fence cannot create witnesses at all, so it can neither authorize itself nor leave one. A defect in fence-aware code is a separate risk, bounded by that exact binding, the unconsumed-witness assertion and an operator STOP when the witness table is not empty at readback.
