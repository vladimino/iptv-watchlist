# Producer progress baseline and identity ledger: migration 0067 preflight and apply plan

Status: **not applied**. This runbook is the exact plan for applying `migrations/0067_producer_progress_identity_ledger.sql` ([ADR 0238](../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md), decisions 1, 3.1 and 7; AIR-772 stage 2 compatibility). Applying it to production D1 is a separate owner-gated operation (L3: an owner-approved plan with holdpoints). Nothing in the Worker applies it, a deploy never applies it, and this document grants no production permission.

The migration number is the next free one on `main` at implementation. `0064`, `0065` and `0066` were taken on `main` (relational Predictions, Person enrichment, Catalog Enrichment owed-tick index) while this was in review, so this file is `0067`; it is renumbered at merge again if another migration lands first, and its predecessor check then names the new predecessor. Read the [migration registry](../../migrations/README.md) for the live number before using this runbook.

## What changes

| Piece | Contract |
| --- | --- |
| Columns on `canonical_producer_chain` | `progress_generation`, `progress_pass`, `progress_mark` (nullable, `CHECK >= 0`): the plan-scoped baseline of ADR 0238 3.1. `identity_restarts` (`NOT NULL DEFAULT 0`, `CHECK >= 0`): the admitted proof-gated restarts (decision 7). |
| Backfill | `identity_restarts = recovery_attempts` for rows with attempts; `revision` raised by exactly one so the 0023 `canonical_producer_chain_revision` trigger passes. An upper bound of the old shared counter, never more permissive. Rows without attempts are not touched. |
| Trigger | `canonical_producer_chain_identity_ledger` (BEFORE UPDATE) aborts with `producer_identity_ledger_refused` a decrease of `identity_restarts`, an identity restart (OLD stopped `producer_identity_unresolved`, NEW pending with `stopped_by` NULL) that is not `OLD < 5` and `NEW = OLD + 1`, and an increase that is not such a restart. The literal 5 is the cap of ADR 0226 (`CHAIN_RECOVERY_ATTEMPT_CAP`); changing it needs a new migration. |
| Not in this file | No table, no index, no flag, no stage-3 semantics, no change to the old counters, the hourly cadence, the epoch cap or any recovery decision. |

## Required order (ADR 0238 decision 1)

1. **Stage-2 code deployed first.** It is probe-aware and dual-writing. Before the migration it behaves exactly as before (the probe answers `old`).
2. **This migration second**, after the preflight below and under an owner GO.
3. **Stage-3 activation last** (fast tick, baseline decisions), a separate card after stage-2 evidence and an applied, probed migration.

Why this order: the trigger refuses an identity restart that does not advance `identity_restarts`. Code older than stage 2 cannot do that, so applying the migration under pre-stage-2 code would block every proof restart with `producer_identity_ledger_refused`. With stage-2 code deployed the proof-gated restart keeps working before and after the file.

## Schema states the code distinguishes

Every SQL and JavaScript consumer reads one of three states from a scalar probe folded into the existing chain read (no extra D1 call on the hot path):

- `old`: none of the four column names in any letter case among the real columns, no look-alike token in the table text, and no object of the trigger's name. Behaviour is exactly today's.
- `new`: the REAL column metadata (`pragma_table_info`, names matched case-insensitively) shows exactly the four approved columns with their exact type, nullability and default; the stored table text holds the four approved definitions (with their CHECK constraints) exactly once, contiguous, in order; and the trigger matches by name, table and exact body. The ledger veto (`identity_restarts < 5`) applies on top of the old checks, the baseline is seeded, and a proof restart writes both counters in one UPDATE.
- `invalid`: anything else (a partial schema, a trigger of another shape, an unknown or null probe, an unreadable probe). It fails closed: no proof-gated restart, typed `progress_schema_invalid` where the restart is attempted, the stop is not promised a recovery, and the operator, the switch gate and the Monitor count no proof-gated chain as open.

Under `new` the chain read is `SELECT *, <probe> AS ledger_schema`, so `identity_restarts` and the baseline arrive in the same read as the row they describe: no follow-up read, no race, no extra D1 statement.

## Preflight (read-only, before an apply)

Run each against the live D1 through the authorized read path and record the answers in the evidence note. Do not infer them from this repository.

1. `SELECT version FROM schema_contract WHERE id = 1` is exactly the predecessor version (66 at implementation) and the table has one row.
2. `canonical_producer_chain` text contains none of `progress_generation`, `progress_pass`, `progress_mark`, `identity_restarts`; the seven 0023 triggers, `schema_contract_no_downgrade` and the `canonical_producer_run` table exist; `canonical_producer_chain_identity_ledger` does not.
3. `SELECT COUNT(*), SUM(recovery_attempts > 0) FROM canonical_producer_chain` and the Film/Person marker (`mode = 'd1'`, `cutover = 'open'`): the guard refuses attempts while the marker is not open.
4. The deployed Worker is the stage-2 code (its read-only status shows the probe-aware build). If it is older, stop.
5. **Drained-interval gate (enforced atomically by the guard, checked here first).** The guard refuses the whole file while ANY chain is `pending`, `active` or `released` (the next tick relaunches a released chain), whatever its attempts or lease. An expired lease is not proof of no live writer: a D1 call already in flight cannot be interrupted, the backfill raises `revision` (not the epoch or the nonce), and a zero-attempt owner may hold a fence read under the old schema and later omit the baseline. Only stopped, complete or superseded chains (or none) pass. The file never forces the interval; it only refuses without it, and the atomic guard alone does NOT keep the interval drained: a chain can be launched right after the apply starts or before readback. Proving the drained interval through apply and readback belongs to the separate owner-approved plan; until such a plan exists the apply stays BLOCKED. Read-only checks permitted before the apply: the chain rows (`owner_state`, `lease_expires_at`, `recovery_attempts`, `revision`) through the authorized read path; record them for the readback. **Apply blocker:** if the existing process cannot keep the interval drained (for example the hourly tick launches a chain before the apply), the apply is blocked and re-attempted at a drained moment. This runbook invents no production hold, flag or schedule change; any such hold needs its own owner-approved plan.
6. A fresh D1 export or Time Travel bookmark exists (rollback of data, not of code).

## Apply

One owner-approved operation, one file, in order, with the guard as its first statement. The guard aborts the whole file before any object changes if the predecessor, the shape or the marker is wrong. Never edit a statement to get past a guard. Stop on the first failure and read the schema before doing anything else.

## Readback (after the apply)

1. `version` is 67 and `schema_contract_no_downgrade` is present.
2. `pragma_table_info('canonical_producer_chain')` shows the four columns with the expected nullability and default.
3. For every pre-existing chain (all stopped, complete or superseded at the apply), `identity_restarts = recovery_attempts`; `revision` is unchanged for rows with zero attempts and exactly the old revision plus one for rows with attempts; epochs, owner states and leases are unchanged.
4. Exact proof, not a token search: `pragma_table_info('canonical_producer_chain')` lists `progress_generation`, `progress_pass`, `progress_mark` (`INTEGER`, nullable, no default) and `identity_restarts` (`INTEGER`, `notnull = 1`, `dflt_value = '0'`); `sqlite_master.sql` of the table contains the four definitions of the migration verbatim and contiguous; and the `sqlite_master` row of `canonical_producer_chain_identity_ledger` has `tbl_name = 'canonical_producer_chain'` and a `sql` equal to the migration's trigger statement (without the final `;`).
5. The Worker's own probe reads `new`: the read-only operator `status` (`producer_chain_operator`) reports `ledgerSchema: "new"`. A chain that reads `invalid` after the apply is a stop, not a rollback trigger on its own: the code fails closed and no restart is admitted.

## Rollback compatibility

- Code rollback to stage-2 code (this release) is safe before and after the apply: it understands all three states.
- Code rollback to a build older than stage 2 is **not** safe after the apply: its proof restart omits the ledger and the trigger refuses it. A deploy never reverts D1. If that rollback is unavoidable, the proof-gated restart is held until stage-2 code returns; transient and receipt recovery are untouched because the trigger only reacts to the proof-gated stop.
- The migration has no down step. The added columns are inert for stage-2 code; dropping the trigger or the columns is a new, separately gated migration, never an improvised statement.

## Bounded budget

The probe is a scalar subquery in the existing chain read (`SELECT *, <probe> AS ledger_schema`): no additional D1 statement on any path. The baseline seed is sub-selects inside an UPDATE that already exists, and the dual write is extra assignments in the same UPDATE. The operator count and the switch gate probe the schema with one small read each. `tests/canonical-producer-ledger.mjs` asserts that the statement count under `new` equals the count under `old`; `tests/canonical-producer-chain.mjs` keeps asserting the three-statement Monitor read.

## Decision 9 telemetry (implemented offline; measurement still open)

`src/canonical-producer-telemetry.js` emits three bounded, typed structured log events from facts the Producer already holds at a **confirmed durable transition** (the chain row before and after it). It adds no D1 statement, subrequest or lease time, changes no recovery decision, cap, cadence or batch, and is wrapped so a telemetry failure never reaches a transition. Nothing is emitted for an attempt, a replay (a transition that did not commit), a lost revision CAS, a held (capped) chain or a lost acknowledgement. Every event is under 700 characters and carries `v`, `corr` and `epoch`, never the programme run id, a Film, an id list, SQL or a payload.

| Event | Emitted | Fields (null = unknown, never zero) |
| --- | --- | --- |
| `canonical_producer_recovery_transition` | after a confirmed `takeover`, `relaunch`, `recover`, `reopen` or `identity_restart` that returned a `pending` chain, before the Workflow start | `transition`, `class`, `stoppedBy` (allowlisted code), `onsetAt` + `onsetSource` (`stop`, `lease_expiry` = lease + boundary margin, `release`, `complete`; never the attempt start), `attemptStartedAt`, `platformTimeoutMs` (600000), `platformRetryMs` (10000), `notBefore`, `dueDelayMs`, `onsetToAttemptMs`, `recoveryAttempts`, `ledger`, `identityRestarts`, `progressGeneration`, `progressPass`, `progressMark` |
| `canonical_producer_claimed` | after the claim committed | `attemptStartedAt` (the pending row's durable `updated_at`), `claimedAt`, `claimDelayMs`, `class`, `recoveryAttempts`, ledger facts |
| `canonical_producer_epoch_end` | at the epoch's terminal result: `handoff`, `complete` or a certified `stopped` | `transition`, `at`, `class`, `recoveryAttempts`, platform constants, `firstDurableProgressAt` (**always null in stage 2**), `progressAdvanced`, `baselineGeneration/Pass/Mark`, `endPass/Mark`, `ledger`, `notice` |

Join key: `corr = p<fnv32 hex of the run id>e<epoch>`, so the three events of one `(P, epoch)` join without the raw id. The ledger facts are non-null only under a **proven** `new` schema; under `old` and `invalid` they are null.

Notices (ADR 0208 `streak_started_at`, which a stop sets by `COALESCE` and a completion never clears): `onset` is emitted once, at an epoch end that is a certified stop of a chain that held no streak at the claim; `recovery` once, at the completion of a chain that carried a streak. A retry inside a streak (stopped with a streak already stored, handoff, takeover) is neither, so no notice repeats per retry.

### Stage 3 boundary (not claimed here)

- A **second streak on a row that already completed** is indistinguishable from the first, because the stored streak is not cleared at completion. Exact per-streak onset/recovery accounting is Stage 3 state and is not implemented or claimed.
- `firstDurableProgressAt` needs a durable per-progress timestamp that no existing column holds; reading one would add a statement. It stays null; `progressAdvanced` (baseline mark/pass at the claim against the seeded end value) is only an upper bound at the epoch end.
- Under the `old` schema `progressAdvanced` is null, not false.

### Natural-event read plan (§2.6 lease measurement and decision 9)

No production fault, run, Scheduled Task or write is created to obtain an observation. After the deployed build carries this slice, read the Worker `iptv` logs with the `cloudflare-observability-read` skill for the three event names over a stated window and record, in a dated evidence note: the window, the event counts per name, the distribution of `onsetToAttemptMs` by `onsetSource` and `transition`, `claimDelayMs`, `dueDelayMs`, the count of `progressAdvanced` true/false/null, and the notices. State the sample size and its limits (few natural stops; platform timeout and retry are reported apart, never added into a latency; a missing field is unknown). Zero events in a window is a result ("no natural recovery occurred"), not a failure. The §2.6 acceptance stays open until a natural sample exists.

## Apply plan for 0067 (prepared, NOT executed, owner decision required)

Nothing here has been run. It needs its own owner-approved L3 plan.

**Drain: there is no supported operator drain.** `producer_chain_operator` `supersede` refuses `producer_not_held` since AIR-572 and only terminalizes a chain of a run that is no longer published; no tool pauses the hourly reconcile. The guard of the file atomically refuses while any chain is `pending`, `active` or `released`, so the only supported drain is the **natural** one: every chain reaches `complete`, `stopped` or `superseded`. The owner chooses one of:

1. *Natural window (no code):* between EPG publications, when the read-only `producer_chain_operator` `status` lists zero open chains (`pending`/`active`/`released`), the Monitor's producer section shows no in-flight epoch, and the freshest published run's chain is `complete`. The apply is attempted immediately after readback of that state; the guard refuses atomically if a tick relaunched a chain in between, so a lost race costs a refused file, not a partial change. Retry in the next window.
2. *Dedicated drain mechanism (new work, separate card):* a gated, flag-controlled Producer delivery hold that makes the reconcile return before it launches anything. Not built; not part of this slice.

**Holdpoints (each needs an explicit owner GO in this order):**
1. Preflight answers 1-6 above recorded from live read-only sources, plus a fresh export or Time Travel bookmark.
2. Drained state proven by `producer_chain_operator` `status`: `openChains` 0 (not truncated) immediately before the apply.
3. The apply of the single file, nothing else running.
4. Readback 1-5 above, including `ledgerSchema: "new"`.
5. Stop on any refusal; do not edit a statement, and do not retry blind.

Stage 3 activation remains a separate gated card.

## Offline proof

`tests/migration-0067-producer-ledger.mjs` (guard refusals, additive apply, backfill under the 0023 triggers, CHECKs, no downgrade, no second apply, terminal chain) and `tests/canonical-producer-ledger.mjs` (three-state probe, seeding values, atomic dual write, veto at 5 in the SQL and JavaScript predicates, `stopRecovery`, operator and switch gate, old-writer refusal by the schema trigger, a decrease, a sixth restart, lost acknowledgement and unchanged `old` behaviour).

`tests/canonical-producer-telemetry.mjs` and the whole-Workflow assertions of `tests/canonical-producer-chain.mjs` (typed fields, onset not the attempt, old/new/invalid schema, replay, held, lost CAS, takeover, relaunch, a failing sink, bounded statements equal old vs new, no raw id).
