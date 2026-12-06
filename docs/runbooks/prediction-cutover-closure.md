# Predictions cutover closure and catch-up (ADR 0245, P18 mechanism; executed by P11)

**Not executable today. The closure order below is incomplete without the journal and the one-way marker of the [migration-control contract](../reference/data/prediction-migration-control-contract.md) (cards S1-S3 must be delivered and enabled first).** This runbook describes how the dormant mechanism of [AIR-834](https://trello.com/c/efleulCT) is used by P8 and P11. Executing any step below is an L3 operation that needs the owner-approved P11 plan and its holdpoints; this document authorizes none of them, and no part of it was run against production. Contract: [Predictions change capture and old-writer closure](../reference/data/prediction-change-capture.md). Design: [ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 16 (cutover protocol and rollback boundary).

## Before anything: read the present state live

Schema version, the prediction domain marker (`mode`, `generation`, `queue_generation`, `profile_generation`), the auxiliary marker, the runner lease, the held stage and the recovery revision come from an authorized live read, never from this page, the registry or memory. `captureToken` is that read, and it is L0 (one `db.batch` of `SELECT` statements; it writes nothing).

## P8: initial token and incremental reconciliation

1. `captureToken` once. Keep the token with the shadow run.
2. Backfill the shadow rows by `film.id`, recording the source digest per old key in the ledger (`rowDigest(family, row)`), reading each row **after** the token was captured.
3. Repeat `catchUp(db, {since: previousToken, ledger, readRetries})` as often as needed. Each call returns the changes since the previous token; apply them to the shadow rows and the ledger, then carry `report.token` forward. An idle pass costs two token reads. These passes are informational (P9): the old authority is still writing, so none of them is a cutover proof.

## P11: closure order (validated by `validateClosureOrder`)

| Phase | Uses | Verified by |
| --- | --- | --- |
| `stop_new_work` | the runner lease: a start refuses while a live lease exists, so taking it stops new work | the lease row names the closing run |
| `drain_in_flight` | let in-flight submits and the held stage settle through their own paths, or **preserve** the stage and record its digest | `closureReadiness(token)`: no live runner lease of another run, no open submit gate; the stage digest is recorded, never discarded |
| `bump_lease_epoch`, `close_commit_gate`, `close_old_writers` | the lease epoch and the submit gate. A late submit under the old epoch answers `lease_lost` and writes nothing; a guarded batch under it is rolled back | the lease row; a late submit is refused (tested on the real writers) |
| `catch_up` | `catchUp(db, {since, ledger, readRetries, closed: true})` from a token read immediately before, after renewing the lease | `report.complete`, `report.retryChecked`, `report.stableDuringScan`, `report.unexplainedChanges === false` |
| `baseline_coverage` | P10 | its own contract |
| `final_parity` | version-and-generation parity of ADR 0245 decision 9 | zero unaccounted entries |
| `flip_marker` | P11's marker, in a batch whose first statements are `finalFenceGuard(report.token)` | the batch commits only if nothing the catch-up compared moved |
| `reopen_writers` | P11 | after the flip only |

What the closure does **not** stop, by design of the old code: the retry or hold writers and the queue rebuilds carry only the generation compare-and-swap (named gap G2). They are made impossible by the order above and detected by the fence guard. If the guard refuses, run `catchUp` again from a fresh token; do not flip around it, and do not retry blindly.

What the closure cannot do with the existing markers: refuse writers while still serving readers. The `writes` column is not consulted by any old reader or writer, and `mode` other than `d1` refuses reads too (named gap G3). A selective refusal needs a marker the old writers consult, which is its own atomic card and an L2 schema apply, and is only needed if P11 decides it must serve readers during the fence.

## Failure and rollback

Before the flip the old authority serves and every step above is read-only or a lease write that expires; a failure at any point leaves nothing to undo except releasing the closing lease. After the flip the rollback boundary of ADR 0245 applies (version-level, owner-approved, fenced); a code rollback reverts no data. Unknown receipt does not prove no side effect: read the target before deciding on a retry.
