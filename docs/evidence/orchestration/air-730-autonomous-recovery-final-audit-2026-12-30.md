# AIR-730: final audit of autonomous recovery of background processes (30 December 2026)

Card: [AIR-730](https://trello.com/c/bLwaXCPW). Read-only research and documentation; no production write, run, retry, lease reset, flag, Task, cron, Access or migration. This is a dated record, not runtime authority.

## Scope, sources and limits

- Code: `origin/main` at `cd0ea88a8`. The deployed Worker version was not separately verified.
- Production, about 17:49 UTC on 30 December: read-only MCP status tools, `SELECT`-only D1 reads and Worker log queries ([how to reproduce](#reproducing-the-production-evidence)). Log counts are lower bounds; an absent event is not proof that it never happened.
- Verdicts: **covered** (a reachable recovery path exists in code), **gap** (a reachable path leaves work idle, lost or unseen without a stated reason), **accepted** (a deliberate constraint of an Accepted ADR or owner decision), **unknown** (not observed or not traced). "Covered" is a code verdict; production behaviour is claimed only where the text says so.

## Result

Two gaps. Apart from G2b, no traced path leaves work stopped for good outside quarantines, owner waits and pauses.

| Id | Gap | Impact | Production evidence |
| --- | --- | --- | --- |
| G1 | One failed pause read holds a step until its next trigger | An hourly-only step loses the hour: notification pass, rarity maintenance, collection sweep, producer launch, EPG `ensure`, Discovery hourly reconcile, Letterboxd tick | Observed |
| G2a | A dead EPG instance is restarted only by the second hourly tick | A one-minute cooldown becomes up to about two hours of idle run; about one hour for a failed create | Not observed (code and test) |
| G2b | An unfinished EPG run without a seal claim is not continued after Madrid midnight | An instance that dies late in the evening leaves that day's run unfinished; the next run replaces it | Not observed (code only) |

Follow-up cards for G1 and G2 do not exist yet. They have to be agreed, and the parent session will create them.

## Audit matrix: recovery

| Process (owner, ADR) | Trigger | Checkpoint and receipt; timeout, replay, unknown commit, lease loss | Backoff and actual wake | Verdict |
| --- | --- | --- | --- | --- |
| EPG ([`epg-orchestration.js`](../../../src/epg-orchestration.js); [ADR 0089](../../adr/0089-shared-orchestration-reliability-contract.md), [ADR 0100](../../adr/0100-epg-cloudflare-workflow-executor.md), [ADR 0144](../../adr/0144-epg-seal-successor-workflow-instance.md)) | Hourly `ensure`; 15-minute `startMissed` for an unclaimed day | Control record with compare-and-set, `sync.json` stage and seal ledger, step lease; isolate kill charged once as `step_interrupted` | A transient failure inside a live instance sleeps to `cooldownUntil`; dead instance: see G2 | Covered except **G1**, **G2** |
| Discovery ([`discovery-workflow.js`](../../../src/discovery-workflow.js); [ADR 0174](../../adr/0174-discovery-only-fast-recovery-cron.md), [ADR 0235](../../adr/0235-workflow-resumes-an-interrupted-discovery-series.md), [ADR 0250](../../adr/0250-interrupted-recovery-prior-settled-proof-and-held-reevaluation.md), [ADR 0261](../../adr/0261-discovery-interrupted-recovery-admits-on-atomic-takeover-not-on-a-foreign-unfinished-status.md)) | EPG publication, hourly reconcile, two-minute recovery | Workflow record with recovery object, chunk checkpoint; refusals that can clear do not spend attempts | 1, 5, 15, 60 minutes, four attempts, woken by the two-minute tick; a successful chunk resets the count | Covered except **G1** (hourly reconcile only) |
| Canonical Producer ([`canonical-producer-workflow.js`](../../../src/canonical-producer-workflow.js); [ADR 0238](../../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md), [ADR 0265](../../adr/0265-producer-identity-restart-on-the-two-minute-tick.md), [ADR 0266](../../adr/0266-producer-identity-quarantine-and-same-generation-repair.md)) | Hourly `reconcileProducerChain` (only launcher); two-minute recovery | Claim, handoff and outcome rows; takeover of a dead owner | 0, 2, 4, 8, 15 minutes, then 15. Initial launch, released relaunch and `authority` class are hourly: **accepted** | Covered except **G1**. Takeovers by the fast tick observed |
| Catalog Enrichment, Film ([`catalog-enrichment-workflow.js`](../../../src/catalog-enrichment-workflow.js); [ADR 0259](../../adr/0259-catalog-enrichment-fast-recovery-on-the-existing-two-minute-tick.md)) | Kick and park; 15-minute and two-minute reconcile | Unit plans and epochs in D1; dead owner replaced after grace and lease | Tiers 1, 5, 15 minutes, hourly | Covered. [AIR-1290](https://trello.com/c/BQs0VERU) natural acceptance open |
| Person Enrichment ([`person-enrichment-executor.js`](../../../src/person-enrichment-executor.js); [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md)) | Own instance with handover; 15-minute `reconcilePerson` | Typed Person state and lease; restart after release or expiry | Database overload 1, 2, 4, 8, 15 minutes. A failing source backs a Person off 1, 5, 30 minutes, 2 hours, then 6 hours ([`person-enrichment-plan.js`](../../../src/person-enrichment-plan.js)) | Covered |
| Letterboxd Sync and Ratings ([`letterboxd-sync.js`](../../../src/letterboxd-sync.js); [ADR 0260](../../adr/0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md)) | `30 * * * *`, four Madrid slots | Slot rows; `recoverUnclosed` applies the failure and creates the successor in the same tick | In-run effects retry 1, 5, 15 minutes; dead instance detected hourly, within the slot window | Covered except **G1** |
| Letterboxd admission ([`letterboxd-diary-admission.js`](../../../src/letterboxd-diary-admission.js)) | Inside sync and import | Attempt rows | A held place returns after 15 minutes doubling up to eight hours; `gone` and `definite` wait 12 to 48 hours | Covered; production behaviour **unknown** |
| Letterboxd archive import ([`letterboxd-archive-job.js`](../../../src/letterboxd-archive-job.js)) | Two-minute `ensureImport` | Job row with phase, `resume_after`, instance number | Stale instance restarted; a paused job resumes after `resume_after` | Covered. No active job at capture |
| Predictions ([`prediction-executor.js`](../../../src/prediction-executor.js); [ADR 0318](../../adr/0318-the-worker-computes-predictions-on-workers-ai.md)) | Worker executor (two-minute) or external Scheduled Task | Runner lease, per-Film retry rows | Executor: quota retry after 60 minutes; outage or interruption 1, 5, 15, 60 minutes | **Accepted** pause; executor recovery in production **unknown** |
| Events and outboxes ([ADR 0240](../../adr/0240-events-are-d1-owned-relational-facts.md), [ADR 0208](../../adr/0208-producer-outcome-events-delivery-store.md)) | Writers and ticks | Rows stay `pending` with `next_retry_at`; delivered mark in the publishing batch | Capped at the fourth cooldown level, no give-up (`LIMITS.eventAttempts` is not used) | Covered |
| Notification Center ([`notification-reconciler.js`](../../../src/notification-reconciler.js); [ADR 0291](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md)) | Hourly | `notification_pass` written last; a partial pass is completed by the next | Next hour | Covered except **G1** |
| Collections, airing rarity, display counts, queue census ([`collection-evaluator.js`](../../../src/collection-evaluator.js), [`worker.js`](../../../src/worker.js)) | Hourly | Cursor or derived values | Next hour (the census also retries once within the tick) | Covered except **G1** (display counts and census ask no pause) |
| Monitoring ([`monitor.js`](../../../src/monitor.js); [ADR 0095](../../adr/0095-cloudflare-native-production-monitor.md), [ADR 0206](../../adr/0206-monitor-four-states-one-reminder-interval.md), [ADR 0310](../../adr/0310-monitor-repeats-a-failed-hourly-tick-within-the-hour.md)) | Hourly, repeated within the hour | State with outbox claimed by compare-and-set | Repeat at minutes 11, 23, 35 | Covered |

## Audit matrix: stops and escalation

"Isolation" is what a failure of one item stops. "Pause" is the owner control ([ADR 0303](../../adr/0303-owner-pause-of-background-work.md)).

| Process | Terminal or quarantine | No-progress signal and escalation | Upstream Retry-After | Isolation | Pause or owner step |
| --- | --- | --- | --- | --- | --- |
| EPG | [ADR 0089](../../adr/0089-shared-orchestration-reliability-contract.md) quarantine of the run or the domain | Monitor `epg_stale` (delayed 2 h, degraded 5 h after 17:00 Madrid), `epg_failed` | Passed into the failure budget (`retryAfterAt`) | The run is one unit | `epg` |
| Discovery | `recovery_exhausted` until the next EPG generation; EPG-priority pause without TTL ([ADR 0135](../../adr/0135-epg-priority-discovery-pause.md)) | Monitor `discovery_quarantined`, `discovery_stalled` (3 h) | **Unknown** (not traced) | One series; other domains run | `discovery` |
| Producer | Identity restarts capped at 5; identity quarantine and repair ([ADR 0266](../../adr/0266-producer-identity-quarantine-and-same-generation-repair.md)) | Monitor `canonical_producer_no_progress`, `_failed` | Not applicable: no typed constraint exists in the code path | One run | `producer` |
| Film enrichment | `not_found_stopped`, `needs_attention`, identity disagreement wait for the owner | Monitor `catalog_enrichment` (abandoned run, no progress 24 h) | Shared cooldown; a skip costs no attempt | One Film is parked | Own control pause; `needs_attention` and disagreements |
| Person enrichment | `needs_attention` rows | Monitor `person_enrichment` (stuck 6 h) | Shared cooldown (`tmdb`, `wikidata`) is a wait | One Person is backed off; Film work is not blocked | `people` |
| Letterboxd Sync, Ratings, admission | Quarantine; missed window closes `interrupted` | Monitor `letterboxd` | Shared cooldown with resource classes; mode `enforce`, isolation `on`, no active row at capture | Slot or item | `letterboxd`; reviews of held identities |
| Archive import | `failed` (for example `restarts_exhausted`) is terminal | No Monitor stream; visibility beyond Admin **unknown** | Shared cooldown is a wait | One job; a Film failure does not end it | Flag; the owner pause does not hold it, as an owner-started action ([ADR 0303](../../adr/0303-owner-pause-of-background-work.md)) |
| Predictions | A Film is held after 10 attempts | `predictions_stopped`: the footer row is failed, degraded or stale. A used-up quota is not reported unless the last success is over 48 hours old | **Unknown** (not traced) | One Film | `predictions`; owner stopped the external tasks |
| Events and outboxes | None: retried without limit | Counts shown, not judged by the Monitor | Not applicable | One row never blocks a run | None of its own |
| Notification Center | None | No alert; dashboard late after 3 hours | Not applicable | One pass | `notifications` |
| Collections, rarity, counts, census | None | No alert | Not applicable | One collection is retried next tick | Held only by "stop all" or `notifications` (rarity); counts are not held |
| Monitoring | None | External dead-man; silence under a D1 outage is **accepted** ([ADR 0272](../../adr/0272-monitor-control-state-in-d1-and-silence-when-d1-is-unavailable.md)) | Not applicable | Per stream | Not held by the pause |

## G1. One failed pause read holds the step

Path: `scheduled` ([`worker.js`](../../../src/worker.js)) wraps each step in `unlessHeld`; `backgroundHeld` ([`background-pause.js`](../../../src/background-pause.js)) reads the pause rows once and, on any error except a missing table, logs `background_pause_unreadable` and returns held. The hourly tick holds EPG `ensure` and the Discovery reconcile the same way as the steps below; no such skip of those two appeared in the sample.

Evidence: 78 lines from 27 December 17:50 to 30 December 17:50 UTC, almost all `d1_overloaded`.

| Trigger | Lines | Effect |
| --- | --- | --- |
| Hourly: notifications 18, collections 3, producer 1; `30 * * * *`: Letterboxd 1 | 23 | Waits for the next hour |
| Two-minute: enrichment 20, producer 10, discovery 10 | 40 | Recovers on a later tick |
| Workflow step boundary: discovery 11, predictions 4 | 15 | The instance continues |

Two steps run under `notifications` (the pass and the rarity maintenance), so its 18 lines cover 14 hours: ten with one line and four with two. Of 72 hourly passes from 27 December 18:00 to 30 December 17:00 UTC, 57 succeeded, 1 failed and 14 have no result line; those 14 hours are the hours with a skip line.

Holding on an unreadable pause is **accepted** ([ADR 0303](../../adr/0303-owner-pause-of-background-work.md)) and must stay. The gap is deciding from a single attempt.

- Minimal fix: in the start-check path, repeat the pause read once or twice after a short delay before answering held. No ADR change.
- Acceptance: a test where the first read fails, a later one succeeds and the step runs; a test where every read fails and the step stays held; a held step still writes the log line. A retry may fail under a long overload, so zero skips in production is not a criterion; compare the count of skipped hourly steps before and after.
- Related: [AIR-1305](https://trello.com/c/XniAXpTF) (ADR 0331, in progress) changes where the hourly tick runs and may reduce the frequency; it was not assessed.

## G2. EPG recovery of a dead or lost instance

Path (`ensureWorkflow` in [`epg-orchestration.js`](../../../src/epg-orchestration.js)):

- Instance `errored` or `terminated`: the hourly `ensure` records the failure, writes `stopped` and returns `cooldown` without creating. A later `ensure` creates the next series. With hourly callers this is two hops (G2a). `tests/epg-orchestration.mjs` ("instance ended with the run unfinished") shows the two calls.
- A `create` that fails and cannot be confirmed (`create_uncertain`) writes `stopped` with a cooldown; the next `ensure` creates the successor: one hop, about an hour. A recorded instance found `absent` is charged and created again in the same call.
- `startMissed` answers `claimed` for a claimed day, and no other caller restarts EPG.
- After Madrid midnight (G2b) `ensureWorkflow` returns `not_due` before reading the instance status, unless a seal claim is pending. From 17:00 the new `runKey` replaces yesterday's record with a fresh budget, without looking at the old instance. So a run that died too late in the evening for two hourly ticks, and has no seal claim, is not continued. A live instance also stops with `day_rolled` after midnight without a claim, and a run already in the seal stage is adopted by a later instance ([ADR 0144](../../adr/0144-epg-seal-successor-workflow-instance.md)); [ADR 0089](../../adr/0089-shared-orchestration-reliability-contract.md) accepts that a missed date is not backfilled once the next date's run is due, so dropping yesterday's run from 17:00 is accepted behaviour; the remaining gap is midnight to 17:00, when the next run is not yet due and `ensureWorkflow` already answers `not_due`.

Evidence: code and one test. No such event appeared in the log sample.

- Minimal fix for G2a: let the 15-minute tick call `ensureWorkflow`, or a narrow recovery entry around it, for today's claimed run when its instance is dead or its cooldown is due. It must **not** call `ensure`: `ensure` also runs the producer chain, and [ADR 0238](../../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) keeps the hourly reconcile as the only producer launcher. Cooldown, budget, quarantine and pause stay as they are.
- Acceptance for G2a: a terminal instance gets its successor within two 15-minute ticks and not before the cooldown; no second instance on a live or unreadable status; repeated ticks spend no extra budget; no producer launch or certificate work from this tick.
- G2b needs a decision in the same card: either recover an unsealed run across midnight, or state that it is dropped in favour of the next day's run. Acceptance: a test for a death shortly before midnight that shows the chosen outcome, and an alert or log line when a run is dropped. If it is recovered, the Controller checks whether [ADR 0100](../../adr/0100-epg-cloudflare-workflow-executor.md) or [ADR 0144](../../adr/0144-epg-seal-successor-workflow-instance.md) needs an amendment.
- Both fixes update `docs/architecture/scheduling-and-orchestration.md`.

## Discovery quarantine

After four failed recovery attempts the series is quarantined until a new EPG generation (owner-selected policy, [ADR 0235](../../adr/0235-workflow-resumes-an-interrupted-discovery-series.md); [approval](https://github.com/vladimino/iptv-watchlist/pull/1205#issuecomment-7303700695)). Rationale: a chunk that keeps killing its isolate must stop instead of repeating. User impact: recognition of the remaining queue, and so new Finds, waits until the next publication, normally about a day; the existing catalog stays readable and other domains run. Verdict: **accepted**, current. No `recovery_exhausted` appeared in the sample.

## Waits, failure scope, loops and global stops

- Necessary waits: upstream cooldowns, leases and grace periods, backoff tiers, quarantines, intentional pauses.
- Unjustified delays: G1 and G2.
- Local failures (a Film, Person, slot or outbox row) are parked without stopping their domain.
- System failures: D1 overload hits several domains in the same tick. Discovery step failures around the hourly tick (53 lines, mostly provider overload, no quarantine) belong to this; its cause is outside this audit.
- Hot loops: none found in the traced paths. Unlimited retries exist (Producer, outboxes, Person, Film enrichment) but each is paced by a backoff or a tick. This is a reading of the code, not a load measurement.
- Unnecessary global stops: none found. "Stop all" is the owner's; a domain quarantine stops one domain. G1 is the one case where one shared symptom (a failed read) holds several unrelated steps at once.
- Owner gates: identity disagreements, `needs_attention` rows, held predictions, pauses, prediction executor activation.

## Current work (statuses read on 30 December)

| Card | State | Relation |
| --- | --- | --- |
| [AIR-1305](https://trello.com/c/XniAXpTF) | In progress | Places the hourly tick near D1; may affect G1 frequency |
| [AIR-1290](https://trello.com/c/BQs0VERU) | Verification | Film backoff under D1 overload; not duplicated here |
| [AIR-1294](https://trello.com/c/XmIlMkk3) | To do | Page 503s under overload; not a background recovery gap |
| [AIR-1295](https://trello.com/c/uJfQd6Wv), [AIR-1301](https://trello.com/c/S5jPf9TI) | Verification | Queue census and footer load |
| [AIR-1234](https://trello.com/c/z3mvsHOp), [AIR-1235](https://trello.com/c/cKxH562i) | [AIR-1234](https://trello.com/c/z3mvsHOp) in progress; [AIR-1235](https://trello.com/c/cKxH562i) to do | Prediction executor and retirement of the Task path |
| [AIR-946](https://trello.com/c/HMHo39uc), [AIR-1133](https://trello.com/c/TdlUBqds) | In progress | D1 load and growth |

Earlier delivered coverage relied on: [AIR-749](https://trello.com/c/CUd1OuQ0), [AIR-772](https://trello.com/c/zUDQ3UiI), [AIR-977](https://trello.com/c/ars3pDTC), [AIR-978](https://trello.com/c/2APDTBIj), [AIR-814](https://trello.com/c/qW7SvUlp), [AIR-952](https://trello.com/c/WT9qE01C), [AIR-520](https://trello.com/c/AJEULl3k), [AIR-1193](https://trello.com/c/9efQfTa9), [AIR-826](https://trello.com/c/wQLbejbF).

## Other production observations

- Predictions: executor flag absent (off); the owner stopped the external tasks ([AIR-1235](https://trello.com/c/cKxH562i)). Last run 28 December 18:59 UTC, so the success age passed 48 hours about 18:59 UTC on 30 December; whether the alert fired was not observed.
- Film enrichment: 52 `d1_overloaded` Film failures, no `catalog_enrichment_defer_failed`; last failure 07:21 UTC on 30 December.
- Person enrichment: 43 overload failures while progress continued.
- One notification pass failed on overload (28 December 05:09 UTC) and succeeded the next hour.
- Display counts: 45 `failed` and 15 `unread` lines.
- No undelivered row in the slot, producer or prediction outboxes; Monitor heartbeat 17:08 UTC with no open issue.

## Unknown

- Production behaviour of quarantine paths, EPG dead-instance recovery, admission retries and the prediction executor.
- The live external Scheduled Task registry (`external_tasks` reports unknown).
- Retry-After handling in Discovery and Predictions; visibility of a terminally failed import.
- [AIR-1290](https://trello.com/c/BQs0VERU) natural acceptance; the effect of [AIR-1305](https://trello.com/c/XniAXpTF).

## Reproducing the production evidence

- Logs: `POST /accounts/{account}/workers/observability/telemetry/query`, view `events`, filter `$metadata.service = iptv`, one `needle` per query, limit 200, window 27 December 17:50 to 30 December 17:50 UTC. Logs expire, so the query works only for a limited time.
- Search texts: `background_pause_unreadable` (grouped by cron, process), `notification_pass`, `canonical_producer`, `canonical_producer_recovery_transition`, `catalog_enrichment_film_failed`, `catalog_enrichment_defer_failed`, `person_enrichment_failed`, `display_counts`, `discovery_workflow_step_failed`, `discovery_workflow_reconcile`, `recovery_exhausted`, `epg_step_interrupted`, `epg_missed_start`, `exceeded`.
- D1 (`SELECT` only): `notification_pass.last_success_at`; non-delivered rows of `letterboxd_slot_event`, `canonical_producer_outcome`, `prediction_event_outbox`; `upstream_coordination` and active `upstream_cooldown`; counts of `film_prediction_retry`, paused `background_pause`, active `letterboxd_import_job`.
- MCP reads: `system_status`, `automation_status`, `epg_pipeline_status`, `ratings_sync_status`, `prediction_queue_overview`, `feature_flags`.

## Documents checked

`docs/reference/orchestration-reliability.md`, `docs/architecture/scheduling-and-orchestration.md`, `docs/architecture/observability-and-failures.md`, `docs/reference/data/producer-driver.md` and `docs/runbooks/monitoring.md` were searched for the recovery statements used here, not reviewed line by line. `producer-driver.md` describes the one-pass engine, not the chain recovery of [ADR 0238](../../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md). Stale statements found in passing: `docs/reference/api/monitor.md` omits the `letterboxd` and `catalog_enrichment` streams from its stream list; `scheduling-and-orchestration.md` still says in one place that the monitor runs at `0 * * * *`; the header of `orchestration-reliability.md` calls [ADR 0089](../../adr/0089-shared-orchestration-reliability-contract.md) not activated. They are left for a separate scope.
