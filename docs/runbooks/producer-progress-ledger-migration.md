# Producer progress baseline and identity ledger: migration 0067 preflight and apply plan

Status: **applied on 7 Dec 2026 at 12:32 UTC** by [AIR-873](https://trello.com/c/ErCrobvC) (checkpoint E, v58 to v67; [evidence](../evidence/d1-migration/air-873-window-v58-apply-2026-12-07.md)), with the stage-2 Producer probe `old` before and `new` after; no repeat apply is needed or allowed. this runbook is the 0067-specific preflight, readback and compatibility contract, not an independent apply plan. This runbook is the exact plan for applying `migrations/0067_producer_progress_identity_ledger.sql` ([ADR 0238](../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md), decisions 1, 3.1 and 7; AIR-772 stage 2 compatibility). Applying it to production D1 is a separate owner-gated operation (L3: an owner-approved plan with holdpoints). Nothing in the Worker applies it, a deploy never applies it, and this document grants no production permission.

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

`src/canonical-producer-telemetry.js` emits three bounded, typed structured log events from facts the Producer already holds at a **confirmed durable transition**. It adds no D1 statement, subrequest or lease time, changes no recovery decision, cap, cadence or batch, and every call is wrapped so a telemetry failure never reaches a transition. Per-op ceilings and instance caps stay asserted by the existing budget suites on the same paths.

**Observation contract: at-least-once, not exactly-once.** Logs are not an outbox. A Workflow replay re-runs the instance body, so an event can be emitted again. Every event carries a stable `eid` (correlation key plus kind) and only durable facts or facts cached in a step result, never a fresh wall-clock `now`. The claim event is built inside the cached `claim` step. The observation record (progress, durable end, original attempt start) is a small plain object that travels WITH the existing `work` step result (no extra platform step or state) and is stripped before the result is used; a cached work result keeps the observation of the execution that produced it, and a result without one falls back to the memory of the current execution, whose absent facts are null. **Reader rule:** de-duplicate on `eid`; byte-identical repeats are expected for fully cached facts, but in an uncertain case (a crash between the work step and the end of the body, an older cached result) a later emission may carry fewer facts (`null`, `endObserved`, `progressObserved: false`): prefer the emission with more non-null facts and never read a null as zero. A transition this execution did not itself commit (an existing claim, an existing successor, a stop read back after a lost reply) is reported `observed: true` with the stored timestamp, or null; it is never presented as fresh. The hand-off time is reported only when the row proves it (pending, unclaimed, this successor instance, exactly one revision past the row the CAS started from); an already claimed successor's `updated_at` is its claim or renewal time and gives a null hand-off time.

| Event | Emitted | Fields (null = unknown, never zero) |
| --- | --- | --- |
| `canonical_producer_recovery_transition` | after a confirmed `takeover`, `relaunch`, `recover`, `reopen` or `identity_restart`, only when the row read back is exactly the expected one (same programme run, `pending` at epoch + 1, exactly one revision past the row read) | `eid`, `transition`, `class`, `stoppedBy` (allowlisted), `onsetAt` + `onsetSource` (`stop`, `lease_expiry` = lease + margin, `release`, `complete`; never an attempt start), `transitionAt` (durable admission time of our CAS), `transitionObserved`, `notBefore`, `dueDelayMs`, `onsetToTransitionMs`, `recoveryAttempts`, platform constants, ledger and baseline facts |
| `canonical_producer_claimed` | after the claim step | `eid`, `admittedAt` (durable pending-row time), `claimedAt` (the committed claim time; null when `claimObserved`), `claimDelayMs`, `class`, `recoveryAttempts`, raw streak facts, ledger facts |
| `canonical_producer_epoch_end` | at a confirmed durable end: certified `stopped`, `complete`, `handoff` or `handoff_unverified` (the hand-off CAS is durable though the create is not) | `eid`, `transition`, `at` (the stored terminal timestamp), `endObserved`, `class` and `stoppedBy` of the row that certified the stop (allowlisted), `claimedAt`, `attemptStartedAt` (wall clock of the FIRST work callback of the execution, kept across a same-memory step retry; null when never observed), `workStartDelayMs`, `firstDurableProgressAt`, `usefulProgress`, `usefulStart/End`, `progressPassNo`, `sliceAcks`, `uncertainSlices`, `failedOnlySlices`, `otherDurableAcks`, baseline facts, raw streak facts |

No event is emitted for an attempt, a dormant or `not_owner` result, a held chain, a lost revision CAS, or the early attach of a predecessor replayed after its hand-off.

**Progress (decision 3.2).** The driver already holds the run row before and after each acknowledged slice commit; an observer hook (`onSlice`, `onComplete`) forwards them. `U = n_applied + n_noop + n_kept` is compared only inside one known `(run_key, pass_no)`; `n_failed`, receipts, sweep settlements and a higher `pass_no` are never useful progress. `firstDurableProgressAt` is the stored `updated_at` of the first acknowledged row whose `U` grew. A replan or rebase inside the epoch, an unknown counter or an execution that did not observe the work from its start (a replay in fresh memory) reports `usefulProgress: null`, never false. An execution that ran the work and acknowledged no slice, with no uncertain slice, reports `usefulProgress: false` with `sliceAcks: 0`. A slice batch whose reply was lost or whose readback failed (it may have committed) is reported through the driver's existing commit-failure path as **uncertain**: `usefulProgress` is null (true only for a growth acknowledged before it), no first-progress time is claimed when the uncertain slice came first, and the end value is unknown. A readback that is not exactly one revision past the slice it started from, in the same run and pass, is not attributed (another writer's progress is never ours).

**Privacy.** Events carry no programme run id, Film, id list, SQL or payload. `corr` is `p<first 96 bits of SHA-256 of the run id>e<epoch>`: a pseudonymous join key, **not** anonymous (programme run ids are guessable, so a reader who can guess candidates can test them) and not a keyed MAC. `stoppedBy` is an allowlist (the classified run codes plus the chain stop codes), not a pattern; an unknown value is null. An epoch that is not a positive integer yields no event.

### Stage 3 boundary

Streak **notices** (onset, recovery) and per-streak accounting are Stage 3 (ADR 0238 acceptance matrix). Stage 2 emits only raw observational facts: `streakOpenAtClaim`, `streakStartedAt` and a wide pseudonymous `streakKey` of (run, streak start). No event asserts an onset or a recovery, and no threshold or recoverability is invented. Delivery of any notice is not part of this slice.

### Natural-event read plan (§2.6 lease measurement and decision 9)

No production fault, run, Scheduled Task or write is created to obtain an observation. Read the Worker `iptv` logs with the `cloudflare-observability-read` skill over a stated window and record, in a dated evidence note:

1. **Lease (§2.6), evaluated against the approved bounds, not inferred from recovery latency.** Query `canonical_producer_lease_summary` explicitly: per epoch the phase/unit/flush scope maxima and counts (`scopes`, `phaseOverBound`, `unitOverBound`), the renewal gap including the tail (`renewalGapMaxMs`, `tailMs`, `gapOverBound`), `renewalFailed`, `renewalLatencyMaxMs`; violations; and epochs with a claim event but no summary (a platform kill or a lost instance). Compare with `CHAIN_LEASE_MS` (300000), `CHAIN_BOUNDARY_MARGIN_MS` (15000), the phase and unit bounds of `canonical-producer-workflow.js`.
2. **Decision 9.** The three events above: counts per name, de-duplicated on `eid`; `onsetToTransitionMs` by `onsetSource` and `transition`; `claimDelayMs`; `dueDelayMs`; `workStartDelayMs`; the counts of `usefulProgress` true/false/null; `endObserved`. **First-progress latency:** join the claim, the end and the transition events of one epoch on `corr`/`eid`; latency is `firstDurableProgressAt - claimedAt` (and from the transition `onsetAt` through the same `corr` when both exist). Rows with a null end of the pair are excluded from the distribution and **counted separately** as unknown, never treated as zero.
3. Sample size and limits. A window with no event proves **no observed event** in that window and source, not that no natural recovery occurred (logs may be dropped or sampled). Platform timeout and retry are reported apart and never added to a latency. A missing field is unknown. The §2.6 acceptance and the production evidence stay OPEN until a natural sample exists.

## 0067 apply: delivery belongs to AIR-873 (no independent apply here)

The owner decision for applying this file is [AIR-873](https://trello.com/c/ErCrobvC) (global D1 schema delivery, v58 to v67, exact files 0059 to 0067, checkpoint E = 0067 after the stage-2 compatible deploy of this release, one owner GO with explicit holdpoints and expiry, atomic apply and readback per file, no automatic retry). AIR-772 holds the native prerequisite and owns only this file's compatibility and the 0067-specific checks below. This runbook proposes **no repeat apply, no new card and no new GO**; the exact operator and manifest are delivered by AIR-873 through `scripts/d1-migration-window-production.mjs`.

**Strict drained interval through readback (blocker until the AIR-873 plan supplies a verified mechanism).** Stage 2 code is probe-aware, but the guard of the file proves only the instant of the apply: it atomically refuses while any chain is `pending`, `active` or `released`, and it does not stop a launch, reopen or recovery between the apply and its readback. A supported way to hold the Producer quiet across apply and readback is not provided by this slice: `producer_chain_operator` `supersede` refuses `producer_not_held` since AIR-572 and no tool pauses the hourly reconcile. AIR-873 states natural drain only where necessary; for 0067 that is an **explicit blocker** until its plan names a supported, verifiable quiet condition for the whole interval. Do not treat a single natural window as that condition.

**Reading the drained state.** `producer_chain_operator` `status` answers `chains: {items, truncated}` and `ledgerSchema`, not a count. `blocked` is the operator's **action gate** for a `supersede` (for example `producer_not_held` is the normal refusal while the Producer runs), not read evidence, so it neither proves nor disproves a drained state. An empty list is proven only when the answer is HTTP 200, `chains` is not null, `chains.items` is empty and `chains.truncated` is false; an unreadable or invalid route, published state, schema or list (`chains: null`, a refused answer, `ledgerSchema` not `new`/`old`, a truncated list) proves nothing, and none of these is proof of a **sustained** drain across apply and readback. Prefer the exact bounded read-only chain-state checks that AIR-873 defines for its operator; this slice adds no hold mechanism and no independent apply. The listing is bounded and also shows historical recoverable stopped rows (the switch gate's predicate), so it is an input to the owner's judgement, not the atomic condition; the guard of the file is the atomic one.

**Holdpoints (inside the single AIR-873 GO, not a new GO per routine authorised read):** fresh authorised read-only preflight (the six checks above) and the Time Travel bookmark; the drained interval proven by the plan's verified condition immediately before the file and held through readback; the atomic apply of the single file; readback 1 to 5 of this runbook including `ledgerSchema: "new"`; stop on any mismatch, unknown or expiry. Stage 3 activation remains a separate gated card.

## Offline proof

`tests/migration-0067-producer-ledger.mjs` (guard refusals, additive apply, backfill under the 0023 triggers, CHECKs, no downgrade, no second apply, terminal chain) and `tests/canonical-producer-ledger.mjs` (three-state probe, seeding values, atomic dual write, veto at 5 in the SQL and JavaScript predicates, `stopRecovery`, operator and switch gate, old-writer refusal by the schema trigger, a decrease, a sixth restart, lost acknowledgement and unchanged `old` behaviour).

`tests/canonical-producer-telemetry.mjs` and the whole-Workflow assertions of `tests/canonical-producer-chain.mjs` (typed fields, onset not the attempt, old/new/invalid schema, replay, held, lost CAS, takeover, relaunch, a failing sink, bounded statements equal old vs new, no raw id).
