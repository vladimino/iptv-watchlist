# Predictions migration-control contract: change journal and one-way legacy closure (ADR 0245 decision 16, node P18)

Status: **contract and dormant consumer; nothing is applied, enabled or activated.** Delivered by [AIR-834](https://trello.com/c/efleulCT) after independent review of PR 1289, which showed that detection alone ([change capture](prediction-change-capture.md)) is not closure. This page supersedes that page's "no new marker is required" decision; G1, G2 and G3 there are **proven prerequisites**, not accepted gaps. Offline proof: `tests/prediction-migration-control.mjs` against the contract fixture in `src/prediction-migration-control.js` (`CONTRACT_DDL`, a fixture, **not a migration**). This is offline evidence, not production conformance.

## One shared contract, two parts

| Part | Object | Purpose |
| --- | --- | --- |
| Journal | `prediction_change_journal(seq AUTOINCREMENT, replay_id UNIQUE, stream, generation, family, film_id, kind, digest, writer, committed_at)` | The **primary incremental source**. Every committed write of an instrumented old writer appends its entries and one `commit` row in the **same batch**. `seq` is monotonic and durable; `replay_id` is the writer's own request identity (a retried request is ignored, a genuine second commit of identical content has a new id and is a separate occurrence). |
| Control | `prediction_migration_control(id=1, state open\|closed_old, journal_active, activated_seq, main_gen0, aux_gen0, recovery_rev0, new_authority_epoch)` + trigger | `state` is checked by **every instrumented old writer as the first statement of its own batch** (`UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) ... state='open')`; `ok` has `CHECK (ok=1)`, so a closed marker rolls the whole writer batch back). A trigger makes `closed_old` **terminal**. The new authority reopens through `new_authority_epoch` and its own tables, never through `state`. |

Existing markers reused (coverage proven offline): `prediction_domain_authority` (generation, mode), `prediction_aux_authority` (generation, mode, which already has a `closed` value), `prediction_recovery_revision`, the lease and the stage head. The journal does not duplicate them; it adds only what they cannot say: which Film changed, and each occurrence.

## How each review finding is answered

| Finding | Contract answer | Proof |
| --- | --- | --- |
| Detection is not closure (G2/G3) | Writers refuse **inside their own batch** once `closed_old`; every non-runner writer (retry, queue rebuild, profile, aux, recovery) must carry the same guard. A writer that reads a fresh generation after the flip still hits the marker. Fresh old code: any old build that is **not** instrumented fails closed on a mode other than `d1` (existing behaviour, proven in `prediction-change-capture.mjs`); the flip also moves the domain mode to a value the old code does not serve, which needs one `CHECK` widening (task S1) because `mode` is `r2\|d1` today. | test 5 (late writer writes nothing, `closed_old` terminal, reopen via epoch only) |
| A missed or uninstrumented writer | It cannot be silent: each stream counter step since activation must equal the number of distinct journaled `commit` generations. A gap means an uninstrumented writer and the consumer **refuses** exactness (`uninstrumented_writer`). Aux and recovery are counted on their **own** counters; nothing is inferred from the main generation. | test 4 |
| Final fence misses identity and payloads | The token and `completionFence` bind: journal high-water, main, aux and recovery counters, Film count, redirect count and last redirect (a merge moves ownership without a prediction generation), the active-intent count, and the epoch. A moved or missing marker row yields zero rows, so the CAS refuses the batch. The identity marker is a stand-in for the authoritative Film identity revision if the Film card provides one (reuse it then). | test 6, including a concurrent Film merge versus the flip |
| G1 occurrences lost | The journal carries every committed occurrence, retained from before the first P8 snapshot; history before activation is honestly unknown and is not fabricated; uncommitted R2 sidecars are never journaled because only the commit batch writes. | test 1 (two genuine commits carried once each, a replay ignored) |
| False exactness, lost cursor | A pass is identified by the activation. Resume continues from `max(checkpoint, ledger-applied)`, the ledger applies by `seq` (crash between ledger apply and checkpoint is idempotent), a moved start token continues the log, a re-activation or a cursor ahead of the journal is refused. `exact` needs: cursor at the journal high-water, coverage with no gap, `closed_old`, same pass identity; it yields an acknowledged `completionToken` for the fence. A `closed` boolean from the caller is no longer evidence. | tests 3 and 5 |
| Unbounded work | Journal pages are bounded (`1..500`, validated, no default accumulation). Initial and final parity use a **two-sided bounded merge** with a safe horizon (at most 2×limit rows per call; an empty old table against a huge ledger tail is consumed limit rows at a time; non-ascending or non-advancing ranges are refused). There is **no recurring catalog sweep**. `generationDelta` is diagnostic only and is not part of any proof. | tests 2 and 7 |

## Delivery boundaries (the task split the Coordinator registers as cards)

Exact boundaries, also exported as `TASK_SPLIT` and checked for acyclicity:

| Card | Scope | Depends on | Apply or enable gate |
| --- | --- | --- | --- |
| S1 | Inert, apply-ready migration: control table, journal, one-way trigger, the `mode` `CHECK` widening for the domain marker; contract tests | none | separate L2 schema apply |
| S2 | Instrument every old writer (main submit/run, retry settle, queue rebuild, profile, aux, recovery): `writerGuardStatement` first, `journalStatements` last, same batch; inert while `journal_active=0` | S1 | deploys inert; enabling is S3 |
| S3 | Activate the journal and read it back **before the first P8 snapshot**, recording `activated_seq` and the baselines | S1, S2 | separate L2 enable; prerequisite of P8 |
| S4 | This module: consumer, checkpoint, completion, fence (dormant) | none (works against the contract) | none |
| S5 | Closure flip and reopen of the new authority (P11) | S1-S4 | P11 L3 |
| S6 | Retire the journal, the control table and the writer guards after P11/P13 acceptance | S5 | after acceptance |

S1-S3 are **not delivered here**. P18 may not be called Done until S1-S3 are delivered and their contracts verified against this page; applying and enabling are separately gated, closure itself only P11. Rollback: before the flip, `state` is `open` and writers behave as today (the guard passes, the journal is only evidence); after the flip there is no reopening of the old path by design (`closed_old` is terminal), and the rollback boundary of ADR 0245 applies. A code rollback reverts no data.

## Not covered

No production read or write, no schema apply, no activation, no instrumented writer in `src/`, no P8 or P11 step. P2/P8 re-keyed writes are out of scope.
