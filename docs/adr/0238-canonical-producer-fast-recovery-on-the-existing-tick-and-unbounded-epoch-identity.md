# ADR 0238: The Canonical Producer recovers on the existing two-minute tick with a bounded no-progress backoff, and `owner_epoch` is a fencing identity, not a lifetime admission budget

**Status:** Proposed  
**Original decision date:** concept direction C of 2026-12-04 (Concept Review, not this ADR); final decision pending  
**Recorded at:** 2026-12-05  
**Approval source:** not documented (the final ADR-specific Product Owner decision is still required by the [ADR merge gate](../process/agent-workflow.md#adr-merge-gate)). Concept direction only: [owner direction C, relayed on the card](https://trello.com/c/zUDQ3UiI#comment-6b12aaa4047bccb9f58eff45), which is not ADR acceptance and not a production authorization.  
**Related work:** [AIR-772](https://trello.com/c/zUDQ3UiI) (stage 1); [RCA of the g524 timeout/replay](../evidence/orchestration/air-731-producer-g524-timeout-replay-rca-2026-12-04.md); [Concept Brief v2](https://trello.com/c/zUDQ3UiI#comment-6b129e159d8a199f15cc8bff) and the [independent challenge](https://trello.com/c/zUDQ3UiI#comment-6b12a9badbccff11625747d1) on the card  
**Supersedes:** None (amends the recovery clauses of [ADR 0141](0141-producer-workflow-chain-protocol.md) T-2/T-3, D3R.3/D3R.5 and D5, the Discovery-only scope of [ADR 0174](0174-discovery-only-fast-recovery-cron.md), the eligibility rule of [ADR 0208](0208-producer-outcome-events-delivery-store.md) decision 3, and the shared-counter wording of [ADR 0226](0226-proof-gated-restart-of-identity-unresolved-producer-stop.md); see Decision 11)  
**Superseded by:** None

## Context

Confirmed by the [g524 RCA](../evidence/orchestration/air-731-producer-g524-timeout-replay-rca-2026-12-04.md) and a read of `main` (`02515ef`):

1. **Idle time dominates, not work time.** In g524 about 164 of 174 minutes were idle. A `work-1` step overran the platform timeout (600 s), the platform retry re-entered the instance, and the replay marker stopped the chain `producer_work_replayed` (class `transient`). A stop that could not be written (`recorded:false`) left the chain `active` until its lease expired and the next **hourly** `reconcileProducerChain` took it over (epoch 3, 54 minutes). The cause of `film_person_unavailable` and of the 600 s overrun is **INCONCLUSIVE**; this ADR does not claim to remove it (stage 2 adds observability and removes the proven mechanisms).
2. **The hourly reconcile is the only launcher and takeover** (ADR 0141 T-2/T-3): `src/worker.js` runs it on the `0 * * * *` cron. The existing `1-59/2 * * * *` cron (ADR 0174) dispatches to `reconcileDiscoveryRecovery` only.
3. **Recovery is bounded by terminal counts, not by progress.** `recoverChain` adds one `recovery_attempts` unconditionally and nothing resets it (ADR 0141 D3R.3 says the streak resets on committed progress: the code does not do it). Transient and receipt classes stop at `CHAIN_RECOVERY_ATTEMPT_CAP=5`, at the 24 h `CHAIN_RECOVERY_WINDOW_MS`, and at `CHAIN_EPOCH_CAP=64` (also reached by healthy handoffs and takeovers). The ladder `recoveryBackoffMs` is 1/2/4/8/8 hours.
4. **`owner_epoch` is a pure fencing token.** The chain table only requires `>=1` and a trigger forbids a decrease; the claim nonce and the deterministic instance id `producerInstanceId(P, epoch)` do the rest. The cap 64 is an admission policy implemented in `restart`, `handoffChain`, `stopRecovery` (ADR 0208) and `PROOF_GATED_OPEN_SQL` (ADR 0226).
5. **ADR 0226 shares the counters.** Its restart consumes one `recovery_attempts` and respects the same epoch cap; with Decision 3 below an ordinary transient streak would otherwise exhaust a budget that belongs to identity proof.
6. **Existing facts the design reuses** (all read in code): `commitSlice` is the only writer of the run counters (`n_applied`, `n_noop`, `n_kept`, `n_failed`) and moves them with the cursor in one UPDATE; the replay on a changed fingerprint (`openEpgRun`, `pass_no+1`) clears cursor and strikes but not the counters; in the instance `totals.progressed` is set only by an **acknowledged** durable commit (a slice, a settle, a receipt reconcile, a completion: `reconciled`/`onDurable` in `runProducerWorkflow`); `markWorkEntered` renews the lease and moves the revision before any work, which is what makes a platform retry a replay stop.

## Decision

### 1. One recovery clock, two independent domain paths

No new cron, schedule, framework or durable sleep. The existing `1-59/2 * * * *` firing (odd minutes, never minute 0, 720 per day) keeps `reconcileDiscoveryRecovery` unchanged and additionally starts `reconcileProducerRecovery`. Both run as independent promises in the same `scheduled` handler; each catches its own error, logs its own typed failure, has its own D1 call ceiling, and neither awaits or gates the other. The hourly cron and `reconcileProducerChain` are unchanged except for the points below. EPG, Ratings, Monitor and the hourly report keep their frequency.

### 2. The fast Producer path is addressed, not a faster full reconcile

`reconcileProducerRecovery` performs exactly these reads, in this order, and stops at the first that says "nothing to do": (a) the static delivery hold (`PRODUCER_DELIVERY_HOLD`) and the Workflow binding; (b) the Film/Person authority marker (`state==='open'`); (c) the published pointer `(P, g)`; (d) `readChain(P)` by key. **Idle cost: at most three keyed reads and no write per tick (about 2,160 reads per day at 720 ticks)**; no `listNonterminalChains`, no snapshot, no plan build, no `acquireSealedSnapshot`, no `drainOutcomes`, no outcome-schema probe in the idle path. The chain row already carries every column the decision needs (`owner_state`, `lease_expires_at`, `recovery_class`, `next_attempt_at`, `stopped_by`, `input_generation`). A pure `fastProducerPlan(chain, published, marker, now)` returns one of:

| Chain row (for the published `P`, generation `g`) | Fast path |
|---|---|
| no chain, chain of another `P`, `released`, `complete`, `superseded` | `noop` (hourly duties: initial launch, full supersede, reopen, relaunch) |
| `stopped` with `fail_closed`, `terminal` or `exhausted`, or `stopped_by=producer_identity_unresolved` | `noop` (owner decision, or the proof-gated snapshot probe, which stays hourly) |
| `pending` or `active`, lease plus margin not elapsed | `noop` (a live owner is never taken over) |
| `pending`, older than one tick, lease not elapsed | `ensure-successor`: the same deterministic `createInstance(producerInstanceId(P, epoch))`; `attached`/exists is success; at most one call per tick, only while `pending` |
| `pending` or `active`, lease plus the existing 15 s margin elapsed | `takeover` through the existing `takeoverChain` |
| `stopped` `transient` or `receipt`, `next_attempt_at` elapsed | `recover` through the existing `recoverChain` |
| `stopped` `authority`, `next_attempt_at` elapsed, **and** a fresh marker/hold/authority recheck now passes | `recover` through the existing `recoverChain` |

Before any write the path re-reads the chain at its observed `revision` through the existing CAS: the marker fence, the authority pin and `revision` CAS of the existing transitions are the only writers (no new SQL write path). Unreadable marker, published pointer or chain, a held authority, an unknown platform answer or a `producer_cas_lost` is a typed non-decision (`failed` or `refused`), never a success and never "absent". A lost create response is not a refusal: the next tick's `ensure-successor` is idempotent. The fast path **adds no platform status call**: Producer has none today, so liveness is the existing lease; safety stays the epoch/nonce fence, not timing.

Races. Fast tick, hourly reconcile, a durable in-instance handoff and a repeated tick all mutate through the same revision CAS and the same deterministic instance id, so exactly one successor exists; a loser sees `producer_cas_lost` or `attached` and does nothing. Fast ticks never coincide with minute 0, and an overlap with a long-running hourly reconcile is resolved by the CAS. The path does not extend the lease, so a live owner whose lease renewals lapse beyond lease plus margin (5 min plus 15 s) is now taken over within one tick instead of at the next hour. That is correct under the fence (the old epoch's writes fail the fence), but it is a behaviour change: stage 2 must measure the maximum renewal gap offline (the slice deadline is 270 s) and, if it can exceed the margin, add a renewal inside the long operation **before** the fast takeover is enabled; the margin is not widened to hide it.

### 3. `owner_epoch` is monotone fencing identity, not an admission budget (direction E1)

`CHAIN_EPOCH_CAP` stops being a terminal bound for every path that recovers real work: `handoffChain`, `restart` (takeover, relaunch, reopen, recover, recover-identity) and `stopRecovery` no longer answer `producer_chain_epoch_cap` or `owner`. No replacement constant and no new column is introduced. The rate of epochs is bounded by what already gates each transition: handoff by Decision 4, recover by Decision 5, takeover by the lease (Decision 7), reopen and rebase by `CHAIN_PROGRESS_RELAUNCH_CAP=8` and `CHAIN_REBASE_CAP=8` (unchanged), identity restart by Decision 6. The consumers are changed together and tested to agree: `restart`, `handoffChain`, `takeoverChain`, `recoverChain`, `stopRecovery` (ADR 0208), `PROOF_GATED_OPEN_SQL`/`proofGatedRecoverable` (ADR 0226), `PRODUCER_OPEN_CHAIN_PREDICATE` and `PRODUCER_OPEN_CHAINS_SQL` (the switch gate), the chain operator and the Monitor facts. `producer_chain_epoch_cap` remains a recognised code for historical rows and is still `terminal`.

### 4. Handoff requires acknowledged progress

A handoff is allowed only if the instance's own `totals.progressed` is true (an acknowledged durable commit). A budget-driven handoff with `progressed===false` is a **stop** `producer_no_progress` of class `transient`, under the Decision 5 ladder. `producer_budget_infeasible` stays `fail_closed` (a deterministic budget that can never fit is not an infinite transient). Plan consumption is finite (`unit_count` is fixed per sealed plan), so a progress-backed handoff chain is finite; an endlessly moving input is bounded by the unchanged rebase and progress-relaunch caps. The in-instance flag is deliberate: it covers receipt-only work (a settle or a receipt reconcile sets it), survives a repeated replan (counters and settlements persist, the flag is about **new acknowledged** commits), and needs no baseline in a dead instance. A commit whose reply was lost makes the flag false (conservative: the ladder, never a faster loop).

### 5. Streak and no-progress backoff

`recovery_attempts` becomes the length of the **consecutive no-progress stop streak** of the three automatically recoverable classes (`transient`, `receipt`, `authority`). The increment moves from `recoverChain` into `stopChain`, in the stop's own UPDATE: a stop with `totals.progressed===true` writes `recovery_attempts=0` and `streak_started_at=<stop time>`; a stop without progress writes `recovery_attempts+1` (and keeps `streak_started_at`). `recoverChain` no longer increments (otherwise a reset would be followed by +1 and report 1 instead of 0). A failed stop write changes nothing and is retried (Decision 8); a duplicate stop response is the same CAS-guarded row and cannot add twice; a takeover neither increments nor resets. Terminal-by-count is removed for these classes: `CHAIN_RECOVERY_ATTEMPT_CAP` and `CHAIN_RECOVERY_WINDOW_MS` no longer produce `held` for `transient`, `receipt` or `authority`. They keep their meaning only for the proof-gated path (Decision 6).

The delay before the next attempt is a pure function of `recovery_attempts` and the class, stored in the existing `next_attempt_at` (now also for `authority`). **Initial parameters, not measured values:** attempt 0 `next tick` (0), then 2, 4 and 8 minutes, plateau 15 minutes for `transient` and `receipt`; `authority` uses the same function (its recheck in Decision 2 is the real gate). The tick quantum (2 minutes) is the floor. Rationale: a transient blip is retried at the next tick; the plateau bounds a persistent outage to about 96 attempts a day and adds at most 15 minutes after the cause disappears; hour-scale delays are historical (ADR 0141) and are retired. A real `Retry-After` carried by a typed error is honoured as `max(ladder, Retry-After)`; a missing value is not zero and no value is invented. The constants are code constants tuned from the telemetry in Decision 9 without an amendment, **except** that a plateau above 60 minutes or any terminal-by-count stop for these classes needs an ADR amendment. Safe terminal stays `fail_closed`, `terminal`, `producer_budget_infeasible`, an explicit hold and stale authority; unknown or unreadable states retry on the ladder and never become terminal by count.

### 6. ADR 0226 keeps its own budget, no longer shared

The proof-gated restart (`producer_identity_unresolved`, `fail_closed`, fresh read-only proof for the same `(P,g)`) stays hourly, keeps `CHAIN_RECOVERY_ATTEMPT_CAP=5` and every proof requirement, and loses only the epoch term. Its attempt count is **computed from existing facts**: the number of `stopped` outcome rows of this `P` whose `stopped_by` is `producer_identity_unresolved` (ADR 0208 rows, append-only, one per such stop); the restart stays blocked at 5. Where the outcome schema is not proven `active` the reconcile uses today's rule unchanged (the shared counter), which is never more permissive. An ordinary transient streak (Decision 5) therefore cannot exhaust the proof budget, and healthy epochs cannot either. The sub-select has to be keyed by the outcome id prefix or an existing index; stage 2 proves that offline (`EXPLAIN`) for the SQL predicates and falls back to the shared counter if it cannot. If review rejects the outcome table as the authority for this count, the fallback is one nullable counter column under a separately gated migration; it is **not** proposed here because the computation suffices.

### 7. Rate bound without progress, across all transitions

| Transition without progress | Bound |
|---|---|
| transient, receipt or authority stop, then recover | Decision 5 ladder (plateau 15 min) |
| active or pending expiry, repeated takeovers (dead instance, lost stop, create lost) | the claim window or lease (5 min) plus the 15 s margin plus one tick: at least about 5.25 minutes between epochs, at most about 274 a day; a dead instance spends no work budget |
| handoff | not available without progress (Decision 4) |
| lost stop | the instance retries stop plus readback on a bounded in-instance ladder (Decision 8); if it still cannot write, the chain stays `active` and falls to the takeover row above |
| rebase, reopen | existing caps 8 and 8 |
| mixed paths | each transition is bounded independently and every successor still passes the same CAS, so sums are linear, not multiplicative |

**D1 spend.** A recovery attempt costs at most: the fast reads (3), the recover CAS, the create and the claim (about 20 calls, within the existing `CHAIN_COST` ceilings) plus one instance of at most `0.5 x CHAIN_SUBREQUEST_LIMIT` (5,000) calls by the existing D5 admission, which already reserves the stop and readback (`CHAIN_COST.end`). At the plateau that bounds the no-progress worst case to roughly 96 x 5,020 calls a day; a timed-out or killed instance's spend is unknown and is **assumed to be its D5 ceiling**, never zero. These are a measurement under the Workers Paid baseline, not a quota or a gate. The fast path itself has a per-tick call ceiling (initial: 40 calls) separate from Discovery's.

### 8. The instance writes its own stop, with readback

Stage 2 wraps the `work` step so a thrown error reaches the instance body. A stop is written with a bounded retry; the next states are read back and classified: stopped by this epoch (done), `active` by the same nonce (stop not written: retry within the bound), a different epoch (not ours: do nothing), unreadable (unknown: do nothing, never "absent"). `handOver` stops ignoring the `createInstance` result: `ok:false` is a typed non-success and the pending epoch is then ensured or taken over by Decision 2. This ADR adds no durable sleep or in-instance recover step to the Producer (C+ was not chosen): the existing tick is the only recovery clock.

### 9. Telemetry measures latency, it does not assert an SLO

The fast path and the instance log typed events (kinds and times only, no Film, id list, SQL or payload) with these **separate** fields: `onsetAt` (the first observable signal: the stop's `at`, or `lease_expires_at` plus margin for a dead owner, **not** the attempt start and not the 600 s timeout until it elapsed), `attemptStartedAt`, `platformTimeoutMs` and `platformRetryMs` (platform constants, reported apart), `dueAt` and the tick/lease delay (`dueDelayMs`), `claimedAt`, `firstDurableProgressAt`, `recoveryAttempts`, `class`, `transition`. Latency is computed from the join on `(P, epoch)`; the tick delay is not hidden in "recovery time". No target such as "p50 2 minutes" is claimed here: acceptance (stage 3) is read from natural events, with the measured sample and its limits stated.

### 10. Feasibility and what this design does not promise

By construction, a dead or lost owner is taken over about `lease (<=5 min) + 15 s + <=120 s` after its last renewal, and a recoverable stop one tick after its `next_attempt_at`, instead of at the next hour; the previous worst case of about an hour plus the lease becomes about 7.3 minutes plus cron scheduling jitter. Cloudflare cron delivery is best effort: this is **not a hard real-time schedule**, a skipped firing costs one more tick, and the hourly path remains the residual fallback for everything the fast path deliberately leaves out. Initial launch of a new published run stays hourly (a two-minute launch for every EPG publication is a separate product question, not decided).

### 11. What changes in Accepted contracts, and what does not

| Contract | Changed | Kept |
|---|---|---|
| ADR 0141 T-2/T-3 | takeover and recover may also be admitted by the two-minute tick, not only the hourly reconcile | one epoch-fenced owner, lease, margin, CAS, deterministic instance id, hourly reconcile as the fallback |
| ADR 0141 D3R.3 | the code now resets the streak on acknowledged progress and counts at the stop | the contract text |
| ADR 0141 D3R.5 | "exhausted means held, no automatic relaunch" no longer applies to `transient`, `receipt`, `authority` | it still applies to `fail_closed`, `terminal`, proof-gated at its own cap |
| ADR 0141 D5 | the epoch cap is no longer a terminal bound for recoverable paths | per-instance admission, headroom, reserves, `producer_budget_infeasible` |
| ADR 0174 | scope widened from Discovery-only to Discovery plus an isolated Producer fast path on the same expression | no new cron; Discovery behaviour, isolation and idle cost unchanged |
| ADR 0208 decision 3 | `stopRecovery` is `eligible` for the three classes regardless of attempts, window and epoch; the `held` outcome is no longer produced for them | outcome row semantics for the proof-gated and owner classes; historical rows immutable |
| ADR 0226 | the epoch term and the shared counter go; the attempt count is the identity-stop count | proof requirements, sync-owned membership, the cap 5, hourly cadence |

Not changed: Access, secrets, feature flags, Scheduled Tasks, the Worker cron expressions, the D1 schema (no migration), the Film/Person marker, per-film identity isolation (ADR 0228), AIR-730 (frozen).

## Alternatives considered

- **A. In-instance durable recover only (`step.sleepUntil` as in ADR 0098).** Does not see a lost instance; the residual hourly fallback stays for the class that produced the 54-minute epoch. Not chosen.
- **B. A new, separate Producer cron (for example every two minutes).** Rejected by the independent review: the existing tick already exists and a second schedule adds a mechanism without a new detector.
- **C+. The existing tick plus an in-instance wake.** Not chosen; a second mechanism is justified only if measured latency requires it.
- **E2. Keep the absolute epoch cap 64.** Rejected: it would make "recovery by default" finite by construction. **E3.** A progress-scoped epoch cap with a new column: rejected as a cap-preserving schema change without a need.
Only the options above were discussed on the card; the owner's concept direction (C with E1) selects between them.

## Consequences

- A recoverable stop or lost owner is recovered within minutes under the stated parameters, without a new schedule or a new durable mechanism, and the failure domains of Discovery and Producer stay independent.
- `recovery_attempts` now means "consecutive no-progress stops" for ordinary recovery, which is what ADR 0141 already says; dashboards that read it as "restarts" change meaning (Monitor and outcome facts must be updated together).
- A long persistent outage produces up to about 96 attempts a day at the plateau instead of stopping after five; Monitor must show the streak and the oldest unrecovered `onsetAt` so a never-ending recovery is visible, not silent.
- New complexity: one pure planner, one more tick entry, a changed stop transaction; a changed predicate in five consumers that tests must keep in agreement.
- Risk: faster takeover exposes any live instance whose renewals lapse beyond the margin (Decision 2); the gap must be measured and fixed first.

## Recovery and migration boundary

Code and documentation only, no D1 migration, no schema change, no flag, schedule, Access or Task change. Reverting the code restores the hourly-only recovery. Rollback caveats, to be repeated in the stage-2 runbook: a chain that reached `recovery_attempts>=5` or `owner_epoch>64` under the new rules is read by the old code as `held` or `producer_chain_epoch_cap` until the next generation supersedes it (the row format is unchanged); during a mixed deploy the old `recoverChain` also adds one at recover, which is conservative (earlier hold), never unsafe. The deployment of the implementation activates the fast path on the existing cron at the next tick; it grants no production run, retry, lease reset, backfill or manual producer start, and any such operation keeps its own gate. If independent review wants a kill-switch, it is a separate flag with its own owner decision.

## Fault-injection and test matrix (stage 2 acceptance, offline first)

| Case | Expected |
|---|---|
| stop write fails (`recorded:false`), owner then dead | takeover at lease plus margin plus tick; one epoch; no double increment |
| instance killed mid-slice; lease expires | one takeover; the old epoch's writes fail the fence |
| live owner, valid lease, repeated ticks | `noop`; no write; no takeover |
| renewal gap above the margin | detected by the offline measurement; renewal inside the long operation, no widened margin |
| `work` step timeout then platform retry | replay stop `producer_work_replayed`, `recovery_attempts` counted once, ladder applied |
| create lost at handoff, at takeover, at recover | `ensure-successor` or takeover; deterministic id; `attached` is success |
| two fast ticks plus the hourly reconcile overlap | exactly one successor, losers see CAS lost or `attached` |
| unreadable marker, published pointer, chain; held authority | typed non-decision, never terminal, never "absent" |
| stale generation or rebase | existing rebase path and cap 8 |
| progress then stop; receipt-only progress; n_failed-only; replan with surviving counters | streak reset only on acknowledged progress; n_failed, revision, lease, generation change alone do not reset |
| handoff without progress | stop `producer_no_progress`, ladder, no epoch loop |
| 70 healthy progress handoffs | no epoch cap; unique ids; fence intact |
| transient streak of 20 then an identity stop | proof budget unchanged (identity-stop count), not exhausted by the streak |
| proof-gated: five identity stops | blocked at 5; no proof gate weakened |
| budget infeasible | stays `fail_closed`; never transient |
| `Retry-After` present or absent | honoured as `max`; absent is not zero |
| ladder function | pure, monotone, plateau; a plateau above 60 minutes is rejected by test |
| idle tick | at most three reads, zero writes, metered |
| Discovery and Producer isolation | a throw or a stall in one does not delay or fail the other |
| consumers agree | `stopRecovery`, open-chain SQL, operator, switch gate and Monitor give the same answer per chain row |

## Documentation impact (delivered with stage 2, not with this design PR)

[Scheduling and orchestration](../architecture/scheduling-and-orchestration.md) and [observability and failures](../architecture/observability-and-failures.md) diagrams with actual rendered QA, [producer-driver reference](../reference/data/producer-driver.md), [Scheduled Task and feature-flag references](../reference/scheduled-tasks.md) (confirmation of no change), the Producer recovery and Monitor runbooks, the ADR registry entries of ADR 0141, 0174, 0208 and 0226 (amendment notes), and dated evidence of the fault-injection run. This design PR changes only this file and the ADR registry; the diagram below is the proposed decision flow, not a statement of current runtime.

```mermaid
flowchart TD
  T[existing 2-minute tick] --> D[reconcileDiscoveryRecovery unchanged]
  T --> P[reconcileProducerRecovery isolated]
  P --> G{hold, marker open, published P g, chain by key}
  G -- any read fails or not open --> N1[noop or typed failure]
  G -- ok --> C{chain row}
  C -- live lease, released, complete, fail_closed --> N2[noop: hourly duties]
  C -- pending older than a tick --> E[ensure successor: same id create]
  C -- lease plus margin elapsed --> K[takeover through existing CAS]
  C -- stopped recoverable and due --> R[recover through existing CAS]
  K --> I[new epoch instance]
  R --> I
  E --> I
```

## Evidence

- **Original decision:** concept direction only (linked above); the final ADR decision is pending.
- **Implementation:** none; stage 1 is design only.
- **Dated verification:** offline code read of `main` `02515ef` on 2026-12-05 (no production read, no run, no schedule or flag change). Cost figures are derived from `CHAIN_COST`, `CHAIN_SUBREQUEST_LIMIT`, `CHAIN_HEADROOM`, the lease constants and the 720 ticks a day; none is a measured service level.
- **Uncertainty:** the cause of the g524 `film_person_unavailable` and of the 600 s overrun (INCONCLUSIVE); the real renewal gap of a live instance; the effective Cloudflare cron jitter; whether the outcome table carries every historical identity stop; the Retry-After sources, if any, of the typed errors.

## Follow-ups

Stages 2 (prevention, wrapped `work` step, stop readback, create result, observability) and 3 (the recovery path above and final acceptance on natural events) of [AIR-772](https://trello.com/c/zUDQ3UiI) start only after this ADR is Accepted. The decision to launch a new published run faster than hourly, if wanted, is a separate card.
