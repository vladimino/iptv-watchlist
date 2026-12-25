# Predictions cutover closure (ADR 0245, P18 contract; executed by P11)

**Not executable today.** It needs the schema (S1, applied and read back as the separate S1_APPLY operation), the writer integration (S2, delivered inertly by AIR-864 after that read-back: every legacy writer now carries the closure guard, commit head and events in its own batch and journals nothing while `journal_active=0`) and the journal enabled (ENABLE) before the first P8 snapshot ([migration-control contract](../reference/data/prediction-migration-control-contract.md)). Executing any step is an L3 operation under the owner-approved P11 plan; this page authorizes none and nothing here was run against production. The scan-based `catchUp` in [change capture](../reference/data/prediction-change-capture.md) is **historical only**.

## Before anything: read the present state live

Schema version, the domain, aux and recovery markers, the control row and the journal high-water come from an authorized live read (`readControl` is one read-only batch), never from this page.

## P8: journal consumption and parity

The operator protocol, the pinned snapshot token, the two separate owner envelopes (ENABLE L2, bounded shadow write L3) and the findings that must be closed before the L3 request are in the [shadow backfill reference](../reference/data/prediction-shadow-backfill.md). The dormant cycle that runs that protocol on injected handles (dry-run, guarded import, durable ack, bounded catch-up) is [`src/prediction-shadow-operator.js`](../../src/prediction-shadow-operator.js), and the offline procedure is the [shadow operator runbook](prediction-shadow-operator.md). Neither authorizes a production step. The live preflight that runbook names is still required; an offline receipt is not a live binding. The dormant legacy-holder loader (gap G3, [AIR-923](https://trello.com/c/3zG448wh)) produces the P4 input and the `source` pin of the snapshot token from injected handles; running it against the real D1 and R2 is a production read that needs its own owner authorization in [AIR-926](https://trello.com/c/5osYjpA7), and its typed stops are **stop reasons, never retried automatically or waived**: `pin_moved` (the source or the identity mapping differs from the pin at the opening), `loader_coverage_unproven` (`source_moved`, `count_drift`, `mapping_moved`, `attribution_incomplete` or `closing_read_failed` at the closing; movement is covered only by the P18 journal replay of G4, never by the loader), `loader_incomplete`, `comparison_pin_mismatch` and `resolver_mismatch` (the comparison context or the resolution differs from the pinned one; start a new pass), `resource_limited` (`page_row_budget`, `page_sql_budget`, `film_budget:*`), `read_failed`. A holdpoint (`max_pages`, `pass_byte_budget`) resumes only from the checkpoint the pass returned (verified digest, pin and limits), never from a remembered cursor. The auxiliary batch stage is the P18 stage family and is not inventoried by the loader (G4/P11 own its drain and preserve coverage).

Loader stop reasons to treat as a restart of the offline pass (not a retry loop): `comparison_moved` (the compatibility pin moved), `mapping_moved`, `queue_moved`, `control_byte_budget` and `journal_evidence_unavailable`; a Film with `occurrence_not_executable:*` is evidence-only and is never compared or adopted.


1. After ENABLE record `activated_seq` and the baselines; `startPass` derives the pass identity from them.
2. Backfill the shadow rows and the ledger by `film.id`; run `boundedParityPage` for initial parity (separate, resumable).
3. (Carrier, AIR-924: the persistent acknowledgement row is the migration `migrations/0075_prediction_shadow_ack.sql` (carrier source `migrations/staged/prediction-shadow-ack.sql`), applied 14 Dec 2026 ([evidence](../evidence/d1-migration/air-924-0075-apply-2026-12-14.md)); the table is empty and the Controller's independent acceptance must precede any shadow write.) Consume the journal with `readJournalPage` (complete commit groups from a group boundary). P8 applies the page and durably persists `LedgerAck {passId, appliedSeq, lastCommitId}` with its ledger rows; only then `advance` with that acknowledgement. Verify coverage with `verifyCoverage`, keeping the module-stamped checkpoint. The persisted row also carries the applied generation of each stream; an invalid transition is refused by the module and by the carrier, a stored vector that is ahead of the live counters or does not match the named last commit stops the pass (`applied_vector_invalid`), and a vector that differs from the closing counters is never certified (`applied_vector_mismatch`). Recovery is forward reconciliation only, owner-approved; there is no production repair operation here. These passes are informational while the old authority is open.

## P11 closure operator (AIR-891): what can run and what cannot

[`scripts/prediction-cutover-production.mjs`](../../scripts/prediction-cutover-production.mjs) runs the closure and the flip: preflight, acknowledging empty commits, fence, readback, reopen, flip, unflip. The default invocation is inert; `--status` and `--verify` are SELECT only; every write mode needs its `--confirm` and an owner L3 GO. **This page and the script authorize no production operation.** Credentials: `D1_BACKFILL_ACCOUNT_ID`, `D1_BACKFILL_API_TOKEN`, `D1_BACKFILL_DATABASE_ID`.

**The serving marker** is the one row of migration [0109](../../migrations/0109_prediction_serving_marker.sql) (`prediction_serving`): `key_scheme`, `generation`, `new_commits`. Applying 0109 is its own owner GO; without the table the legacy authority serves. While it says `film_id`, the database refuses every write of the legacy queue document, pointers, lineage and fingerprints.

**The runtime is assembled behind the marker.** The bundle names the marker seam completed with the providers of [`src/film-prediction-runtime.js`](../../src/film-prediction-runtime.js), so the script no longer adds `runtime_not_assembled`. While the marker is absent or `legacy` the Worker answers as before, with one indexed marker read more. See [film.id runtime at the `film_id` route](../reference/data/film-prediction-runner.md#film-id-runtime-at-the-film_id-route) for what is not adapted.

`--flip --confirm flip --epoch E [--stage-rows N]` (E is the epoch the fence produced) runs the final parity and `completion()` itself, then sends one batch: the completion token re-proved fact by fact, no live lease, the reviewed stage count, the marker to `film_id`, and the reopen of the writers. Any moved fact rolls all of it back. The batch is measured against the D1 bounds first (`batch_exceeds_limits`).

`--unflip --confirm unflip --generation G [--stage-rows N]` returns to the legacy scheme in one batch, only while `new_commits` is 0. The first relational prediction write under `film_id` sets it, and from then there is no way back through this script.

**Not judged by the final parity, and who owns it.** An empty `prediction_batch_stage`: the drain before the fence (steps 3 and 5; rows left are reviewed with `--stage-rows`, and `completion()` binds them, it does not require none). Baseline coverage: P10 (step 2) and its dry run under the fence (step 7). Profile records: the first `prediction_batch_start` at `film_id` saves the record of the active profile (idempotent), so no operator step is needed before the fence.

While fenced, every legacy prediction read and write is refused: predictions disappear from the pages, and the queue refresh of an EPG publication fails (the publication records `enrichmentQueueError` and completes). A fence ends with `--flip` or `--reopen`. Do not run it without a GO that names that effect.

**After the flip** the legacy queue document stays behind, frozen. No writer rebuilds it: the refresh of an EPG publication and of the other callers returns without writing, the hourly ordering writer logs `skipped` / `queue_retired`, `POST /api/enrichment/queue/reconcile` answers `409 prediction_queue_retired`, and the policy exclusion of a Film has no queue to clean. Queue counts (`enrichment_queue`, status, footer, monitor, Admin) are computed from the database; a count that cannot be proven is `null`.

### Order of the final catch-up and the fence

The absorbing supplement (`--commit --supplement --absorb-journal`, [shadow operator runbook](prediction-shadow-operator.md)) reads the live legacy source and writes under `state='open'`, so it runs **before** the fence, with the legacy writers quiescent. This is the order of ADR 0245 Amendment 3: the fence batch proves that nothing was committed after the acknowledged position and otherwise rolls back.

| # | Step | Command (all with `--target iptv`) | Expected duration | Holdpoint |
| --- | --- | --- | --- | --- |
| 0 | Prediction Tasks stay paused; no Taste Profile publication (MCP included), no recovery confirm, no queue reconcile | none | whole window | owner |
| 1 | Final catch-up: `--review`, GO, `--commit --supplement --absorb-journal` | shadow operator | hours (the supplement of 24 December 2026 was estimated at 3.5 h; run it detached) | result `supplemented`; any refusal stops P11 |
| 2 | P10 baseline for what moved | [baseline runbook](prediction-baseline.md) | hours for the whole corpus, short for a delta | plan digest reviewed, GO |
| 3 | Preflight | `--status` (add `--stage-rows N` after reviewing the listed rows) | seconds | `fenceBlockers` empty; note `journalHead`, `control.fenceEpoch`, the stage rows |
| 4 | Only if the blocker is `unacknowledged_commit_markers` | `--advance-markers --confirm ack-advance` | seconds | repeat step 3 |
| 5 | Fence | `--fence --confirm fence --epoch E --journal-head S [--stage-rows N]` | seconds | owner GO naming E, S and N; a moved head or stream counter, a live lease or another stage count rolls the batch back |
| 6 | Readback | `--verify --epoch E+1` | seconds | `problems` empty |
| 7 | Final parity and baseline coverage under the fence | `node scripts/prediction-shadow-final-parity.mjs --verify <result.json>`, baseline `--dry-run` | parity about 1 minute; a whole-corpus baseline dry run takes hours, use slices | `done: false`, any blocker or any unexplained difference: reopen |
| 8 | Flip | `--flip --confirm flip --epoch E+1 [--stage-rows N]` (runs the final parity and `completion()` again, and reopens the writers in the same batch) | minutes (two or more passes over the whole corpus) | owner GO; any blocker or refusal leaves the fence in place: fix and repeat, or reopen |
| 9 | Instead of 8, when the flip does not happen: reopen | `--reopen --confirm reopen --epoch E+1` | seconds | `state` open, modes `d1` |

**Coverage checkpoint.** `--advance-markers` moves the acknowledged position and the applied vector but carries the stored coverage checkpoint (`coverage_json`) forward unchanged; it walks no coverage and certifies none. The checkpoint therefore lags the position until the next journal consumption walks it from where it stood. Each walk step covers one page (at most 500 commits), so after a tail longer than that the next consumption can stop with `generation_not_verified` or `coverage_incomplete` and must be run again. A final parity or completion step must read fresh coverage, never the stored checkpoint.

Held stage rows are not touched by the fence or the reopen: they are preserved as evidence and listed by `--status`; `--stage-rows N` is the statement that they were reviewed.

**Rollback boundary.** Steps 1 to 4 write shadow rows and the acknowledgement only; the legacy authority is unchanged. Steps 5 to 7 are reversible by step 9 while `new_commits=0`, and step 8 by `--unflip` under the same condition. No command here reverts data. After a reopen the fence epoch has moved, so an earlier reviewed operation is stale: another supplement needs a new `--review`; `--advance-markers` reads the live epoch and still works. `--reopen` sends its guarded statements before any read. `write_may_have_landed` means a batch was accepted and only its readback failed. A write of unknown outcome is read back with `--status` before anything is repeated.

## P11: closure, in the order of ADR 0245 decision 16

1. **Stop issuance and drain or preserve**: take the runner lease so no new work starts, let in-flight submits and the held stage settle or preserve them by evidence (never discarded).
2. **Bump the lease epoch and close the commit gate** with the existing mechanisms.
3. **Fence** with `fenceStatements(E)`, naming the epoch read just before (the statements of migration 0068 also move the domain and aux modes to `fenced` in the same batch, with the generations unchanged, which is what refuses already-running uninstrumented old code; the control row records the prior modes and `reopenStatements(E)` restores them).
4. Drain the journal to the high-water with persisted acknowledgements; `verifyCoverage` until `complete` with no problem; run final parity over the material baseline and stamp the result with `parityBinding(control)`; baseline coverage (P10).
5. `completion(...)` with the acknowledgement, the bound coverage, the bound final parity, the whole parity scope's Films and `identityScope`. No token means no flip; fix the named reason (`stale_coverage` and `stale_parity` mean something moved: redo from the fence read).
6. The flip batch starts with `completionFence(token)`. A refusal means something moved: do not flip around it; `reopenStatements(E)` with the epoch of that fence if parity cannot be restored (allowed only while `new_commits=0`), then restart from step 1.
7. After the flip the new authority's first commit runs `newAuthorityCommitStatements(E)` with the fence epoch it was prepared under: from then the closure is irreversible and the ADR 0245 rollback boundary applies.

Unknown receipt does not prove no side effect: read the target before deciding on a retry.
