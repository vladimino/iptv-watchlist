# ADR 0238: The Canonical Producer recovers on the existing two-minute tick with a progress-accounted backoff, and `owner_epoch` is a fencing identity, not a lifetime admission budget

**Status:** Accepted  
**Original decision date:** 2026-12-05 (option A, Accepted; concept direction C of 2026-12-04 preceded it)  
**Recorded at:** 2026-12-05 (accepted after the independent design review of PR 1240)  
**Approval source:** [ADR owner decision A (Accepted), 2026-12-05, recorded by the Delivery Controller](https://github.com/vladimino/iptv-watchlist/pull/1240#issuecomment-7434959247) for reviewed HEAD `0e7c737` after the [independent design PASS](https://github.com/vladimino/iptv-watchlist/pull/1240#pullrequestreview-6201688979). Acceptance authorizes implementation, tests, documentation and routine delivery of this scope; it does not authorize applying the migration or any production operation.  
**Related work:** [AIR-772](https://trello.com/c/zUDQ3UiI) (stage 1); [AIR-731](https://trello.com/c/ALaWY1di) (Done; evidence scope); [RCA of the g524 timeout/replay](../evidence/orchestration/air-731-producer-g524-timeout-replay-rca-2026-12-04.md) (cited as RCA §n); [Concept Brief v2](https://trello.com/c/zUDQ3UiI#comment-6b129e159d8a199f15cc8bff) and the [independent challenge](https://trello.com/c/zUDQ3UiI#comment-6b12a9badbccff11625747d1) on the card; [PR 1240](https://github.com/vladimino/iptv-watchlist/pull/1240)  
**Supersedes:** None (amends the recovery clauses of [ADR 0141](0141-producer-workflow-chain-protocol.md) T-2/T-3, D3R.3/D3R.5 and D5, the Discovery-only scope of [ADR 0174](0174-discovery-only-fast-recovery-cron.md), the eligibility rule of [ADR 0208](0208-producer-outcome-events-delivery-store.md) decision 3, and the shared-counter wording of [ADR 0226](0226-proof-gated-restart-of-identity-unresolved-producer-stop.md); see Decision 10)  
**Superseded by:** None  
**Qualified by:** [ADR 0259](0259-catalog-enrichment-fast-recovery-on-the-existing-two-minute-tick.md) (Accepted 2026-12-16): the shared two-minute firing also hosts an independent Catalog Enrichment recovery path; Discovery and Producer rules are unchanged. **Qualified by [ADR 0265](0265-producer-identity-restart-on-the-two-minute-tick.md)** (Accepted 2026-12-20, AIR-977): the two-minute path runs the ADR 0226 proof-gated identity restart of a `fail_closed` `producer_identity_unresolved` stop on the same published generation; decisions 5, 6.2, 6.3 rule 2, 6.5, 7 and 8 (hourly-only identity cadence and the idle-path "no snapshot" sentence) are qualified; every other fail-closed class, the idle ceiling and the due function stay. **Qualified by** [ADR 0299](0299-owner-started-person-search-parity-pass-on-the-two-minute-tick.md) (Accepted 2026-12-25): the shared two-minute firing also takes one portion of an owner-started Person search parity pass as its own promise; the rules of this record are unchanged.
**Amended by ADR 0269:** [ADR 0269](0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted** 2026-12-21, option C + C-gap; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1827#issuecomment-7917877290)) changes the repair-lite child set (via ADR 0266 decision 3) so `film_credits` is not required after D8b retirement. Cadence, lease and epoch rules of this record stay. Current runtime does not require the credits child (`EPG_FILM_CREDITS_RETIRED=true`). Status remains **Accepted**.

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

Prevention is delivered and proven before the shared tick changes. The order of the three operations is fixed: **stage-2 code, then the migration, then stage-3 activation.**

- **Stage 2 (prevention, recovery semantics unchanged).** Delivers Decision 2 and the telemetry of Decision 9. The code is probe-aware: it probes the schema (the columns of 3.1 **and** the trigger of Decision 7, like the existing `unitResultColumnProbe`). With the migration absent it behaves exactly as today. With the migration applied it **writes only observational and mirrored facts**: the plan baseline of 3.1 (seeded at claim, restart, handoff and rebase) and, in the proof-gated restart's own UPDATE, `identity_restarts` **in addition to** the old `recovery_attempts` increment (a dual write, so that no admission is ever missing from either counter). It reads **exactly one new fact for a decision, as a safety veto only**: with a proven new schema every proof-gated consumer (the restart, `proofGatedRecoverable`, `stopRecovery`, the SQL predicates) additionally requires `identity_restarts < 5` on top of its old checks, so a rollback from stage 3 to stage 2 cannot admit a sixth proof restart. Everything else keeps its old meaning: `recovery_attempts` and its `+1` at `recoverChain`, the caps, the ladder, the hourly-only recovery and the epoch cap stay as today. Stage 3 reads **only** the ledger. Stage 2 is proven by offline fault injection and natural-event reads.
- **Migration.** The additive migration of Decision 3 and 7 is a **file** delivered with stage 2; its application to production is a separate owner-gated operation under the existing D1 migration process, never a deploy side effect. It must be applied **after** the stage-2 code is deployed (the trigger of Decision 7 refuses an identity restart that does not advance `identity_restarts`, which the old code cannot do).
- **Stage 3 (recovery).** Only after stage-2 evidence and an applied, probed migration: Decisions 4 to 8 become active (the fast Producer path on the shared tick, the epoch-cap change, the streak accounting, the due gate, the proof ledger as the only authority). Three schema states are **separate and consistent in every SQL and JS consumer**: (a) *proven old schema* (columns and trigger absent): today's rules unchanged, the fast path answers a typed `progress_schema_absent`; (b) *proven new schema*: the rules of this ADR; (c) *malformed, partial or unreadable* (some columns or the trigger missing, a probe error): **fail closed**, no proof-gated restart, no fast decision, typed `progress_schema_invalid`. No flag is added by default; rollback is Decision 11.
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

### 3. Progress evidence and the streak (additive schema: stage-2 file, stage-3 semantics)

3.1 **What existing facts can and cannot prove.** The run counters are cumulative per run row and survive a fingerprint replay (`openEpgRun`, `pass_no+1`), so a scalar counter cannot say whether it describes the same plan or a re-visited prefix: with a changed fingerprint every epoch, a prefix of already-covered units is re-processed as `n_noop` and the counter rises while the tail never advances. No existing fact orders anything against **epochs** either: `chain.updated_at` is overwritten by every lease renewal, the Workflow step cache of a dead instance is unreadable, `canonical_producer_unit_result` holds only units that did **not** simply succeed (no set of successes), and the receipt table has no `run_key` and settles to `applied`/`abandoned`. Within one `(run_key, pass_no)`, however, the plan is fixed (a fingerprint change is a new `pass_no`), each unit is committed at most once per pass and the cursor only moves forward, so the cumulative counters grow there **exactly by newly consumed units**. The minimal durable state is therefore a **plan-scoped baseline** of three nullable integers on `canonical_producer_chain`, plus the proof ledger of Decision 7 (four additive columns in all, `CHECK >= 0`):

- `progress_generation`, `progress_pass`, `progress_mark`: the input generation, the run `pass_no` and the useful-progress value `U` of the current run at the last epoch-creating transition.
- `identity_restarts` (Decision 7).

3.2 **Definitions, from durable facts only.**

- `U` = `n_applied + n_noop + n_kept` of the run row `epg:P:g` for the chain's current generation. `n_failed`, `revision`, lease renewal, strike writes, a generation change and receipt or sweep settlements are **never** useful progress for a streak.
- **Credit** (a streak reset) is earned only when **all** hold at an epoch-creating transition: `progress_generation = input_generation`, `progress_pass = pass_no of the run now`, and `U_now > progress_mark`. Anything else (a NULL baseline, a different generation, a different `pass_no` because the plan was replayed, no run row) is **no credit** and **re-seeds** the baseline to `(input_generation, pass_no_now, U_now)`. Repeated prefixes after a replan therefore never reset a streak, and alternating fingerprints never do either, however the cumulative counters rise. Within a stable plan the **within-pass delta** of `U` is bounded by `unit_count` (the cumulative counters are not: they survive a replay), so credit inside one plan cannot repeat forever.
- **Re-seeding is part of every writer that changes the generation**: `claimChain` (which sets `input_generation`), `rebaseChain`, `restart` with a moved generation and `reopenChain` write `progress_generation = new generation` and clear `progress_pass` and `progress_mark` in their own UPDATE, so a baseline never describes another generation. A row the old code changed without re-seeding has a generation that differs from `input_generation` and is, by the rule above, no credit.
- **Plan consumption** `C` admits a **handoff** only and never resets a streak (3.4).

3.3 **Atomic accounting at the epoch-creating CAS.** The streak moves in exactly one place, the single UPDATE of `restart` (takeover, recover, relaunch, reopen) and of `handoffChain`, using a sub-select of the run row in the same batch: `recovery_attempts = CASE WHEN credit THEN 0 ELSE recovery_attempts + 1 END`, `streak_started_at` set when the value becomes 1 and cleared on reset, the baseline set as above. A failed stop, a duplicate stop response and a lost reply cannot double count (one CAS-guarded row, truth read from D1); a takeover of a dead owner is accounted by the same rule; a stop writes no counter; `recoverChain` loses its unconditional `+1`. A handoff, which 3.4 admits only inside the epoch's reference plan, resets on credit and otherwise leaves the streak unchanged (it never adds one); it **always re-seeds** the baseline to the current `(generation, pass_no, U)`, which is by construction the continuing plan. Stage 2 does not write `recovery_attempts` differently; this switch is stage 3.

3.4 **Handoff admission.** At a budget boundary the instance compares the run row it recorded when it **opened its current plan** (`openEpgRun` result: `created`, `resume` or `replay`, with `run_key`, `pass_no` and counters) with a readback at the boundary. A handoff is allowed iff consumption advanced **within that same plan**: the counters including `n_failed` grew (a failed-only slice is consumption: the cursor moved and units reached a durable failed result, finite per plan), **or** the instance itself acknowledged at least one receipt settlement (a `reconcileEpgRun` answer with `considered > 0`; receipt and sweep work at a fixed cursor is consumption, finite by the number of unsettled receipts, and **no streak credit** because the receipt table has no `run_key`). **Plan discontinuity.** The reference plan of an epoch is the chain baseline `(progress_generation, progress_pass)` seeded at the CAS that created the epoch; when that baseline is NULL, absent or for another generation (initial launch, a claim that moved the generation, a rebase), it is the plan the instance **first opened** in this epoch. If the plan the instance holds at the boundary has a different `pass_no` than the reference plan (a replan **inside the same generation**, including one before the first work phase), the instance does **not** hand off, whatever it consumed in the new plan: it stops `producer_no_progress` (class `transient`) and takes the ordinary rate-bounded recover path, whose CAS re-seeds the baseline to the new plan with no credit and `+1` on the streak. The next epoch then works inside a stable reference plan, where finite failed-only or receipt/sweep consumption hands off normally. A rebase or a new publication moves the **generation** and re-seeds the reference plan (new publication: a new launch); it is not a same-generation discontinuity. Alternating plans A, B, A, B therefore cost one stop per epoch and reach the plateau; they cannot hand off immediately in a loop. The price is one short delay (rung 1, two minutes) after a genuine same-generation replan, accepted for correctness. With no admission the instance stops: `producer_budget_infeasible` (`fail_closed`) **only** if it also made no ambiguous operation (a lost reply, an unreadable readback) and acknowledged no consumption, i.e. the budget provably cannot fit; otherwise `producer_no_progress` (class `transient`) so that a lost reply never produces a false "infeasible". This closes the no-credit hand-off loop: every handoff is within the reference plan, every plan discontinuity is a gated stop.
### 4. `owner_epoch` is monotone fencing identity, not an admission budget (direction E1; stage 3)

`CHAIN_EPOCH_CAP` stops being a terminal bound for every path that recovers real work (`handoffChain`, `restart` for takeover, relaunch, reopen, recover and recover-identity, `stopRecovery`). No replacement constant is introduced. The epoch rate is bounded by what already gates each transition: handoff by 3.4, recover and takeover by the due function of Decision 5, reopen and rebase by `CHAIN_PROGRESS_RELAUNCH_CAP=8` and `CHAIN_REBASE_CAP=8` (unchanged; note that rebase counts are per invocation and progress relaunches do not count every fingerprint change, which is why 3.4 and Decision 8 carry the replan bound), identity restart by Decision 7. All consumers change together and a test asserts they agree on every chain row: `restart`, `handoffChain`, `takeoverChain`, `recoverChain`, `stopRecovery`, `PROOF_GATED_OPEN_SQL`/`proofGatedRecoverable`, `PRODUCER_OPEN_CHAIN_PREDICATE`, `PRODUCER_OPEN_CHAINS_SQL`, the chain operator and the Monitor facts. `producer_chain_epoch_cap` remains a recognised historical code and is still `terminal`.

### 5. One admission function and the ladder (stage 3)

`recover` and `takeover` of an ordinary recoverable chain are admitted by **one pure function used by both the hourly reconcile and the fast path**, evaluated on the chain row read at its `revision` and a read of its current run (so the later CAS revalidates exactly what was decided):

`notBefore = max(leaseFloor, ladderFloor, retryFloor)` and the path acts iff `now >= notBefore`, with real execution time (`Date.now()` at the decision), never `controller.scheduledTime`.

- `leaseFloor` = `lease_expires_at + CHAIN_BOUNDARY_MARGIN_MS` for `pending` and `active`; none for `stopped`.
- `ladderFloor` = `updated_at + delay(rung)`, where `rung = 0` on credit (3.2) and `recovery_attempts + 1` otherwise. `updated_at` is the stop time of a stopped chain and the last sign of life of an owner, so a dead owner that kept renewing is not penalised for the time before its death. It is **computed, not stored**: no second queue or clock.
- `retryFloor` = the existing `next_attempt_at`, **reused as the one durable not-before fact for a genuine retry constraint only** (a typed error's `Retry-After`). It is written at the stop (or at the epoch-creating CAS) only when such a constraint exists, otherwise NULL, and it is **cleared by the next epoch-creating CAS** (consumed). A cron after the owner died therefore still sees it. An old-writer stop leaves its hour-scale value there; the new code honours it once (conservative) and the next CAS clears it.

**Exempt, each by its own existing admission rule, not by this gate:** initial launch, the proof-gated restart (hourly, fresh proof, `identity_restarts`), authority-class restarts (hourly, unchanged), `relaunch` of a `released` chain, `reopen` and `rebase` (their caps), and a handoff **inside the epoch's reference plan** (3.4); a handoff across a plan discontinuity does not exist, it is a stop that this gate admits. The statement that every epoch is gated by the due function is withdrawn; the rate table of Decision 8 lists the gate per transition.

**Initial parameters, not measured values:** `delay` is 0 (next tick), then 2, 4 and 8 minutes, then a plateau of 15 minutes for `transient` and `receipt`. The tick quantum (2 minutes) is the floor; a persistent outage costs at most about 96 epochs a day and adds at most 15 minutes after the cause disappears; the hour-scale ladder is retired. A missing `Retry-After` is not zero and none is invented. The constants are tuned from the telemetry of Decision 9 within engineering autonomy; **any terminal-by-count stop for these classes** needs an ADR amendment. Safe terminal stays `fail_closed`, `terminal`, `producer_budget_infeasible` (3.4), an explicit hold and stale authority; unknown or unreadable state is **no decision and no write**, never terminal by count and never "absent". A durably stopped transient with a due time is a decision; an unreadable chain is not.
### 6. The fast Producer path on the existing tick (stage 3)

6.1 **One clock, isolated domains.** No new cron, schedule, framework or durable sleep. The existing `1-59/2 * * * *` firing keeps `reconcileDiscoveryRecovery` unchanged and additionally starts `reconcileProducerRecovery` as an independent promise with its own catch, typed failure and call ceiling. Independent promises isolate exceptions only; they do not isolate an invocation-level OOM, timeout or subrequest exhaustion. Stage 3 therefore proves offline, with the metered environment, that the combined tick (Discovery path, Producer idle path and the largest Producer action) stays inside the invocation's subrequest, time and memory margin, and carries a Discovery regression test; it does not assume the platform numbers. EPG, Ratings, Monitor and the hourly report keep their frequency.

6.2 **Addressed reads and real cost.** The path reads, in order and stopping at the first "nothing to do": the delivery hold and the Workflow binding; the Film/Person marker; the published pointer `(P, g)` (the published reader issues several physical statements, not one); `readChain(P)` by key. No scan of nonterminal chains, no snapshot, no plan build, no `acquireSealedSnapshot`, no `drainOutcomes`, no outcome-schema probe in the idle path. The physical D1 statement count of an idle tick is **measured in the metered test and asserted with a ceiling (initial: 40)**; this ADR does not assume three statements. Idle writes: zero.

6.3 **Eligibility, mutually exclusive, with precedence and anchors.** Rules are evaluated in this order on the row of the published `P`:

| # | Chain row | Fast path |
|---|---|---|
| 1 | no chain, other `P`, `released`, `complete`, `superseded` | `noop` (hourly: launch, supersede, relaunch, reopen) |
| 2 | `stopped` with `fail_closed`, `terminal`, `exhausted`, `authority`, or `stopped_by=producer_identity_unresolved` | `noop` (hourly: owner decision, authority/hold semantics unchanged, proof-gated probe). **Authority classes are never fast-retried** (RCA §4.3) |
| 3 | `stopped` `transient` or `receipt`, `now >= notBefore` | `recover` through `recoverChain` |
| 4 | `stopped` `transient` or `receipt`, `now < notBefore` | `noop` |
| 5 | `pending`, lease plus margin elapsed, `now >= notBefore` | `takeover` through `takeoverChain` |
| 6 | `pending`, lease plus margin elapsed, `now < notBefore` | `noop` |
| 7 | `pending`, lease not elapsed, age `now - updated_at` of at least one tick | `ensure-successor` |
| 8 | `pending`, lease not elapsed, age below one tick | `noop` (in flight) |
| 9 | `active`, lease plus margin elapsed, `now >= notBefore` | `takeover` |
| 10 | `active`, lease plus margin elapsed, `now < notBefore` | `noop` |
| 11 | `active`, lease valid | `noop` (a live owner is never taken over) |

`notBefore` is the Decision 5 function (real time, current run read), the same one the hourly reconcile applies to the same rows; both paths revalidate through the revision CAS. The age anchor of rule 7 is `updated_at` written by the restart or handoff CAS. **Immediately before** a create the path re-reads and requires: the chain `pending` at the observed epoch with the deterministic `owner_instance` and no claim, the published `(P, g)` unchanged, the marker open, the hold false. The create uses the same deterministic id with the bounded tries of 2.5. Every write goes through the existing marker fence, authority pin and `revision` CAS; there is **no new SQL write path**. A lost create reply is not a refusal: the next tick re-enters rule 7. An unreadable marker, pointer or chain, a held authority or `producer_cas_lost` is a typed non-decision.

6.4 **Races.** The fast tick, the hourly reconcile, a handoff and a repeated or overlapping tick all mutate through the same CAS and deterministic id; exactly one **fenced writer** exists, the losers see `producer_cas_lost` or `attached` and do nothing. Fast ticks never coincide with minute 0; an overlap with a long hourly run is resolved by the CAS. The path does not extend a lease.

6.5 **What it does not promise.** A dead or lost owner is taken over about `lease (<=5 min) + 15 s + <=120 s` after its last renewal (about 7.3 minutes) when the streak is at rung 0, and a recoverable stop one tick after its due time, instead of at the next hour. Cloudflare cron delivery is best effort: this is **not a hard real-time schedule**; a skipped firing costs one more tick and the hourly path stays the residual fallback for everything the fast path leaves out. Initial launch of a new published run stays hourly (a faster launch is a separate product question).

### 7. ADR 0226 keeps its own, atomically counted budget, enforced at the schema boundary

The proof-gated restart keeps `CHAIN_RECOVERY_ATTEMPT_CAP=5`, the fresh read-only proof for the same `(P, g)`, sync-owned membership, the hourly cadence and every existing fence; it loses only the epoch term. The **unit** is an **admitted restart**: `identity_restarts` is incremented by the restart's own single UPDATE (a restart that enters `pending` and dies counts; the first refusal before any restart does not, which preserves exactly five restarts). One predicate, defined once, `identity_restarts >= 5` blocks, and the SQL, the JS, `stopRecovery`, the switch gate, the operator and the Monitor consume it. The outcome table is not the ledger.

**The migration carries the compatibility protocol** (the application stays a separate owner-gated operation):

1. It adds the four columns with `CHECK >= 0`, and **backfills `identity_restarts = recovery_attempts` for every existing row** (an upper bound of the old shared counter, never more permissive; the table has one row per programme run). After it there is no uninitialised or legacy row to interpret.
2. It adds a **trigger on `canonical_producer_chain`** that aborts any UPDATE which is an identity restart (`OLD.owner_state = 'stopped'`, `OLD.stopped_by = 'producer_identity_unresolved'`, `NEW.owner_state = 'pending'`, `NEW.stopped_by IS NULL`) unless **`OLD.identity_restarts < 5` and** `NEW.identity_restarts = OLD.identity_restarts + 1`; it aborts any UPDATE that decreases `identity_restarts`, and any UPDATE that increases it which is **not** that identity restart (the increment is exclusive to an admitted proof restart). The bound 5 is therefore enforced by the schema for **every** writer, including a compatible stage-2 dual writer after a rollback; the literal is part of the migration, so changing the cap needs a new migration. A refusal surfaces as the typed `producer_identity_ledger_refused`: the reconcile treats it exactly like the existing capped result (`identityCapped`, held path, critical Monitor issue and operator "open" predicate through the one definition), never as success and never as a retry loop. An old hourly reconciler (an overlapping deploy or a rollback) can therefore **not** admit an identity restart without the ledger: its restart is refused at the schema boundary, the chain stays stopped (fail closed), and no admission can be missing between sequential writers. The order of Decision 1 (stage-2 code first, which dual-writes) keeps the proof-gated restart working throughout.
3. Stage 2 dual-writes `identity_restarts` and the old `recovery_attempts` and applies the ledger as a veto (Decision 1); stage 3 reads only `identity_restarts`. **Implementation proof obligation:** the backfill statement and every new UPDATE shape must satisfy the existing 0023 triggers (revision `+1`, the authority-open guard, the epoch trigger); stage 2 proves this offline before the migration can be accepted for application. An ordinary streak can neither exhaust nor erase this budget.

States are those of Decision 1: proven old schema (today's shared counter), proven new schema (the ledger), malformed or unreadable (fail closed, no restart). Forward recovery after a rollback is a redeploy of stage-2 code; the ledger and the trigger remain correct meanwhile.
### 8. Rate and resource bound

Each epoch-creating path has its **own** gate; the sum is linear because all of them write the one chain row through one revision CAS.

| Transition without credit | Gate and bound |
|---|---|
| recover (transient, receipt) | the Decision 5 function: ladder to the 15 min plateau, plus a persisted `Retry-After` |
| takeover of expired `pending` or `active` (dead owner, lost stop, create lost) | the same function (lease floor, ladder floor, retry floor); accounted at its CAS (3.3) |
| alternating failed stop and expiry, mixed paths | the same row and function; no path skips the accounting |
| progress-backed handoff | needs consumption within the plan (3.4); a replan without consumption stops |
| authority restart, relaunch | hourly, existing rules |
| proof-gated restart | hourly, proof, `identity_restarts < 5` |
| rebase, reopen | existing caps 8 and 8; a new generation is an external publication |
| ensure-successor | not an epoch; at most `CREATE_TRIES` platform calls per actor per tick, only while `pending` and not expired, at most three ticks per claim window |

**D1 spend, derived ceilings (not measurements).** One epoch costs at most the fast reads (asserted ceiling 40), the CAS attempt, the create (up to three platform calls per try) and one instance of at most the instance cap (which already contains `R_end`); a **killed owner may have spent its whole budget and an unknown spend is booked at the ceiling.** **A losing CAS still spends its attempted transaction**, and a lost create race still spends its calls: with the fast path and the hourly reconcile as two actors the pre-entry overhead of an epoch is at most doubled (two CAS attempts, two create series), which the test asserts as a ceiling. For the **gated ordinary recover and takeover only**, at the plateau, the no-progress case is bounded by about 96 epochs a day times (instance cap plus the doubled pre-entry overhead); `notBefore` is wall-clock, so a skipped or delayed tick does not multiply it. The figure does **not** describe the exempt paths (their own rules apply) and the doubling applies only to the CAS attempt and the create series, not to the instance work. It is a ceiling under the Workers Paid baseline, not a quota or a gate. Repeated or overlapping ensure ticks add at most the ensure-successor row above.
### 9. Telemetry measures latency and deduplicates notices

Typed events (kinds and times only: no Film, id list, SQL or payload) carry **separate** fields: `onsetAt` (the first observable signal: a stop's `at`, or `lease_expires_at` plus margin for a dead owner; **not** the attempt start and not the platform timeout until it elapsed), `attemptStartedAt`, `platformTimeoutMs` and `platformRetryMs` (platform constants, reported apart), `notBefore` and the due/tick delay, `claimedAt`, `firstDurableProgressAt`, `recoveryAttempts`, `class`, `transition`, `progressMark`, `progressPass`. Latency is joined on `(P, epoch)`; no target such as "p50 2 minutes" is asserted. Acceptance is read from natural events with the sample and its limits stated; no fault is manufactured in production. Degradation and recovery **notices** derive from the chain state (a stopped-recoverable chain with `recovery_attempts` at or above a threshold, keyed by `streak_started_at`), so there is one notice per streak onset and one on recovery, never one per retry.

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

- **Order and states.** Stage-2 code, then the migration, then stage 3 (Decision 1). The three schema states (old, new, invalid) are the same in every consumer.
- **Old code after the migration.** Its ordinary recoveries still work (they ignore the new columns and add to `recovery_attempts`); its identity restart is **refused by the trigger** (Decision 7), so the proof budget cannot lose an admission. It does not re-seed the baseline when it changes the generation, so a stale baseline is no credit (3.2).
- **Chains the new rules took past the old caps.** A chain at `owner_epoch >= 64` or `recovery_attempts >= 5` produced under the new rules is, for the old code, `held` or `producer_chain_epoch_cap`. `reopenChain` refuses `terminal`, `fail_closed` and `exhausted`, and a new generation of the **same** `P` is not a new `P`, so such a chain stays stopped under the old code until a **new published programme run** starts a new chain. The safe recoveries are forward: redeploy the new code or an owner-approved operator action; **nothing unholds a historical unsafe row automatically**.
- **Failed migration or probe.** A failed or partial application is the *invalid* state: fail closed (no proof-gated restart, no fast decision), hourly ordinary recovery as today; the migration is re-applied or repaired under its own gate.
- Pinned Workflow behaviour: a running instance keeps the code it started with; both versions honour the same owner fence, so concurrent data writers are impossible, and the accounting-loss risk between sequential writers is closed by the trigger, not by the fence.
- **Residual limitations, stated at acceptance.** Rolling back never removes the columns or the trigger (a schema revert is its own gated operation); after the trigger exists an old writer cannot restart an identity-stopped chain until stage-2 code is redeployed; the migration literal for the cap 5 changes only by a new migration; rows stopped at the new epoch or attempt levels stay stopped under old code (above); the plan baseline is conservative, so a genuine same-generation replan costs one short stop. Owner acceptance of this ADR is acceptance of the design **including the migration as a file**; its **production application remains a separate owner-gated operation** under the existing D1 migration process.
- Reverting the code restores hourly-only recovery. Deployment grants no production run, retry, lease reset, backfill, migration application or manual producer start; each keeps its own gate. No separate flag is proposed.
## Alternatives considered

- **A. In-instance durable recover only (ADR 0098 style).** Does not see a lost instance. Not chosen.
- **B. A new separate Producer cron.** Rejected by the independent review (the existing tick is the detector).
- **C+. The existing tick plus an in-instance wake.** Not chosen; a second mechanism only if measured latency demands it.
- **E2. Keep the absolute epoch cap 64** and **E3. a progress-scoped cap with a column.** Rejected (finite by construction; a column kept only for a cap). The columns of Decision 3 exist for progress accounting and the proof ledger, not for a cap.
- **In-memory `totals.progressed` as the anchor** (earlier draft): rejected by review (failed-only slices, lost meter, no baseline for a dead owner).
- **Outcome rows as the proof ledger** (earlier draft): rejected by review (delivery evidence, counts the first refusal, history unproven).
- **A scalar cumulative `U` baseline and an `updated_at`-only due time** (second draft): rejected by review (repeated prefixes after a replan reset the streak; a persisted `Retry-After` was lost; an old writer could drop a proof admission). Replaced by the plan-scoped baseline, the single reused `next_attempt_at` and the schema-boundary trigger.

## Consequences

- A recoverable stop or lost owner is recovered within minutes under the stated parameters, without a new schedule or durable mechanism; Discovery and Producer share a clock and keep separate paths and ceilings.
- `recovery_attempts` now means "consecutive no-progress epochs", which is what ADR 0141 says; Monitor and outcome facts that read it as "restarts" change meaning and are updated together.
- A persistent outage yields up to about 96 attempts a day at the plateau instead of stopping after five; the Monitor must show the streak and the oldest unrecovered `onsetAt`.
- Costs: one additive migration with a backfill and a trigger (separately gated), one pure planner, a changed epoch-creating UPDATE, five predicates that tests keep in agreement.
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
| S3 stop write fails, owner then dead | takeover at `notBefore`; accounted once by the CAS |
| S3 alternating failed stop / expiry / recoverable stop | one row, one due function; rungs rise, plateau reached; no fast-rung loop |
| S3 killed owner after spending its budget | spend booked at the ceiling; per-epoch cost within the derived ceiling |
| S3 progress then stop; receipt-only progress; failed-only slice; replan with surviving counters | reset only on `U` advance; failed-only consumes (handoff) but never resets; replan without `U` stops `producer_no_progress` |
| S3 unknown baseline after a generation change | no progress (conservative) |
| S3 alternating fingerprints, a replayed prefix of `n_noop` units each epoch, a stable plan whose tail never advances, across many epochs | no credit while the plan differs or only a prefix is revisited; rungs rise to the plateau; credit only for `U` growth inside one `(generation, pass_no)` |
| S3 generation change at claim, rebase, restart, reopen; NULL baseline; no run row; old writer changed the generation | baseline re-seeded or stale, never credit |
| S3 actual handoff decisions through alternating fingerprints A, B, A, B across many epochs (including a replan before the first work phase); a stable plan with failed-only and receipt/sweep-only epochs; normal initial launch and a new publication | a same-generation discontinuity never hands off: one stop per epoch, rungs rise to the plateau, no immediate no-credit loop; healthy stable-plan handoff throughput unchanged; launch and rebase re-seed the reference plan; no false `producer_budget_infeasible`, `producer_no_progress` for ambiguity |
| S3 identity ledger: old code admits an identity restart after the migration | refused by the trigger; chain stays stopped; no admission lost |
| S3 stage 3 at five admissions, ordinary streak reset to zero, rollback to the stage-2 dual writer, attempted sixth restart, forward deploy; failed or partial migration; probe error | no sixth admission even with a compatible dual writer (veto and trigger); a refusal is typed and held, never success; invalid state fails closed; old-schema state unchanged |
| S3 persisted `Retry-After` and owner death, then a later tick or the hourly reconcile | `retryFloor` honoured from `next_attempt_at`; cleared by the next epoch-creating CAS; an old-writer value honoured once |
| S3 expired `pending` or `active` with `notBefore` in the future | `noop` (rules 6 and 10), not a takeover |
| S3 hourly reconcile and fast path on the same rows | the same decision from the same function; exempt paths keep their own rules |
| S3 losing CAS and overlapping ensure ticks | spend within the asserted ceiling (two actors) |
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

Stage 1 (this PR): this file and the ADR registry only. Stage 2: the migration file (four columns, backfill, trigger) and its [registry](../../migrations/README.md) row (status unapplied), [D1 schema contract](../reference/data/d1-schema.md), [producer-driver reference](../reference/data/producer-driver.md), the work-step admission and stop/handoff contract, the Producer recovery and Monitor runbooks, and dated fault-injection evidence. Stage 3: [scheduling and orchestration](../architecture/scheduling-and-orchestration.md) and [observability and failures](../architecture/observability-and-failures.md) diagrams with actual rendered QA, the [Scheduled Task contract](../reference/scheduled-tasks.md) (confirmation of no change), the amendment notes on the registry entries of ADR 0141, 0174, 0208 and 0226, and the acceptance evidence. The diagram below is the proposed stage-3 decision flow, not current runtime.

```mermaid
flowchart TD
  T[existing 2-minute tick] --> D[reconcileDiscoveryRecovery unchanged]
  T --> P[reconcileProducerRecovery isolated]
  P --> G{hold, marker open, schema state, published P g, chain by key}
  G -- any read fails, schema invalid or not open --> N1[noop or typed failure]
  G -- ok --> C{chain row}
  C -- released, complete, authority, fail_closed, other P --> N2[noop: hourly duties]
  C -- stopped transient or receipt --> Q{now at or after notBefore}
  Q -- no --> N3[noop]
  Q -- yes --> R[recover through existing CAS]
  C -- pending --> W{lease plus margin elapsed}
  W -- yes --> B1{now at or after notBefore}
  B1 -- yes --> K[takeover through existing CAS]
  B1 -- no --> N6[noop: not before]
  W -- no, age at least one tick --> E[ensure successor: same id create after revalidation]
  W -- no, younger --> N4[noop: in flight]
  C -- active --> A{lease plus margin elapsed}
  A -- no --> N5[noop: live owner]
  A -- yes --> B2{now at or after notBefore}
  B2 -- yes --> K
  B2 -- no --> N6
  K --> I[new epoch instance]
  R --> I
  E --> I
```

## Evidence

- **Original decision:** option A, Accepted, 2026-12-05 ([owner decision](https://github.com/vladimino/iptv-watchlist/pull/1240#issuecomment-7434959247)); concept direction C preceded it.
- **Implementation:** none; stage 1 is design only.
- **Dated verification:** offline code read of `main` `02515ef` on 2026-12-05 (no production read, run, schedule or flag change). Cost figures are derived ceilings from `CHAIN_COST`, `CHAIN_SUBREQUEST_LIMIT`, `CHAIN_HEADROOM`, the lease constants and 720 ticks a day; none is a measured service level.
- **Uncertainty:** the cause of the g524 `film_person_unavailable` and of the 600 s overrun (INCONCLUSIVE); the real renewal gap and phase durations (RCA §5); cron jitter; the physical statement cost of the run-row sub-select inside the CAS; the Retry-After sources of the typed errors; the physical statement count of the published reader; the shared-invocation margin.

## Follow-ups

Stages 2 and 3 of [AIR-772](https://trello.com/c/zUDQ3UiI) start only after this ADR is Accepted; the migration application is its own gated operation. A faster launch of a new published run, if wanted, is a separate card.
