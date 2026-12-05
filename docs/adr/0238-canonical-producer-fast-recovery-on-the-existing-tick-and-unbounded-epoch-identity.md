# ADR 0238: The Canonical Producer recovers on the existing two-minute tick with a progress-accounted backoff, and `owner_epoch` is a fencing identity, not a lifetime admission budget

**Status:** Proposed  
**Original decision date:** concept direction C of 2026-12-04 (Concept Review, not this ADR); final decision pending  
**Recorded at:** 2026-12-05 (revised after the independent design review of PR 1240, HOLD on `11778e0`)  
**Approval source:** not documented (the final ADR-specific Product Owner decision is still required by the [ADR merge gate](../process/agent-workflow.md#adr-merge-gate)). Concept direction only: [owner direction C, relayed on the card](https://trello.com/c/zUDQ3UiI#comment-6b12aaa4047bccb9f58eff45), which is not ADR acceptance and not a production authorization.  
**Related work:** [AIR-772](https://trello.com/c/zUDQ3UiI) (stage 1); [AIR-731](https://trello.com/c/ALaWY1di) (Done; evidence scope); [RCA of the g524 timeout/replay](../evidence/orchestration/air-731-producer-g524-timeout-replay-rca-2026-12-04.md) (cited as RCA §n); [Concept Brief v2](https://trello.com/c/zUDQ3UiI#comment-6b129e159d8a199f15cc8bff) and the [independent challenge](https://trello.com/c/zUDQ3UiI#comment-6b12a9badbccff11625747d1) on the card; [PR 1240](https://github.com/vladimino/iptv-watchlist/pull/1240)  
**Supersedes:** None (amends the recovery clauses of [ADR 0141](0141-producer-workflow-chain-protocol.md) T-2/T-3, D3R.3/D3R.5 and D5, the Discovery-only scope of [ADR 0174](0174-discovery-only-fast-recovery-cron.md), the eligibility rule of [ADR 0208](0208-producer-outcome-events-delivery-store.md) decision 3, and the shared-counter wording of [ADR 0226](0226-proof-gated-restart-of-identity-unresolved-producer-stop.md); see Decision 10)  
**Superseded by:** None

## Context

Confirmed by the RCA and a read of `main` (`02515ef`):

1. **Idle time dominates.** In g524 about 164 of 174 minutes were idle. A `work-1` step overran the 600 s platform timeout, the platform retry re-entered the instance, and the replay marker stopped the chain `producer_work_replayed` (class `transient`). A stop that could not be written left the chain `active` until its lease expired and the next hourly `reconcileProducerChain` took it over (epoch 3, 54 minutes). The cause of `film_person_unavailable` and of the overrun is **INCONCLUSIVE**; this ADR removes the proven mechanisms and adds the observability that closes the gap, it does not claim the root cause.
2. **The hourly reconcile is the only launcher and takeover** (ADR 0141 T-2/T-3). The existing `1-59/2 * * * *` cron (ADR 0174) dispatches to `reconcileDiscoveryRecovery` only.
3. **Recovery is bounded by terminal counts, not by progress.** `recoverChain` adds one `recovery_attempts` unconditionally and nothing resets it, contrary to ADR 0141 D3R.3. Transient and receipt classes stop at `CHAIN_RECOVERY_ATTEMPT_CAP=5`, at the 24 h window and at `CHAIN_EPOCH_CAP=64` (which healthy handoffs and takeovers also consume). The ladder is 1/2/4/8/8 hours.
4. **`owner_epoch` is a fencing token.** The chain table requires `>=1` and a trigger forbids a decrease; the claim nonce and the deterministic instance id `producerInstanceId(P, epoch)` do the rest. The cap 64 is an admission policy in `restart`, `handoffChain`, `stopRecovery` (ADR 0208) and `PROOF_GATED_OPEN_SQL` (ADR 0226).
5. **The in-instance progress signal is weak.** `onDurable` fires after **every** successful slice flush, including a slice that settled only failed units (driver `flush`), so `totals.progressed` is true for failed-only consumption, and it lives in the instance memory, which a replay loses. The yield path already says: no durable consumption at a budget boundary is `producer_budget_infeasible` (`fail_closed`), otherwise a handoff (`yieldBudget`). `openEpgRun` on a changed fingerprint (`pass_no+1`) clears cursor and strikes but keeps the cumulative counters; `rebases` is a per-invocation local.
6. **The D5 meter is in memory and per execution.** A re-entry of the same epoch (a step retry, or a replayed instance with fresh memory) cannot know what the failed attempt spent; the code relies on the re-entry spending at most the end reserve (`CHAIN_COST.end=80`). `handOver` ignores the `createInstance` result; the `rebase` and `continue` recursions bypass `successorDecision`; there is no wall-clock term.
7. **ADR 0226 shares the counters.** Its restart consumes one `recovery_attempts` and respects the epoch cap.

## Decision

### 1. Staging and activation (normative)

The change is delivered in two code stages after acceptance, so that prevention is proven before the shared tick changes.

- **Stage 2 (prevention, inert recovery).** Delivers Decision 2 (admission, budget across attempts, verified handoff, stop with readback, cause retention), the additive migration of Decision 3 as a **file** (its application to production is a separate owner-gated operation under the existing D1 migration process, never a deploy side effect), the progress accounting code **dormant** (it activates only when a column probe proves the migration applied, like the existing `unitResultColumnProbe`), and the telemetry of Decision 9. The tick, the caps, the ladder and the hourly reconcile stay as today. Stage 2 is proven by offline fault injection and natural-event reads, without activating fast recovery.
- **Stage 3 (recovery).** Only after stage-2 evidence: Decisions 4 to 8 become active: the fast Producer path on the shared tick, the epoch-cap change, the streak accounting, the new ladder and the separated proof ledger. Where the progress columns are absent, or any read of them is unreadable, the code applies today's rules unchanged (dormant, typed `progress_columns_absent`). No feature flag is added by default; rollback is Decision 11.

### 2. Prevention contract at the work step (stage 2; RCA §4.1–§4.3, §4.5)

2.1 **Absolute attempt deadline.** At `work` entry the instance records `attemptStart = Date.now()` and derives `deadline = attemptStart + STEP_TIMEOUT - safety`, with `STEP_TIMEOUT` one constant tied to the Workflow step configuration (600 s today). It is checked at **every** `work()` entry, **including the rebase and continue recursions**, before snapshot acquisition, before `buildEpgPlan`, before each receipt page, before each slice and unit, before the sweep and before the completion claim. A phase starts only if the remaining time is at least its measured upper bound plus the end-path time reserve. The pass deadline is derived from the remainder (`min(sliceDeadlineMs, deadline - end reserve - unit bound)`), not a fixed 270 s, so two-pass instances survive. Safety, phase bounds and the reserve come from the measured phase durations of RCA §5 (M2/M3); this ADR fixes the rule, not the numbers.

2.2 **What is not claimed.** A running D1 call, a unit and the snapshot and plan phases are not cancellable. The bound is a pre-admission ceiling, not a guarantee. The contract promises **fewer timeouts, not none**; the residual overrun is the job of the replay path (2.4). A late result of an abandoned attempt carries the old epoch, nonce and revision and fails the owner fence.

2.3 **One budget across all attempts of an epoch.** D5 is admitted over **calls and statements together**. The end path of an epoch is not "80 per execution" but a worst case that is reserved **up front**, before any work is admitted: `R_end = entry + REPLAY_MAX x r_replay + STOP_TRIES x r_stop + READBACK_MAX x r_read + CREATE_TRIES x r_create`, where `REPLAY_MAX` is the configured platform step retry limit (5 today), each re-entry is booked at its own ceiling although its meter is lost (a replay never trusts a fresh meter as a fresh allowance), `STOP_TRIES`, `READBACK_MAX` and `CREATE_TRIES` are the bounded counts of 2.4 and 2.5, and an operation with a lost reply is booked **once at its ceiling** (a readback that finds the commit durable does not book it again). The work admission ceiling becomes `instance cap - R_end`. The instance cap and the headroom stay the existing `0.5 x CHAIN_SUBREQUEST_LIMIT`; the per-operation ceilings are replaced by metered values from the tests below, and any number quoted in this ADR is a derived ceiling, not a measurement. Separately budgeted: the **instance** (this rule), the **tick** (Decision 6, its own ceiling) and the **invocation** of the shared scheduled handler (Decision 6).

2.4 **Stop with readback, one table.** A stop attempt is followed by a readback of the chain:

| Readback | Meaning | Action (bounded by the reserved counts) |
|---|---|---|
| `stopped`, same epoch, expected `stopped_by` | stop durable (also when its reply was lost) | done |
| `active`, same epoch and nonce | stop did not commit | retry the stop at the **read** revision (CAS), at most `STOP_TRIES` |
| another epoch or state | not the owner any more | end quietly |
| unreadable | unknown | re-read at most `READBACK_MAX` times, **never write**; after the bound end quietly (the lease then falls to the takeover of Decision 6) |

The work step is wrapped so that a thrown error reaches the instance body and takes this table.

2.5 **Verified handoff and ensure-successor.** `handOver` reports success only on a verified create or attach (`started`, `attached`) or an observed claim; `ok:false` is `unverified`. On an uncertain create the predecessor re-reads the chain and retries the **same deterministic id** (never a new epoch) after each revalidation: the chain is still `pending` at epoch N+1 with that `owner_instance` and no claim; the published `(P, g)` is unchanged; the marker is `d1`/`open`; the delivery hold is `false`; no explicit pause. Attempts are bounded by `CREATE_TRIES` (the existing `CHAIN_CREATE_ATTEMPTS`, up to three platform calls each). A predecessor replayed after the handoff CAS gets a branch before `not_owner`: pending at N+1 with the deterministic owner instance means ensure-successor (attach only; it never claims and never advances the epoch). A platform `exists` answer proves only that the **id exists**, not that a live instance holds the claim; a stale create that lands after a takeover may exist and must fail `claimChain`. The guarantee is **exactly one fenced writer**, not one platform instance across different epochs.

2.6 **Lease and admission boundary (not a promised renewal).** A renewal cannot interrupt an outstanding non-cancellable call. The rule is therefore: an operation is admitted only if its measured upper-bound duration fits the remaining lease minus the margin; the lease is renewed at phase boundaries; a call that returns after its lease lapsed finds the owner fence moved (a takeover advanced the epoch) and ends without a write. Stage 2 measures the maximum operation duration and renewal gap against `CHAIN_LEASE_MS` plus margin (throughput/lease check) and, if a phase can exceed it, splits the phase or lowers its admission bound; it does not widen the margin.

2.7 **First-cause retention.** At the failure site the Worker emits one bounded `producerEventLog` line with the error `name`, a D1 error category, the unit kind, the instance, epoch, pass and phase (no ids, no message text beyond an allowlist). `stopped_by` keeps its current mapping (an unclassified throw is still `film_person_unavailable`), so no schema change is needed for the cause.

### 3. Progress evidence and the streak (additive schema, stage 2 file, stage 3 active)

3.1 **What existing facts can and cannot prove.** The run counters are monotone per run row and are written only by `commitSlice` together with the cursor. They are read-only evidence of work, but no existing fact orders them against **epochs**: `chain.updated_at` is overwritten by every lease renewal, the Workflow step cache of a dead instance is unreadable, and the outcome rows exist only for stops. A takeover of a dead owner therefore has no surviving baseline. The RCA §4.4 left exactly this question open. The minimal durable state is **two additive integer columns on `canonical_producer_chain`** (`progress_mark` nullable, `identity_restarts` `NOT NULL DEFAULT 0`, both `CHECK >= 0`, no backfill, no trigger change beyond the existing column list):

- `progress_mark`: the useful-progress value `U` of the chain's current run at the last epoch-creating transition (NULL means "never accounted by the new code").
- `identity_restarts`: the admitted proof-gated restarts of this chain (Decision 7).

3.2 **Definitions, from durable facts only.**

- **Useful progress** `U` = `n_applied + n_noop + n_kept` of the run row `epg:P:g` for the **current** generation, plus the number of this run's receipts in a settled state (one indexed count in the same statement; if stage 2 cannot prove the index, receipt-only progress is not counted: conservative). `n_failed`, `revision`, lease renewal, strike writes and a generation change are **never** useful progress.
- **Plan consumption** `C` = `U + n_failed`, together with the cursor of the same `(run_key, pass_no, fingerprint)`. It admits a **handoff** only (2.5 and 3.4) and never resets a streak.
- A generation change moves `run_key`: the counters of the new run row start at zero, so a comparison across generations is **unknown** and unknown is "no progress" (conservative). A rebase or reopen is a move of the input, not recovery work: it re-seeds `progress_mark` with the new run's `U` and leaves the streak to the transition rules below.

3.3 **Atomic accounting at the epoch-creating CAS.** The streak moves in exactly one place, the single UPDATE of `restart` (takeover, recover, relaunch, reopen) and `handoffChain`, through a statement in that same batch: `recovery_attempts = CASE WHEN U_now > progress_mark THEN 0 ELSE recovery_attempts + 1 END`, `streak_started_at` set when the value becomes 1 and cleared on reset, `progress_mark = U_now`, where `U_now` is a sub-select over the run row read in the same batch. Consequences: a failed stop, a duplicate stop response and a lost reply cannot double count (one CAS-guarded row, truth read from D1); a **takeover of a dead owner is accounted by the same rule** (no baseline in memory is needed); a stop writes no counter; `recoverChain` loses its unconditional `+1`. A handoff only resets (progress) or leaves the value unchanged; it never adds one (it requires consumption, 3.4). On the first new-code transition of a row with `progress_mark IS NULL`, `identity_restarts` is seeded to `MAX(identity_restarts, recovery_attempts)` (an over-seed that is never more permissive for ADR 0226).

3.4 **Handoff admission and replans.** At a budget boundary the instance compares the run row it read at invocation entry with the row it reads at the boundary (a readback of durable state, not a callback bit; a lost reply is a readback of the truth). A handoff is allowed only if consumption `C` advanced **within the same `(run_key, pass_no, fingerprint)`** (a failed-only slice is consumption: the cursor moved and units reached a durable failed result, finite per plan). If `pass_no` or the fingerprint changed during the instance and `U` did not advance, the instance does **not** hand off: it stops `producer_no_progress` (class `transient`) and the ladder applies. No consumption at all stays `producer_budget_infeasible` (`fail_closed`, unchanged: a deterministic budget that can never fit is not an infinite transient). Repeated replans without useful progress therefore end in stops and are rate-bounded by the due function of Decision 5, never in a hand-off loop; an input that moves faster than work completes is also visible through `pass_no` in the telemetry.

### 4. `owner_epoch` is monotone fencing identity, not an admission budget (direction E1; stage 3)

`CHAIN_EPOCH_CAP` stops being a terminal bound for every path that recovers real work (`handoffChain`, `restart` for takeover, relaunch, reopen, recover and recover-identity, `stopRecovery`). No replacement constant is introduced. The epoch rate is bounded by what already gates each transition: handoff by 3.4, recover and takeover by the due function of Decision 5, reopen and rebase by `CHAIN_PROGRESS_RELAUNCH_CAP=8` and `CHAIN_REBASE_CAP=8` (unchanged; note that rebase counts are per invocation and progress relaunches do not count every fingerprint change, which is why 3.4 and Decision 8 carry the replan bound), identity restart by Decision 7. All consumers change together and a test asserts they agree on every chain row: `restart`, `handoffChain`, `takeoverChain`, `recoverChain`, `stopRecovery`, `PROOF_GATED_OPEN_SQL`/`proofGatedRecoverable`, `PRODUCER_OPEN_CHAIN_PREDICATE`, `PRODUCER_OPEN_CHAINS_SQL`, the chain operator and the Monitor facts. `producer_chain_epoch_cap` remains a recognised historical code and is still `terminal`.

### 5. One due function and the ladder (stage 3)

The same pure function is used by the hourly reconcile and the fast path: `dueAt(chain, U_now) = updated_at + delay(rung)` with `rung = 0` if `U_now > progress_mark`, else `recovery_attempts + 1`; for a `pending` or `active` chain it is additionally not earlier than `lease_expires_at + CHAIN_BOUNDARY_MARGIN_MS`. `updated_at` is the stop time of a stopped chain and the last sign of life of an owner, so a dead owner that kept renewing is not penalised for the time before its death. `next_attempt_at` is no longer a gate (it stays readable and is not written by the new code; the old code treats NULL as due, which only makes it recover at its hourly tick). All admission uses the **real execution time** (`Date.now()` at the decision), never `controller.scheduledTime`, which can be stale.

**Initial parameters, not measured values:** `delay` is 0 (next tick), then 2, 4 and 8 minutes, then a plateau of 15 minutes for `transient` and `receipt`. The tick quantum (2 minutes) is the floor; a persistent outage costs at most about 96 epochs a day and adds at most 15 minutes after the cause disappears; the hour-scale ladder is historical and is retired. A real `Retry-After` on a typed error is honoured as `max(delay, Retry-After)`; an absent value is not zero and none is invented. The constants are code constants tuned from the telemetry of Decision 9 within engineering autonomy; **any terminal-by-count stop for these classes** needs an ADR amendment. Safe terminal stays `fail_closed`, `terminal`, `producer_budget_infeasible`, an explicit hold and stale authority; unknown or unreadable state is **no decision and no write** (retried at the next tick), never terminal by count and never "absent". A **durably stopped transient with a due time** is a decision (recover when due); an unreadable chain is not.

### 6. The fast Producer path on the existing tick (stage 3)

6.1 **One clock, isolated domains.** No new cron, schedule, framework or durable sleep. The existing `1-59/2 * * * *` firing keeps `reconcileDiscoveryRecovery` unchanged and additionally starts `reconcileProducerRecovery` as an independent promise with its own catch, typed failure and call ceiling. Independent promises isolate exceptions only; they do not isolate an invocation-level OOM, timeout or subrequest exhaustion. Stage 3 therefore proves offline, with the metered environment, that the combined tick (Discovery path, Producer idle path and the largest Producer action) stays inside the invocation's subrequest, time and memory margin, and carries a Discovery regression test; it does not assume the platform numbers. EPG, Ratings, Monitor and the hourly report keep their frequency.

6.2 **Addressed reads and real cost.** The path reads, in order and stopping at the first "nothing to do": the delivery hold and the Workflow binding; the Film/Person marker; the published pointer `(P, g)` (the published reader issues several physical statements, not one); `readChain(P)` by key. No scan of nonterminal chains, no snapshot, no plan build, no `acquireSealedSnapshot`, no `drainOutcomes`, no outcome-schema probe in the idle path. The physical D1 statement count of an idle tick is **measured in the metered test and asserted with a ceiling (initial: 40)**; this ADR does not assume three statements. Idle writes: zero.

6.3 **Eligibility, mutually exclusive, with precedence and anchors.** Rules are evaluated in this order on the row of the published `P`:

| # | Chain row | Fast path |
|---|---|---|
| 1 | no chain, other `P`, `released`, `complete`, `superseded` | `noop` (hourly: launch, supersede, relaunch, reopen) |
| 2 | `stopped` with `fail_closed`, `terminal`, `exhausted`, `authority`, or `stopped_by=producer_identity_unresolved` | `noop` (hourly: owner decision, authority/hold semantics unchanged, proof-gated probe). **Authority classes are never fast-retried** (RCA §4.3) |
| 3 | `stopped` `transient` or `receipt` and `now >= dueAt` | `recover` through `recoverChain` |
| 4 | `stopped` `transient` or `receipt` and `now < dueAt` | `noop` |
| 5 | `pending` and lease plus margin elapsed (and `now >= dueAt`) | `takeover` through `takeoverChain` |
| 6 | `pending`, lease not elapsed, age `now - updated_at` of at least one tick | `ensure-successor` |
| 7 | `pending`, lease not elapsed, age below one tick | `noop` (in flight) |
| 8 | `active`, lease plus margin elapsed (and `now >= dueAt`) | `takeover` |
| 9 | `active`, lease valid | `noop` (a live owner is never taken over) |

The age anchor of rule 6 is `updated_at` written by the restart or handoff CAS. **Immediately before** a create the path re-reads and requires: the chain `pending` at the observed epoch with the deterministic `owner_instance` and no claim, the published `(P, g)` unchanged, the marker open, the hold false. The create uses the same deterministic id with the bounded tries of 2.5. Every write goes through the existing marker fence, authority pin and `revision` CAS; there is **no new SQL write path**. A lost create reply is not a refusal: the next tick re-enters rule 6. An unreadable marker, pointer or chain, a held authority or `producer_cas_lost` is a typed non-decision.

6.4 **Races.** The fast tick, the hourly reconcile, a handoff and a repeated or overlapping tick all mutate through the same CAS and deterministic id; exactly one **fenced writer** exists, the losers see `producer_cas_lost` or `attached` and do nothing. Fast ticks never coincide with minute 0; an overlap with a long hourly run is resolved by the CAS. The path does not extend a lease.

6.5 **What it does not promise.** A dead or lost owner is taken over about `lease (<=5 min) + 15 s + <=120 s` after its last renewal (about 7.3 minutes) when the streak is at rung 0, and a recoverable stop one tick after its due time, instead of at the next hour. Cloudflare cron delivery is best effort: this is **not a hard real-time schedule**; a skipped firing costs one more tick and the hourly path stays the residual fallback for everything the fast path leaves out. Initial launch of a new published run stays hourly (a faster launch is a separate product question).

### 7. ADR 0226 keeps its own, atomically counted budget (stage 3)

The proof-gated restart keeps `CHAIN_RECOVERY_ATTEMPT_CAP=5`, the fresh read-only proof for the same `(P, g)`, sync-owned membership, the hourly cadence and every existing fence; it loses only the epoch term. The **unit** is an **admitted restart**: `identity_restarts` is incremented by the proof-gated restart's own single UPDATE (so a restart that enters `pending` and dies still counts, and the **first** refusal before any restart does not, which preserves exactly five restarts as today). Blocking at `identity_restarts >= 5` is one predicate defined once and consumed by the SQL, the JS, `stopRecovery`, the switch gate, the operator and the Monitor. The outcome table is **not** used as the ledger (it is delivery evidence, not an admission record, and its historical completeness is unproven). Legacy and mixed versions: while `progress_mark IS NULL` the effective value is `MAX(identity_restarts, recovery_attempts)` (the old shared counter, never more permissive); the first new-code transition seeds `identity_restarts` as in 3.3. An unreadable or malformed value, or an absent column, **fails closed** (no restart). An ordinary streak can neither exhaust nor erase this budget.

### 8. Rate and resource bound

Every epoch-creating path is gated by the one due function of Decision 5 over the one chain row, so the sums are linear, not multiplicative.

| Transition without useful progress | Bound |
|---|---|
| recover (transient, receipt) | `dueAt` ladder, plateau 15 min |
| takeover of expired `pending` or `active` (dead owner, lost stop, create lost) | `dueAt`: at least the lease plus margin, and the rung delay because the CAS accounts the takeover (3.3) |
| alternating failed stop and expiry, mixed paths | the same row, the same due function; no path skips the accounting |
| handoff | needs consumption (3.4); a replan without useful progress stops |
| rebase, reopen | existing caps 8 and 8; a new generation is an external publication |
| ensure-successor | at most `CREATE_TRIES` calls per tick, only while `pending`, at most three ticks per claim window |

**D1 spend, derived ceiling (not a measurement).** One epoch costs at most the fast reads (ceiling 40), the CAS, the create (up to three platform calls per try) and one instance of at most the instance cap (headroom times the subrequest limit, which already contains `R_end`). A **killed owner may have spent its full instance budget before dying, and an unknown spend is booked at the ceiling, never at zero.** At the plateau this bounds the no-progress case to about 96 epochs a day times the instance cap plus the pre-entry cost; the figure is a ceiling under the Workers Paid baseline, not a quota or a gate. Overlapping ticks add only idle reads. A tick that finds `producer_cas_lost` spends only its reads.

### 9. Telemetry measures latency and deduplicates notices

Typed events (kinds and times only: no Film, id list, SQL or payload) carry **separate** fields: `onsetAt` (the first observable signal: a stop's `at`, or `lease_expires_at` plus margin for a dead owner; **not** the attempt start and not the platform timeout until it elapsed), `attemptStartedAt`, `platformTimeoutMs` and `platformRetryMs` (platform constants, reported apart), `dueAt` and the due/tick delay, `claimedAt`, `firstDurableProgressAt`, `recoveryAttempts`, `class`, `transition`, `progressMark`. Latency is joined on `(P, epoch)`; no target such as "p50 2 minutes" is asserted. Acceptance is read from natural events with the sample and its limits stated; no fault is manufactured in production. Degradation and recovery **notices** derive from the chain state (a stopped-recoverable chain with `recovery_attempts` at or above a threshold, keyed by `streak_started_at`), so there is one notice per streak onset and one on recovery, never one per retry.

### 10. What changes in Accepted contracts, and what does not

| Contract | Changed | Kept |
|---|---|---|
| ADR 0141 T-2/T-3 | takeover and recover of `transient`/`receipt` and of expired owners may also be admitted by the two-minute tick | one epoch-fenced owner, lease, margin, CAS, deterministic id, hourly reconcile as fallback and as the only launcher |
| ADR 0141 D3R.3 | the code resets the streak on useful progress and counts at the epoch-creating CAS | the contract text |
| ADR 0141 D3R.5 | "exhausted means held" no longer applies to `transient`, `receipt` | still applies to `fail_closed`, `terminal`, `authority`, proof-gated at its own cap |
| ADR 0141 D5 | the epoch cap is no longer terminal for recoverable paths; the end path is reserved up front over all attempts | per-instance admission, headroom, `producer_budget_infeasible` |
| ADR 0174 | scope widened from Discovery-only to Discovery plus an isolated Producer fast path on the same expression | no new cron; Discovery behaviour and idle cost unchanged |
| ADR 0208 decision 3 | `stopRecovery` is `eligible` for `transient`/`receipt` regardless of attempts, window and epoch; the `held` outcome is no longer produced for them | the semantics for proof-gated and owner classes; historical rows immutable |
| ADR 0226 | the epoch term and the shared counter go; `identity_restarts` is the ledger | proof requirements, sync-owned membership, cap 5, hourly cadence |

Not changed: Access, secrets, feature flags, Scheduled Tasks, the cron expressions, the Film/Person marker, per-film identity isolation (ADR 0228), AIR-730 (frozen), the authority-class semantics.

### 11. Compatibility, rollback and forward recovery

- **Schema.** Two additive columns; the old code ignores them. Applying the migration is a separate owner-gated operation; until then stage 3 stays dormant.
- **Old code on new rows.** The old `recoverChain` adds one at recover and does not touch `progress_mark`: counts only grow, which is conservative. A chain at `owner_epoch >= 64` or `recovery_attempts >= 5` produced under the new rules is, for the old code, `held` or `producer_chain_epoch_cap`. `reopenChain` refuses `terminal`, `fail_closed` and `exhausted`, and a new generation of the **same** `P` is not a new `P`, so such a chain stays stopped under the old code until a **new published programme run** starts a new chain. The safe recoveries are forward: redeploy the new code (the chain is then recoverable under its rules) or an owner-approved operator action; **nothing unholds a historical unsafe row automatically**.
- **Pinned Workflow behaviour.** A running instance keeps the code version it started with; the old and new `work` steps both honour the same fence, so a mixed fleet is safe, and the new accounting acts only on the CAS it writes.
- Reverting the code restores hourly-only recovery. Deployment grants no production run, retry, lease reset, backfill or manual producer start; each keeps its own gate. A separate flag is not proposed; if review wants a kill-switch it is its own owner decision.

## Alternatives considered

- **A. In-instance durable recover only (ADR 0098 style).** Does not see a lost instance. Not chosen.
- **B. A new separate Producer cron.** Rejected by the independent review (the existing tick is the detector).
- **C+. The existing tick plus an in-instance wake.** Not chosen; a second mechanism only if measured latency demands it.
- **E2. Keep the absolute epoch cap 64** and **E3. a progress-scoped cap with a column.** Rejected (finite by construction; a column kept only for a cap). The columns of Decision 3 exist for progress accounting and the proof ledger, not for a cap.
- **In-memory `totals.progressed` as the anchor** (earlier draft): rejected by review (failed-only slices, lost meter, no baseline for a dead owner).
- **Outcome rows as the proof ledger** (earlier draft): rejected by review (delivery evidence, counts the first refusal, history unproven).

## Consequences

- A recoverable stop or lost owner is recovered within minutes under the stated parameters, without a new schedule or durable mechanism; Discovery and Producer share a clock and keep separate paths and ceilings.
- `recovery_attempts` now means "consecutive no-progress epochs", which is what ADR 0141 says; Monitor and outcome facts that read it as "restarts" change meaning and are updated together.
- A persistent outage yields up to about 96 attempts a day at the plateau instead of stopping after five; the Monitor must show the streak and the oldest unrecovered `onsetAt`.
- Costs: one additive migration (separately gated), one pure planner, a changed epoch-creating UPDATE, five predicates that tests keep in agreement.
- Risks: the fast takeover exposes any live instance whose renewals lapse (2.6); a combined-tick invocation limit (6.1); both are measured in stage 2/3 before activation.

## Fault-injection and test matrix

Stage 2 (inert recovery) and stage 3 (active) rows are marked S2/S3; each is offline first, natural events for acceptance.

| Case | Expected |
|---|---|
| S2 reply lost before / after the entry marker | replay stops once; epoch budget includes `R_end`; no double spend |
| S2 five step retries exhausted near the call limit **and** near the statement limit | total of attempts within the instance cap; end path still fits |
| S2 stop write fails; readback `stopped` / `active` / other epoch / unreadable | exactly the 2.4 table; unreadable never writes |
| S2 create lost at handoff; predecessor replayed after the CAS | ensure-successor attach only; a stale create fails `claimChain`; one fenced writer |
| S2 deadline checked in the rebase and continue recursions, before snapshot, plan, each receipt page, slice, sweep, completion | no phase starts without time for itself plus the end reserve |
| S2 operation duration vs lease plus margin | measured; phase split or lower admission, margin not widened |
| S2 first-cause line | present, bounded, allowlisted fields only |
| S3 stop write fails, owner then dead | takeover at `dueAt`; accounted once by the CAS |
| S3 alternating failed stop / expiry / recoverable stop | one row, one due function; rungs rise, plateau reached; no fast-rung loop |
| S3 killed owner after spending its budget | spend booked at the ceiling; per-epoch cost within the derived ceiling |
| S3 progress then stop; receipt-only progress; failed-only slice; replan with surviving counters | reset only on `U` advance; failed-only consumes (handoff) but never resets; replan without `U` stops `producer_no_progress` |
| S3 unknown baseline after a generation change | no progress (conservative) |
| S3 live owner, valid lease, repeated and overlapping ticks, plus the hourly reconcile | `noop` / single winner; losers spend only reads |
| S3 pending: age below / above one tick; expired; `exists` answer; revalidation fails (generation, marker, hold) | rules 5 to 7 exactly; no create on a failed revalidation |
| S3 unreadable marker, pointer, chain, ledger column | typed non-decision, never terminal, never "absent" |
| S3 70 healthy progress handoffs | no epoch cap; unique ids; fence intact |
| S3 transient streak of 20 then an identity stop | `identity_restarts` unchanged; not exhausted |
| S3 identity: first refusal, five admitted restarts, a restart that dies in `pending`, lost create, legacy history, mixed version, malformed column | exactly five restarts; fail closed on unknown; one predicate everywhere |
| S3 budget infeasible | stays `fail_closed` |
| S3 `Retry-After` present / absent | honoured as `max`; absent is not zero |
| S3 ladder function | pure, monotone, plateau; no terminal-by-count |
| S3 idle tick | at most the asserted statement ceiling, zero writes |
| S3 combined tick vs Discovery | no regression; the combined invocation stays inside the measured margin; a throw in one path does not fail the other |
| S3 consumers agree | `stopRecovery`, open-chain SQL, operator, switch gate and Monitor answer identically per chain row |
| S3 notices | one per streak onset and one on recovery |

## Documentation impact (by stage)

Stage 1 (this PR): this file and the ADR registry only. Stage 2: the migration file and its [registry](../../migrations/README.md) row (status unapplied), [D1 schema contract](../reference/data/d1-schema.md), [producer-driver reference](../reference/data/producer-driver.md), the work-step admission and stop/handoff contract, the Producer recovery and Monitor runbooks, and dated fault-injection evidence. Stage 3: [scheduling and orchestration](../architecture/scheduling-and-orchestration.md) and [observability and failures](../architecture/observability-and-failures.md) diagrams with actual rendered QA, the [Scheduled Task contract](../reference/scheduled-tasks.md) (confirmation of no change), the amendment notes on the registry entries of ADR 0141, 0174, 0208 and 0226, and the acceptance evidence. The diagram below is the proposed stage-3 decision flow, not current runtime.

```mermaid
flowchart TD
  T[existing 2-minute tick] --> D[reconcileDiscoveryRecovery unchanged]
  T --> P[reconcileProducerRecovery isolated]
  P --> G{hold, marker open, published P g, chain by key}
  G -- any read fails or not open --> N1[noop or typed failure]
  G -- ok --> C{chain row}
  C -- released, complete, authority, fail_closed, other P --> N2[noop: hourly duties]
  C -- stopped transient or receipt --> Q{now at or after dueAt}
  Q -- no --> N3[noop]
  Q -- yes --> R[recover through existing CAS]
  C -- pending --> W{lease plus margin elapsed}
  W -- yes --> K[takeover through existing CAS]
  W -- no, age at least one tick --> E[ensure successor: same id create after revalidation]
  W -- no, younger --> N4[noop: in flight]
  C -- active --> A{lease plus margin elapsed}
  A -- yes --> K
  A -- no --> N5[noop: live owner]
  K --> I[new epoch instance]
  R --> I
  E --> I
```

## Evidence

- **Original decision:** concept direction only (linked above); the final ADR decision is pending.
- **Implementation:** none; stage 1 is design only.
- **Dated verification:** offline code read of `main` `02515ef` on 2026-12-05 (no production read, run, schedule or flag change). Cost figures are derived ceilings from `CHAIN_COST`, `CHAIN_SUBREQUEST_LIMIT`, `CHAIN_HEADROOM`, the lease constants and 720 ticks a day; none is a measured service level.
- **Uncertainty:** the cause of the g524 `film_person_unavailable` and of the 600 s overrun (INCONCLUSIVE); the real renewal gap and phase durations (RCA §5); cron jitter; the settled-receipt count index; the Retry-After sources of the typed errors; the physical statement count of the published reader; the shared-invocation margin.

## Follow-ups

Stages 2 and 3 of [AIR-772](https://trello.com/c/zUDQ3UiI) start only after this ADR is Accepted; the migration application is its own gated operation. A faster launch of a new published run, if wanted, is a separate card.
