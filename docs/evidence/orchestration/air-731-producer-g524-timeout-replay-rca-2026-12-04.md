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

Recovery is therefore **proven by Workflow history**: the chain completed at 20:59:16 after the hourly reconcile restarted it at 20:00:50. Applied/no-op counts of the earlier epochs are not in the retained output (truncated), so "0 unit errors" is taken from the card, not re-measured here.

**Idle time inside the incident** (no Producer instance running):

- 17:06:50 → 18:00:55 = **54 min 05 s** after epoch 3.
- 18:11:12 → 20:00:51 = **109 min 39 s** after epoch 4.
- Total 163 min 44 s of 173 min between the end of epoch 3's work and the start of epoch 5. Executed work was about 10 minutes.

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
- Not the cause (disproved by timestamps): a deploy during the step. Epoch 4 ran on `9214f3ea`, created 17:37:46, 23 minutes before it started; epoch 3 on `3f15c8ff`, created 16:51:09. A version change did precede epoch 5 (20:00:18) but epoch 5 itself finished normally.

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

The Producer already has every safety primitive the fast path needs: owner fence (epoch + nonce + `active` + revision CAS), authority/marker fence in the same batch, a durable cursor, receipts for unknown writes, a deterministic instance id per epoch and an epoch cap. The plan adds **no scheduler, queue, table or Workflow**.

1. **Wall-clock admission (prevention).** The instance records `Date.now()` at `work-1` entry. Before starting another pass, `successorDecision` also requires `elapsed + passBound + handoffReserve <= stepTimeout - safety`, otherwise `handOver(reason:'wall')`. With a 600 s step, a 270 s pass bound and a reserve for the last commit and handoff, the normal 2-pass instance (about 550 s) would become one pass plus a handoff (about 280 s) or a shorter second pass with a smaller deadline. Throughput cost: a hand-off is one fenced batch plus an instance create (not measured separately here); the first slice must measure it and choose the numbers, as a measured parameter rather than a product constraint.
2. **Replay as a fenced handoff, not a stop (fast path).** A re-entry that proves the exact owner (epoch, nonce, `active`) and finds the revision moved performs `handoffChain` (revision CAS, epoch + 1, epoch cap) plus `createInstance`, with a fresh meter and fresh instance. Duplicate-write safety is the existing one: every unit write is receipt- and fence-protected and the cursor is durable, and a late write of the abandoned attempt carries the old epoch/nonce/revision, so its owner fence fails. The lost in-memory meter is never reused. Latency: the 10 s platform retry delay plus a few seconds, about 12-15 s (vs 1 h to 2 h).
3. **Lost or failed stop write.** Replace `stopChain(...).catch(()=>{})` for transient codes by a bounded in-instance retry: `step.sleep` with jitter (about 15 s, 45 s, 2 min; same family as AIR-364's 60 s / 5 min ladder and AIR-722's 30 s to 5 min), then re-read the chain and the marker; if the owner proof still holds, retry the stop or resume the pass from the cursor. Only if the proof is gone does it end, leaving the existing takeover. This removes the lease-plus-tick wait for the F1 shape.
4. **Short transient backoff, hourly as insurance.** `recoveryBackoffMs` for `transient` and `receipt` becomes a short ladder with jitter, capped at 15 min, **but only when progress is shown**: a consecutive-no-progress counter (no moved cursor and no new durable result between epochs, measured from the run row's revision/cursor) escalates to the existing 1 h and then 2-8 h steps and raises the degradation event. The attempt cap, 24 h window and epoch cap stay. The hourly reconcile remains the safety net (`recoverChain` unchanged for stops that the instance could not retry itself).
5. **Never relaxed:** authority classes (`film_person_held`, `not_open`, `fence`, ...) keep their meaning and are not fast-retried; explicit `PRODUCER_DELIVERY_HOLD`, owner pause and the generation pin; no new writer lease; stale generation still stops (`producer_generation_superseded`); a no-progress loop is rate-limited by the ladder, not by a terminal cap.
6. **Cause retention (the F2 gap).** The stop keeps `stopped_by` unchanged, but the Worker emits a bounded `producerEventLog` line at the failure site with the error `name`, a D1 error category and the unit kind (no ids, no message text beyond an allowlist), and the `pw_` instance and epoch. Operational telemetry thus keeps the original cause even when the stored code is the default. No schema change.

**Latency targets (proposed, to be confirmed or changed by the owner under AIR-730).** A step timeout, replay or transient storage stop with a safe successor: **next durable progress within 2 minutes at p50 and 5 minutes at p95**. Basis: the platform retry delay (10 s), the 5 minute lease and claim window the chain already uses (`CHAIN_LEASE_MS`, `CHAIN_CLAIM_WINDOW_MS`), and AIR-722's 30 s to 5 min. Not derived from production percentiles, because only one incident exists. A hard no-progress failure keeps the hourly+ ladder.

**Is an hour of wait ever needed?** Only for a no-progress streak or an authority/hold state. For the F1/F4 shapes no wait is needed beyond the retry delays above.

## 5. Safe measurements for the INCONCLUSIVE points (no production change)

- **M1 (F2):** after the cause-retention change, the next `film_person_unavailable` carries the error name and category. Until then, any new occurrence can be classified read-only from Workflow `steps[].attempts[].error` and Worker logs of the same window (already available).
- **M2 (F3, epoch 4):** log `{entered_at, pass_started_at, pass_ended_at, d1_calls, d1_ms_p95}` per pass with the meter that already exists. A slow second pass and a hung call differ by whether a pass ever ended.
- **M3:** per-epoch applied/no-op counts into the same bounded line, so the 548-557 s pattern can be attributed to units versus slow D1.

## 6. Acceptance and fault-injection matrix for the implementation slice

| # | Case | Expected |
| --- | --- | --- |
| 1 | Second pass would start at 275 s of step wall time | hand-off `reason:'wall'`, no pass, no timeout |
| 2 | Timeout then re-entry with moved revision | fenced hand-off, epoch + 1, no `producer_work_replayed` stop, fresh meter |
| 3 | Late write of the abandoned attempt after hand-off | refused by the owner fence, zero changes |
| 4 | Partial commit: slice committed, reply lost | successor resumes at the durable cursor, no duplicate unit write |
| 5 | Stop write fails (`commitStop` and `stopChain` throw) | in-instance retry; chain never left `active` past the retry ladder; takeover still works after lease expiry |
| 6 | Expired lease before the retry | takeover by the existing path, one successor |
| 7 | Successor already created (`createInstance` exists) | tolerated, no second instance (deterministic id) |
| 8 | Repeated no-progress (cursor and results unchanged across epochs) | ladder escalates to the hourly+ steps; degradation reported once |
| 9 | Stale generation / moved published run | stop `producer_generation_superseded`, no fast retry |
| 10 | `film_person_held` / marker not open / hold | no fast retry; authority class unchanged |
| 11 | Epoch cap reached on a hand-off | `producer_chain_epoch_cap` stop as today |
| 12 | Provider cooldown | not applicable (the Producer calls no external provider); recorded so no test is invented |
| 13 | Original cause retained | the bounded log line carries name and category; stored `stopped_by` unchanged |

Mutation checks: removing the wall term, the owner-fence check on hand-off, or the no-progress counter must each fail a test.

## 7. Proposed atomic implementation slice (for AIR-730, not delivered here)

**Producer fast recovery S1:** items 1, 2, 3 and 6 of section 4 plus tests 1-7, 13, in `canonical-producer-workflow.js` / `canonical-producer-chain.js`, behind no new flag and no schema change; items 4 and 8 (backoff ladder and no-progress counter) as S2 because they change a contract value (`recoveryBackoffMs`) and the Monitor facts. It needs the Accepted ADR of AIR-730 (or an explicit amendment of ADR 0141 D5 for the wall term). Production activation and any live verification need their own GO; a natural recurrence is the acceptance evidence, not a manufactured fault.

## 8. Limits of this record

- The failed attempt's output, the per-unit exception and the D1 latency during 18:01-18:11 are not retained; F2 root cause and F3 epoch-4 trigger stay INCONCLUSIVE.
- No D1 readback was performed, so chain revision/attempt counters are inferred from the claim outputs and timestamps.
- Telemetry completeness is not proven; the absence of a log line is not proof that an event did not happen.
- This record does not accept any future implementation and does not change a normative contract.
