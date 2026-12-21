# AIR-731: Canonical Producer, g524 `film_person_unavailable` stop and `WorkflowTimeoutError` replay: RCA and fast-recovery plan, 4 Dec 2026

**Card:** [AIR-731](https://trello.com/c/ALaWY1di). Parent context: [AIR-730](https://trello.com/c/bLwaXCPW) (autonomous recovery contract). **Scope:** read-only RCA and a verifiable plan. No runtime change, no production write. All times UTC (Madrid = UTC + 1 on 29 Nov 2026).

**Sources (L0 only).** Cloudflare Workflow `iptv-producer` instance and version `GET`s, the Worker telemetry query (`$metadata.service = iptv`), and code on `main` at `84f8b6d`. No D1 query, no MCP tool call, no Workflow, lease, chain, flag, Task or cron change. Telemetry is kept for 7 days, so the 29 Nov window was still readable; the failed attempt's own output is not retained by the platform (see gaps).

## 1. Measured timeline (programme run `551d0b6e-…`, generation 524)

| Epoch / instance | Wall (start → end) | `work-1` result | Pinned Workflow version (created) |
| --- | --- | --- | --- |
| 1 `pw_30e5652a_1` | 17:00:37 → 17:02:10 (93 s) | `handoff`, reason `budget` | `3f15c8ff` (16:51:09) |
| 2 `_2` | 17:02:12 → 17:04:28 (136 s) | `handoff`, `budget` | `3f15c8ff` |
| 3 `_3` | 17:04:32 → 17:06:50 (138 s) | **`stopped` / `film_person_unavailable`**, pass `stopped`, `recorded:false`, 6 slices, 300 no-op units, cursor kind `person_mutation` | `3f15c8ff` |
| 4 `_4` | 18:01:00 → 18:11:12 | attempt 1: **`WorkflowTimeoutError`, 600 000 ms** (18:01:00.778 → 18:11:00.778); attempt 2 after 10 s: `stopped` / `producer_work_replayed` (1.5 s) | `9214f3ea` (17:37:46) |
| 5 `_5` | 20:00:56 → 20:10:03 (548 s) | `handoff`, `budget` | `814e1876` (20:00:18) |
| 6 `_6` | 20:10:04 → 20:19:21 (557 s) | handoff | `814e1876` |
| 7 `_7` | 20:19:23 → 20:28:33 (550 s) | handoff | `161c681c` (20:08:38) |
| 8 `_8` | 20:28:35 → 20:33:15 (280 s) | handoff | `161c681c` |
| 9 `_9` | 20:33:16 → 20:42:32 (556 s) | handoff | `161c681c` |
| 10 `_10` | 20:42:33 → 20:47:13 (280 s) | handoff | `3bfb75bd` (20:39:54) |
| 11 `_11` | 20:47:14 → 20:56:31 (557 s) | handoff | `50979774` (20:44:42) |
| 12 `_12` | 20:56:32 → 20:59:16 (164 s) | **`complete`**: 127 no-op units, `openAtCompletion` 0, `appliedGeneration` `551d0b6e-…:524` | `910239b4` (20:51:18) |

**Direct vs inferred.** Everything in the table is read directly from Workflow history (instance and step start/end, `work-1` outputs, attempt errors, pinned version ids) and from version `created_on`. Instance *creation* times (`created`, the reconcile or hand-off moment) differ from observed step starts by 1-3 s: epoch 4 was created 18:00:56.443 and its `claim-1` ran 18:00:59-18:01:00. Not read directly, only inferred from code and those outputs: the epoch 3 lease expiry and renewals, `next_attempt_at`, `recovery_attempts` and every other chain counter after the first claim (the retained claim output is truncated at `rebas…`, so `recovery_attempts` and `streak_started_at` are not visible).

**Decisive fields kept from the claim outputs** (sanitized; no unit or Person identifier):

| Claim of | `owner_epoch` | `owner_state` | `handoff_count` | `takeover_count` | `release_pin` | `input_generation` | `lease_expires_at` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| epoch 3 | 3 | active | 2 | 0 | `empty` | 524 | 17:09:31.733 |
| epoch 4 | 4 | active | 2 | **1** | `empty` | 524 | 18:05:59.710 |
| epoch 5 | 5 | active | 2 | 1 | `empty` | 524 | 20:05:55.225 |

Epoch 4's attempts as returned by the platform: attempt 1 `18:01:00.778 -> 18:11:00.778`, error `WorkflowTimeoutError` "Execution timed out after 600000ms"; attempt 2 starts exactly 10.000 s later (18:11:10.778) and ends 18:11:12.233 with `stopped` / `producer_work_replayed`.

Recovery is therefore **proven by Workflow history**: the chain completed at 20:59:16 after the hourly reconcile restarted it at 20:00:50. Applied/no-op counts of the earlier epochs are not in the retained output (truncated), so "0 unit errors" is taken from the card, not re-measured here.

**Idle time inside the incident** (no Producer instance running), from the end of one `work-1` step to the creation of the next instance:

- 17:06:50.292 → 18:00:56.443 = **54 min 06 s** after epoch 3.
- 18:11:12.233 → 20:00:51.826 = **109 min 40 s** after epoch 4.
- Sum **163 min 46 s** of the **174 min 01 s** from 17:06:50.292 to 20:00:51.826. The remaining 10 min 16 s is epoch 4 (the timed-out attempt plus the 10 s retry delay); how much of it was useful work is unknown.
- Instances are created by the hourly reconcile (`reconcileProducerChain`, called from the hourly `EpgOrchestration.ensure` after its EPG mirror step; there is no independent Producer cron), so both creation times fall on the `:00` tick (18:00:56 and 20:00:51).

## 2. Findings (evidence vs hypothesis)

### F1. Epoch 4 was a takeover, so the first wait was lease expiry plus the hourly tick, not the backoff. **Proven.**

The epoch 4 `claim-1` output shows `owner_epoch` 4 with `takeover_count` 1 and `handoff_count` 2. A takeover (`takeoverChain`) is only taken from `pending`/`active` with an expired lease (`src/canonical-producer-chain.js:141`). A `stopped` chain would have gone through `recoverChain` (`recovery_attempts + 1`, `reopen_count`). So epoch 3's stop **was not durably recorded**: the pass answered `recorded:false` (`src/canonical-producer-driver.js:299-302`) and the Workflow's own `stopChain(...).catch(()=>{})` (`src/canonical-producer-workflow.js:636`) either failed or was never effective. The chain stayed `active` until its lease lapsed (about 17:09:31) and the next hourly reconcile (`:00`) took it over at 18:00:55.

The same shape is in the [AIR-572 RCA](../d1-migration/air-572-producer-budget-rca-2026-11-24.md) (epoch 1 `film_person_unavailable`, stop not recorded, takeover at the next tick). The cause there (stale fence copy) was fixed on 24 Nov, so it is **not** the cause here; the shared pattern is "a failed stop write leaves an `active` chain that only the hourly tick can take over".

### F2. The stored cause of the 17:06 stop is a default code, so the original error is lost. **Proven (code), root cause INCONCLUSIVE.**

`src/canonical-epg-person-producer.js:98` (and the same line in `canonical-epg-producer.js:104`, `canonical-dictionary-producer.js:179`) maps **any thrown value without a string `code`** to `film_person_unavailable`; that code is in the `HELD` set, which stops the pass keeping the cursor. A D1 transport error, a binding reset, a thrown platform exception and a real "marker unreadable" are therefore indistinguishable in the stop, in `recoveryClassOf` (`src/canonical-producer-fence.js:149`) and in the outcome row. No retained log line carries the underlying error for `pw_30e5652a_3`: the Producer emits only the bare `workflow` info line (checked for all 12 instances, 17:00-21:00). The only error-level records in the 17:00-18:15 window are three `Worker exceeded memory limit.` entries: 17:01:04 and 17:07:26 on **Discovery** instances `discovery_551d0b6e…_11` / `_12`, and 17:41:39 on a `POST /mcp`. None is attributed to a Producer instance.

**Hypothesis H1 (not proven):** a transient D1 or isolate-level failure while Discovery chunks ran concurrently in the same Worker (a Discovery chunk was running every about 30 s through the window; its memory-limit errors at 17:01 and 17:07 bracket the stop at 17:06:50). Evidence for: temporal proximity, and that both the unit and the stop commit failed (`recorded:false`). Evidence against: the memory error is 36 s **after** the stop, and epochs 1-2 survived the 17:01:04 error. **INCONCLUSIVE.** Exact gap: the exception name/message of the failing unit and of the failed stop write. Safe measurement (section 5, M1) closes it for the next occurrence.

### F3. The 600 s overrun is structural: no wall-clock term in the instance admission. **Proven (code); trigger of epoch 4 INCONCLUSIVE.**

- The step timeout is 10 minutes (`work-1` `config.timeout`, retries limit 5, delay 10 s exponential), a platform setting, not Producer code.
- The only wall-clock bound is `sliceDeadlineMs` = 270 000 ms (`CHAIN_SLICE_DEADLINE_MS`), checked **per `runEpgProducerPass` call**: before each unit and before the sweep/claim (`src/canonical-producer-driver.js:272, 331, 374`). It does not bound a unit already running, the snapshot, the plan or the receipt drain.
- The instance loops: after a pass, `successorDecision` (`src/canonical-producer-fence.js:167`) decides to continue in the **same step** (`return work()`, `src/canonical-producer-workflow.js:640-646`). Its inputs are D1 calls and statements only. It has no time parameter, so a second pass can start at about 275 s and run its own 270 s.
- Measured: five budget handoffs last 548, 557, 550, 556 and 557 s, which is about 2 x 270 s plus start/commit. The margin to 600 s is **43-52 s (about 8 %)**. Epochs 8 and 10 end at 280 s (one pass). So the platform timeout sits one slow unit or commit away from the normal operating point.
- Epoch 4 attempt 1 ran the full 600 s and returned nothing. Because the attempt's output is not retained and no Producer log exists, we cannot say whether it was a slow second pass (fits F3) or a stuck call/isolate (fits H1). **INCONCLUSIVE**; the two are distinguishable by M2 below.
- Not the cause (disproved by timestamps): a deploy during the step. Epoch 4 ran on `9214f3ea`, created 17:37:46, 23 minutes before it started; epoch 3 on `3f15c8ff`, created 16:51:09. A version change did precede epoch 5 (20:00:18) but epoch 5 itself finished normally. Version creation times exclude a deploy of **this** Workflow during those steps; they do not exclude other platform effects (isolate recycling, a deploy of another Workflow of the same Worker, platform incidents), which stay unexcluded.

### F4. After the timeout the replay stop makes the transient backoff 1 h, then waits for the next tick. **Proven.**

Re-entry is recognised by the entry marker and stops the chain `producer_work_replayed` (`workflow.js:529-535`, `producer-driver.md` "Replay safety"). That code is `transient`; `stopChain` sets `next_attempt_at = now + recoveryBackoffMs(attempts)` with `[1, 2, 4, 8, 8]` hours (`fence.js:159`). With `recovery_attempts` 0 the stop at 18:11:12 became eligible at about 19:11:12; the 19:00 tick answered `wait` and the 20:00 tick relaunched (epoch 5 created 20:00:50). So the design guarantees **at least one full hour, and in the worst alignment nearly two**, for an event that cost 1.5 s of work. The cap logic is bounded (`CHAIN_RECOVERY_ATTEMPT_CAP` 5, window 24 h, epoch cap 64), but those bounds say nothing of latency.

### F5. Comparison with existing work (not reopened)

| Card | What it already gives | Gap for the Producer |
| --- | --- | --- |
| [AIR-364](https://trello.com/c/QSu1SDvS) (Discovery Workflow) | The pattern: the instance catches a transient step failure, arms recovery by owner CAS, `step.sleepUntil(dueAt)`, re-validates owner/generation/admission, opens one deterministic successor; backoff 60 s / 5 min / 15 min / 1 h, quarantine, hourly cron as fallback. | Lives in `discovery-workflow.js` and the Discovery executor record; the Producer chain (`canonical_producer_chain`) has no in-instance arm/sleep. Reuse the contract and constants, not the code path. |
| [AIR-722](https://trello.com/c/sjbdQBzr) (Discovery) | A typed transient `discovery_unavailable` becomes a bounded 30 s to 5 min backoff with revalidation instead of waiting for the hour. Accepted 4 Dec with a residual risk. | Discovery only. Same principle (classify, back off briefly, revalidate, do not spin) is the model for `film_person_unavailable`. |
| [AIR-698](https://trello.com/c/8JP73qby), [AIR-699](https://trello.com/c/P8EgUwlJ)/[AIR-711](https://trello.com/c/f4Q3DTBX) | Identity recovery and per-film isolation. | Out of scope and not duplicated: this plan touches neither claims nor per-film repair. |
| [AIR-706](https://trello.com/c/zMCtYD8t), [AIR-728](https://trello.com/c/zN5KCqRI) | Concurrent shared Producer paths. | The slice below edits `canonical-producer-workflow.js`, `canonical-producer-chain.js`, `canonical-producer-fence.js`; coordinate a rebase before opening it. |

## 3. Reproduction

An offline reproduction was **not** built here (this card delivers analysis only). The mechanisms are deterministic and testable with an injected clock, and are specified as tests in section 6:

- F3: a stand-in unit that advances the injected clock by 270 s per pass shows `successorDecision` returning `continue:true` at 275 s of step wall time because it never reads the clock.
- F1/F4: a stand-in where `commitStop` and the Workflow `stopChain` throw leaves the chain `active`; the next reconcile tick takes it over only after the lease plus tick.

## 4. Proposed fast recovery (design only; the decision belongs to AIR-730)

The Producer already has the primitives a fast path needs: owner fence (epoch + nonce + `active` + revision CAS), the authority/marker fence in the same batch, a durable cursor, receipts for unknown writes, a deterministic instance id per epoch (`producerInstanceId`) and the epoch/attempt/window caps. The plan adds **no scheduler, queue, table or Workflow**. Review of PR #1232 (HOLD, four P1 points) is incorporated; each subsection names the point it answers.

### 4.1 Admission at the work step (review P1-4)

- **Absolute attempt deadline.** At `work-1` entry the instance records `attemptStart = Date.now()` and derives `deadline = attemptStart + stepTimeout - safety`. The platform timer starts at the attempt start, so the two entry reads before the marker are inside the margin. `stepTimeout` is the configured 600 s, read from one constant tied to the Workflow step config.
- **Checked at every entry and expensive phase, not only in slices:** each `work()` entry, **including the rebase recursion (`workflow.js:579`) and the continue recursion (`:646`) that today bypass `successorDecision`**; before snapshot acquisition, before `buildEpgPlan`, before every receipt page of the drain, before every slice and unit, and before the sweep and the completion claim. A phase starts only if the remaining time is at least its measured upper bound plus the end reserve.
- **Per-pass deadline derived from the remainder** (`min(sliceDeadlineMs, deadline - end reserve - unit bound)`), not a fixed 270 s. This keeps today's two-pass instances (about 550 s) instead of forcing one pass per instance, which would roughly double hand-offs and consume the 64-epoch cap faster (see 4.4).
- **What cannot be bounded.** A running unit, a D1 call and the snapshot/plan phases are not cancellable. The bound for them is a pre-admission ceiling, not a guarantee. If one exceeds it, the step may still time out; that residual case is the job of the replay path (4.3). The plan claims **fewer timeouts, not none**, and does not treat 270 s as a hard pass bound.
- **Numbers come from measurement.** Safety, phase upper bounds and the end reserve are set from measured phase durations (M2/M3), starting from the observed maximum of 557 s for two passes. Nothing here is a permanent arbitrary limit; the values are reviewed when the measurements change. Throughput impact is measured as epochs per generation and units per epoch before and after.

### 4.2 Hand-off with a verified successor (review P1-1; also a defect today)

`handOver` ignores the result of `createInstance` (`workflow.js:551`), which returns `{ok:false, reason:'create_uncertain'|'workflow_unavailable'}` instead of throwing. After the hand-off CAS the predecessor no longer owns the chain (it is `pending`, epoch N + 1, deterministic `owner_instance`, no claim, lease = claim window), so a replayed predecessor fails its first `owner_epoch` check and nothing creates the successor until the lease lapses and the hourly tick takes over.

Specified behaviour:

1. **Success is reported only on a verified create or attach** (`started`, `attached` from the existing `exists` handling) **or an observed claim** (chain `active` at epoch N + 1). An unverified create is `unverified`, not `handoff`.
2. **Bounded ensure-successor.** On an uncertain create the predecessor re-reads the chain and **retries the same deterministic id** (never a new epoch) after each revalidation: the chain is still `pending` at epoch N + 1 with that `owner_instance` and no claim; the published `(P, g)` is unchanged; the marker is `d1`/`open`; the delivery hold is `false`; no explicit owner pause. Attempts are bounded by the existing `CHAIN_CREATE_ATTEMPTS` plus a short jittered ladder of Workflow sleeps. Any revalidation that fails ends the bounded path.
3. **Predecessor replay after the CAS.** A new branch before the `not_owner` return: if the chain is `pending` at epoch N + 1 with `owner_instance == producerInstanceId(P, N + 1)`, the replay performs the same ensure-successor (attach only; it never claims and never advances the epoch).
4. **Concurrent reconcile and stale successor.** A reconcile that takes over an expired `pending` chain makes epoch N + 2 by its own CAS; the ensure-successor of epoch N + 1 then sees a different epoch and stops. A successor instance of epoch N + 1 that starts after that fails `claimChain` (`not_owner`). Both are existing behaviours and become test cases.
5. **Fallback.** The hourly takeover remains the fallback only when the bounded path cannot proceed safely (D1 unreadable, hold, generation moved, retries exhausted).

### 4.3 Replay and stopped chains (review P1-2)

A stop is **one** atomic transition `active -> stopped` (`stopChain`); afterwards the chain is `stopped` and only `recoverChain` (hourly) can relaunch it. Shortening `next_attempt_at` creates no wakeup. So the fast path needs a wakeup that exists, and a readback that distinguishes four states after any stop attempt:

| Readback of the chain after the stop attempt | Meaning | Action |
| --- | --- | --- |
| `stopped`, same epoch, expected `stopped_by` | stop durable (also when its reply was lost) | go to the recover step below |
| `active`, same epoch and nonce | stop did not commit | retry the stop with the **read** revision (CAS), bounded ladder |
| another epoch or state | not the owner any more | end quietly; the new owner handles it |
| unreadable | unknown | read again on the ladder; no write; after the ladder ends fall back to the lease plus hourly takeover |

**Wakeup and recover step.** After a durable stop of an *eligible* transient or receipt class the instance runs a durable `step.sleep` until a short `next_attempt_at`, then a `recover` step. Both are **separate Workflow steps after `work-1`**, so the sleep does not count against the 600 s work step and the work step ends right after the durable stop. The recover step does not reuse the previous meter: it reads the chain, requires `stopped`, same epoch, class `transient`/`receipt`, attempts and window within caps, the marker open, no hold and the same generation, then calls the existing `recoverChain` (restart CAS, `recovery_attempts + 1`) and the verified create of 4.2 with a fresh epoch and its own entry pre-charge (`CHAIN_COST.entry`).

- **Replay of a timed-out step** is the same path: the re-entry that proves the exact owner no longer ends in an hourly stop; it records the stop durably, then takes the sleep and recover steps with the short first rung. It does not write units, so the lost meter is irrelevant, and a late write of the abandoned attempt carries the old epoch, nonce and revision and fails the owner fence.
- **Retry exhaustion, expiry, concurrent takeover:** the ladder ends, the hourly `recoverChain` remains; a concurrent takeover or reconcile wins the revision CAS and the recover step finds another epoch and ends.
- **Authority versus storage.** Authority codes (`film_person_held`, `not_open`, `not_projector`, `transition`, `baseline_not_verified`, `fence`) are never fast-retried. A transient storage stop is eligible only while the recover step's own marker readback shows `d1`/`open` and no hold. A storage outage that also blocks the readback is treated as unknown.
- **Sustained D1 outage.** The plan makes **no** promise that the chain never stays `active` or `stopped` during a long outage: after the ladder the lease plus the hourly takeover are the fallback and the outage itself is reported through the degradation event (4.5).

### 4.4 Recovery bounds and progress (review P1-3)

- **Durable progress** is generation-scoped and is **not** a revision change (entry, lease renewal, strike and state transitions all bump `revision`). It is: the run cursor of `epg:P:g` advancing, a new durable unit outcome, or a reconciled receipt. It is measured by comparing a `{cursor, durable outcome count}` pair at consecutive epoch claims.
- **Accounting.** A restart after a timeout or replay consumes one `recovery_attempts` of the existing cap (5) and counts toward the existing 24 h window **unless** durable progress occurred in the epoch it replaces; then it is accounted like a budget hand-off (epoch cap only). A takeover keeps its own count. The existing caps are **retained** (attempts 5, window 24 h, epoch cap 64). The earlier wording "not a terminal cap" is withdrawn: at a cap the chain is `held` with a degradation event, as today. Whether a cap should stay terminal is for AIR-730.
- **Where the progress anchor lives is open.** Comparing consecutive claims needs a durable value. Whether an existing chain column can carry it or whether a schema change is required must be decided in the AIR-730 ADR (an amendment of ADR 0141). Until that is decided **the fast replay hand-off stays inert** (see 7).
- **Epoch cap pressure.** With a fixed one-pass admission a healthy generation would need about twice as many epochs (12 epochs carried this generation in two-pass instances; units per epoch are not retained). 4.1's remainder-derived pass deadline avoids that; S1 must measure epochs per generation before and after, and the cap is revisited only with that measurement.
- **ADR 0141 D5 ceiling across attempts.** Every new read and write of the recovery path (readbacks, stop attempts, the hand-off, the recover step, ensure-successor retries) is admitted through `admit` at its own ceiling and fits inside the end reserve. **After an unknown spend (a lost reply) the spend is booked at the ceiling of that operation**, never at zero; an unmeasured spend is not admitted (as `admitOperation` already says).

### 4.5 Cause retention and reporting

The stop keeps `stopped_by` unchanged. At the failure site the Worker emits one bounded `producerEventLog` line with the error `name`, a D1 error category, the unit kind, the instance and epoch and the pass/phase (no ids, no message text beyond an allowlist). No schema change. A degradation event is raised through the existing Events Log/Telegram contract only for a no-progress streak, a cap, or an exhausted ladder, never for a normal fast recovery.

### 4.6 Latency definition and target (review P2)

- **Clock.** Start `t0` = the first observable failure signal: for a stop, the end of the `work-1` step; for a timeout, the platform timeout instant (attempt start + 600 s), because the true hang onset is not observable; for a lost stop, the last durable lease renewal. End = the **first durable useful progress** of the next epoch (cursor advance, new outcome or reconciled receipt), **not** successor creation.
- **Platform timing is not recovery latency.** The 10.000 s retry delay (measured above) is a platform constant. It is excluded from, and reported next to, the measured recovery percentiles.
- **Target (proposed, for the owner under AIR-730):** p50 <= 2 min and p95 <= 5 min from `t0` to first durable progress for a timeout, replay or transient storage stop with a safe successor. Basis: the 5 min lease and claim window the chain already uses (`CHAIN_LEASE_MS`, `CHAIN_CLAIM_WINDOW_MS`) and the 30 s to 5 min ladders of AIR-364 and AIR-722. It is a design target, not derived from production percentiles (one incident exists).
- **How it is tested.** (a) Deterministic: with an injected clock the **scheduled** delay before successor creation is bounded by the ladder for each branch of 4.2-4.3 (maximum, not a percentile). (b) Production percentiles are claimed only from natural events after delivery with a declared minimum sample; with fewer events the acceptance stays "verification" or an explicit owner-accepted residual risk (the AIR-722 precedent). No fault is manufactured in production.

**Never relaxed:** authority classes and the explicit `PRODUCER_DELIVERY_HOLD`; owner pause; the generation pin and stale-generation stop (`producer_generation_superseded`); the owner fence; the caps of 4.4.

## 5. Safe measurements for the INCONCLUSIVE points (no production change)

- **M1 (F2):** the cause-retention line of 4.5 shows the exception name and category for the next `film_person_unavailable`. Until then a new occurrence can be classified read-only from Workflow `attempts[].error` and Worker logs of the same window.
- **M2 (F3, epoch 4, and the 4.1 phase bounds):** log `{attempt_start, phase, phase_start, phase_end, d1_calls, d1_ms_p95}` per pass and per expensive phase using the existing meter. A slow second pass and a hung call differ by whether the phase ever ended.
- **M3:** per-epoch applied/no-op counts and epochs per generation, so the 548-557 s pattern is attributed to units or slow D1 and the epoch-cap pressure of 4.4 is measured.

## 6. Acceptance and fault-injection matrix for the implementation slices

| # | Case | Expected |
| --- | --- | --- |
| 1 | Slow snapshot, slow plan, slow receipt page, slow unit or slow commit near the deadline | the phase is not started without its measured ceiling; a call that exceeds its bound is reported and the step ends at a durable boundary or replays safely |
| 2 | Rebase recursion and continue recursion near the deadline | both go through the same wall admission (today they bypass `successorDecision`) |
| 3 | Timeout, then re-entry with a moved revision | durable stop, then short sleep and recover step; fresh epoch and meter; no unit write on re-entry |
| 4 | Late write of the abandoned attempt after the successor exists | refused by the owner fence, zero changes |
| 5 | Partial commit: slice committed, reply lost | successor resumes at the durable cursor, no duplicate unit write |
| 6 | Hand-off CAS committed, reply lost | predecessor replay finds `pending` at N + 1 and ensures the successor (attach only) |
| 7 | Create never accepted / create accepted, reply lost | bounded retry of the **same** id; `attached` counts as success; no new epoch; `unverified` is never reported as hand-off |
| 8 | Concurrent reconcile takes over the pending successor | epoch N + 2 by CAS; stale ensure-successor and stale successor instance end quietly |
| 9 | Stop attempted: committed with reply lost / not committed / other epoch / unreadable | the four branches of 4.3, each once |
| 10 | Sustained D1 outage across the whole ladder | ladder ends, lease plus hourly takeover remain, degradation event once; no promise of "never active" |
| 11 | Recover step races the hourly `recoverChain` | one wins the revision CAS, exactly one successor |
| 12 | Repeated replay in the same epoch and across successors; revision-only advance | counted as no progress; attempts and window consumed; escalation to the existing long ladder |
| 13 | Persistent no-progress; large healthy generation | caps retained, `held` plus one degradation event; healthy generation does not exhaust the epoch cap earlier than today (epochs per generation measured) |
| 14 | Recovery reads, stop retries, hand-off, readback and an unknown spend | all admitted, booked at the ceiling, inside the end reserve (ADR 0141 D5) |
| 15 | Stale generation / moved published run; `film_person_held`, marker not open, hold | no fast path; stop or authority class unchanged |
| 16 | Provider cooldown | not applicable (the Producer calls no external provider); listed so no test is invented |
| 17 | Original cause retained | the bounded line carries name and category; `stopped_by` unchanged |

Mutation checks: removing the wall term in any of the recursion paths, the verified-create result, the owner-fence check on the successor, the progress comparison or the unknown-spend booking must each fail a test.

## 7. Proposed atomic implementation slices (for AIR-730, not delivered here)

- **S1 (prevention and visibility, no new retry path):** 4.1 wall admission at every entry and phase (including both recursions) with measured numbers; 4.2 verified create and ensure-successor (fixes the ignored `createInstance` result); 4.5 cause retention; M2/M3 telemetry. Tests 1, 2, 5-8, 14, 17. It adds no fast recovery and changes no backoff, so it cannot spend attempts or epochs faster.
- **S2 (fast recovery, inert until the progress anchor is decided):** 4.3 replay and stopped-chain recovery (durable sleep plus recover step), 4.4 progress accounting and the short ladder. **It is not enabled until the progress anchor of 4.4 is decided in the AIR-730 ADR and S1's measurements exist.** Tests 3, 4, 9-13, 15.

Neither slice needs a new flag; S2's inertness is by the missing anchor, not by a production flag. Production activation and any live verification need their own GO; a natural recurrence is the acceptance evidence, not a manufactured fault.

## 8. Limits of this record

- The failed attempt's output, the per-unit exception and the D1 latency during 18:01-18:11 are not retained; F2 root cause and F3 epoch-4 trigger stay INCONCLUSIVE.
- No D1 readback was performed, so chain revision/attempt counters are inferred from the claim outputs and timestamps.
- Telemetry completeness is not proven; the absence of a log line is not proof that an event did not happen.
- This record does not accept any future implementation and does not change a normative contract.
