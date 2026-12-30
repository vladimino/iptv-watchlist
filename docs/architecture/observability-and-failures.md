# Observability and failure attribution

A recorded server response is **not proof that a client received it**. Worker diagnostics, caller-attributed faults and historical evidence must remain distinct. Sources: [run diagnostics contract](../reference/api/run-diagnostics.md), [prediction diagnostics](../reference/api/prediction-diagnostics.md), [failure provenance ADR](../adr/0016-run-diagnostic-provenance.md) and [prediction operations](../runbooks/prediction-operations.md).

```mermaid
flowchart TD
    requestStep["MCP or HTTP runner step"]
    server["Worker step diagnostic"]
    outcome{"What did the Worker observe?"}
    entered["Attempt entered"]
    produced["Response formed"]
    failed["Handler failure"]
    delivery["Delivery remains unconfirmed"]
    caller{"Did caller later report a matching requestId?"}
    acknowledged["Caller acknowledgement recorded"]
    unknown["No receipt claim"]
    fault["Caller-reported fault with origin and failedStep"]
    status["Read-only status and diagnostics projection"]
    requestStep --> server --> outcome
    outcome --> entered
    outcome --> produced --> delivery
    outcome --> failed --> status
    entered --> status
    delivery --> caller
    caller -->|yes| acknowledged --> status
    caller -->|no| unknown --> status
    requestStep -.->|separate later completion report| fault --> status
```

A step can be `entered`, `produced` or `failed`. The persisted server record retains `delivery: unconfirmed`; a later caller-supplied `receivedRequestId` can acknowledge only the matching step. External stops without attributed fault data remain `external_unattributed`. A caller's `origin` is recorded as a **caller report**, not reclassified as a server-observed cause. One item validation failure and retry backoff are not automatically system failures.

The owner-only diagnostic MCP tools [documented here](../reference/api/prediction-diagnostics.md) expose bounded queue state and per-film evidence; they do not themselves retry items, restart runs or migrate storage. Historical Events and dated investigation reports are **not** proof of present task scheduling, provider health or live flags. Always distinguish request attempt, formed response, caller acknowledgement, completed run and external Scheduled Task execution.

## EPG continuation step diagnostics

The same attempt / formed-response / failure distinction applies to the EPG resolver continuation. Each `epg_sync_step` or discovery resolve request that reaches the Worker handler is one **step entry** with two channels of different reliability. The Worker log gets an `entered` line before any storage access, a `checkpointed` line as soon as the step's discovery hop has stored its checkpoint, and a `completed` (a response was formed, whatever its status) or `failed` (the handler threw) line afterwards, all carrying the same entry `id`; this is the arrival evidence. The ring `epg/resolver-continuation-diagnostics.json` (last 20 entries, read through `GET /api/enrichment/pipeline/status` / `epg_pipeline_status` as `continuationDiagnostics`) receives the same entry best effort, `entered` first, `checkpointed` next and the outcome last, and the final log line says whether each write succeeded (`recorded`). A later step closes an entry that never got its terminal phase as `interrupted`, recording only what is known: whether the hop had committed (`true`/`false` from `checkpointed`, unknown from `entered`) and `cause: unknown`. The entry records the caller boundary (`mcp`, `http`, `internal`), the route and branch taken, the `discovery` contract returned and the `advanceDiscovery` trace: continuation record before, lease state, continuation health (whether a `running` record is a live writer or an orphan whose lease expired without a checkpoint), any orphan recovery taken (settled from the persisted chunk status, resumed, or closed on a generation conflict), decision, hop id, chunk outcome and the record after.

What the data can and cannot establish: a `completed` entry whose branch explains why no chunk was saved (`lease_live`, `contract` with `wait`/`stop`, `missing_secret`, a chunk `error`, or `saved.owned: false`) is server-observed; an `entered` log line with no outcome line of the same `id` shows the request was interrupted after arrival, and a `checkpointed` line without an outcome shows it was interrupted after its chunk committed; an `interrupted` ring entry shows the same when the outcome write failed or the isolate died. None of these proves an error or names a cause: the platform outcome of the invocation (for example `exceededMemory`) is a separate Workers Logs event joined through the request id. A series whose hops end before their checkpoint twice in a row fails closed (`interrupted`, `stop`) rather than being resumed by every scheduled call. A gated confirm can run one later chunk when the stored status shows that hop did not finish ([ADR 0088](../adr/0088-guarded-interrupted-discovery-recovery.md), Proposed); the hourly task still cannot, and a missing or contradictory checkpoint is `owner_investigation` rather than a guess at the cause. The absence of a ring entry is only *no persisted evidence* (the write can fail silently and 20 later steps evict it). The absence of both log lines within the log retention window shows that no request reached the Worker handler; it does not show where it stopped, because a request rejected by Cloudflare Access (`401`/`403`), dropped by the client or never sent leaves the same absence. Entries carry codes from closed vocabularies, UUIDs, timestamps and counts only (thrown messages are classified, never copied), and recording them never retries or dispatches anything. The fields are in [the MCP contract](../reference/api/mcp.md#continuation-diagnostics-air-151); the reading procedure is in [the connectivity runbook](../runbooks/mcp-connectivity.md#diagnosing-a-stalled-epg-continuation).

The hourly cron's Discovery reconcile (`reconcileDiscoveryWorkflow`) is independent of whether the cron invocation itself succeeded. Each attempt, including `epg_priority`, `write_conflict`, `d1_unavailable`, `recovery_waiting` and a started successor, emits one Workers Log object `event=discovery_workflow_reconcile` with `scheduled`, `attempt`, `started`, `reason`, `programmeRunId`, `instanceId`, `series` and `windowUntil` (end of the pause) or `dueAt` when present. Absence of that line in a cron that also ran the projector means the reconcile outcome was not recorded (the 10 November 2026 `step_cap` gap, [AIR-428 evidence](../evidence/orchestration/air-428-discovery-step-cap-recovery-2026-11-10.md)).

The two-minute Discovery recovery tick ([ADR 0174](../adr/0174-discovery-only-fast-recovery-cron.md)) emits `event=discovery_recovery_tick` when a recovery or a handoff is involved or the tick could not decide: `kind` is `recovery` or `handoff` (no record or an older generation than the published one), `state` is `waiting`, `started`, `overdue`, `refused` or `failed`, with `reason` (the typed refusal or failure: `fast_tick_error`, `instance_status_unknown`, `published_unreadable`, `workflow_unavailable`), `dueAt`, `recoveryDelayMs` (due time to successor start), `overdueMs`, `incident` (true on any outcome more than five minutes past due, a late success included), `programmeRunId`, `instanceId` and `series`. A tick that logs nothing is a healthy live instance of the published generation, a recovery not yet due, a terminal stop or a quarantine; any failure to decide is logged as `failed`. The tick writes no Event and closes no hourly report.

`GET /api/enrichment/pipeline/status` always adds (the retired `DISCOVERY_EXECUTOR` variable is ignored, AIR-325) a read-only `discoveryExecutor`: the configured mode, whether a Workflow instance is the owner, the generation, instance and series, the phase, what it is waiting for, the last chunk summary, recovery attempts and `recoveryDue`, `recoveryState` (`none`, `waiting`, `overdue`), `recoveryOverdueMs`, `recoveryIncident` (overdue more than five minutes), whether the record is `stalled`, and whether work is still pending or eligible, taken only from the shared [Discovery queue state](../reference/api/enrichment.md#discovery-queue-state) (pending is "not proven empty"). A record that merely says `running` is not an owner once the platform reports that instance finished or absent, or once the record is older than 15 minutes and is not sleeping until a future `waitingUntil`. `degraded` stays true for an uncertain or unknown phase, an unknown live status, a stall, a stop that still has a backlog, and a recovery wait or quarantine. The read does not create a Workflow or run a chunk. `delegated` on a continuation response means the request handed the series to that executor; it is not `complete`, and it is not written into the continuation record. EPG, discovery, predictions and ratings stay separate statuses.

**Two Discovery status levels ([ADR 0115](../adr/0115-discovery-operational-status-view.md)).** The detailed pipeline status walks the whole ledger under a snapshot fence of the Discovery authority generation, so while Discovery commits it can answer `discovery_fence`; that is the expected outcome of an expensive read, not a Workflow failure. The operational view (`view=operational`) is the health read: one batch of single-row SELECTs (authority row, transfer, status, continuation, workflow, lease), one consistent snapshot, no ledger, decision or catalog read, no TMDB, no write. It reports the phase, next action, executor and lease liveness and the last checkpoint's stored backlog with its own time and `known | stale | unknown`; an unreadable record is named in `unavailable`, a held cutover is `authority.state: held`, and an unavailable authority is a typed answer with no invented records.

**One Discovery queue classification.** The footer row «Распознавание», the hourly Monitor, the hourly Events report, the operational and detailed status and the admin data health read the small Discovery records through one bounded reader (the operational snapshot above, or the same small R2 objects outside D1 authority, plus the EPG-priority pause read only) and classify them with one pure rule ([Discovery queue state](../reference/api/enrichment.md#discovery-queue-state)): `empty` only on a strict proof of the published generation (the status of the continuation's own last hop with all four queue parts zero and no error, no quarantine and no live Discovery writer, plus either a `complete` continuation or a drained series: executor stopped on `backlog_empty`, `chunk_budget` with no chunk left), owed work as `backlog`, `running`, `failed` or `blocked`, the EPG-priority pause as `paused`, and everything unproven, including owed work whose admission gate cannot be read or moved to another generation, as `unknown`. The Monitor measures an unknown state by its own clock and keeps an open Discovery incident open until a valid disposition. A drained series therefore reads «очередь пуста» in the footer, raises no Monitor stall and is no pending work in the readout, whatever gate time its continuation still carries. Each consumer keeps its own presentation and confirmation policy (the Monitor's three-hour rule, the footer's gate grace, the Events snapshot of its hour), never its own reading of the facts. Nothing is persisted for it.

**User catalog versus the generation fence ([ADR 0147](../adr/0147-discovery-user-read-snapshot-fence.md)).** `GET /api/catalog/available` and `GET /api/enrichment/view` read the catalog as one admission snapshot. They do not fail because continuation or status writers moved `discovery_authority.generation`. A real pin change, a non-seal `loading` transfer, or an unreadable or refused authority (a held cutover, a marker in mode `r2`: `discovery_unavailable`) is HTTP 503 with `code` and `Retry-After: 1`, logged only if it still escapes as an unhandled route error. A 502 `discovery_fence` on those two paths is a defect, not an expected wait.

```mermaid
%%{init: {"flowchart": {"htmlLabels": true, "wrappingWidth": 220, "nodeSpacing": 28, "rankSpacing": 36}}}%%
flowchart TD
    userGet["User catalog<br/>GET"]
    snapshot["One admission<br/>SELECT"]
    paged["Paged ledger<br/>walk"]
    genBump["Continuation<br/>bumps generation"]
    pin["Pin or transfer<br/>epoch"]
    ok["200 catalog"]
    wait["503 Retry-After"]
    userGet --> snapshot
    snapshot --> pin
    pin -->|stable| ok
    pin -->|moved / loading / held| wait
    genBump -.-> snapshot
    genBump -.-> paged
    paged -->|generation moved| wait
```

A committed taste-profile publication records one `taste_profile` event after the current pointer moves ([Events](../reference/domain/events.md)). The pointer and the event are not one transaction. A failed event put leaves the committed profile in place and says so on the publication response. The recovery is a replay of that same publication request: it does not move current again and creates the missing event once, and only when the immutable version body is marked `tasteProfileEventExpected`. A version without that marker is left without an event. It does not scan older versions and it does not run from a schedule. `GET /api/events` stays read-only. With the publication index absent it is the legacy list. With the index present it merges that order and answers `503` when D1 or an indexed payload cannot be read, instead of showing the legacy order ([ADR 0230](../adr/0230-events-publication-index-in-d1.md)). It is still not a safe production read while migration 0057 is unapplied. The browser keeps a seq watermark for toasts and reads `?after` only when `head.seq` moves; a `400` on a bucket cursor reloads the first page. That read stays a GET.

```mermaid
flowchart TD
  get["GET /api/events"]
  probe{"Publication schema"}
  legacy["Legacy R2 page"]
  merge["Merged page and head.seq"]
  down["503, no legacy fallback"]
  get --> probe
  probe -->|absent| legacy
  probe -->|active| merge
  probe -->|unreadable or invalid| down
  merge -->|payload missing| down
```

## Proposed shared orchestration read model

For pipelines moved to Cloudflare executors, [ADR 0089](../adr/0089-shared-orchestration-reliability-contract.md) (Accepted; not yet implemented) specifies one `orchestration` read model per domain on the existing status routes ([fields](../reference/orchestration-reliability.md#read-model)). It separates a healthy wait or a scheduled cooldown from a stall: `waiting` and `cooldown` have a known future wake, while `stalled` has due work, no durable progress within the domain threshold and no future wake. Failures carry one class (`transient`, `permanent`, `unsafe`) and a fingerprint, with the consecutive and total counts against their caps. The same provenance rule applies: a formed response, a Workflow create or a lease is not durable progress; only a read-back checkpoint is. The read model is read-only and is the input for external alerts. It is not implemented in production; the diagnostics above remain the current evidence.

No live operations are introduced by this page.

## Letterboxd Sync read model (dormant)

`LetterboxdSync.readModel` reads only (no write, no repair): mode and epoch, the current slot with its window, the next slot, `sources.ratings` and `sources.watchlist` each with their own `lastSuccessAt` and last outcome, the Watchlist `watchlist_stale` warning above 24 hours, the outcome of reconciliation (operational only), the last eight slots, the count of pending slot Events and the derived health (`late`, `stalled`, `failed`, `degraded`, `missed`, `quarantined`). `degraded` is a closed slot whose Ratings and Watchlist outcomes are both unsuccessful; a Diary failure is not reported as a finished Ratings source. It is served as `status().letterboxdSync` and as the `letterboxd` monitor stream (issues `letterboxd_ratings_failed`, `letterboxd_watchlist_failed`, `letterboxd_ratings_rate_limited` and `letterboxd_watchlist_rate_limited` per source, `letterboxd_slot_late`, `letterboxd_slot_stalled`, `letterboxd_slot_missed`, `letterboxd_slots_failed`, `letterboxd_quarantined`, `letterboxd_unreadable`, `letterboxd_watchlist_stale`, `letterboxd_events_backlog`), only while the executor is `switching` or `cloudflare`. At most one `ratings` and one `watchlist` Event per slot come from the slot outbox; a part that succeeded and changed nothing writes none ([ADR 0297](../adr/0297-an-event-is-news.md)).

**Shared Letterboxd check (AIR-599, [ADR 0207 decision 4b](../adr/0207-letterboxd-admissions-coordinated-in-d1-only.md)).** While the Letterboxd stream exists, the monitor adds ONE read-only fact reader of the check both callers share (the Diary phase and the Watchlist admission step): the newest evidence of an answered check (AIR-951: the latest of the newest charged `gone`/`definite` entry of either caller, the newest `resolved` Watchlist ledger row, and `lastCheckAt` of the check document where it is stored; the Stage C rows do not store it). The reader also takes the work still owed an answer (entries that are due or retained after a transport or not-now outcome, the backlog, and ledger rows that are due or retained after a transport stop) with the oldest queue time of that work (an entry's `queuedAt`, a backlog record's `queuedAt`, the first-seen snapshot header of a ledger row: every owed item has a durable one), and the ledger's overdue rows. Issues, each `degraded`: `letterboxd_identity_check_stale` (owed work and no answered check for 24 hours, the clock starting at the LATER of the last answer and the oldest owed item, so a queue that has only ever met transport failures alerts after 24 hours and work that just arrived does not), `letterboxd_admission_overdue` (a ledger row pending longer than 14 days, including rows of unknown age whose first-seen snapshot was pruned; age never ends a row), `letterboxd_identity_cap_refused` (AIR-691: ids wait in the backlog AND the 200-entry document has no free place, i.e. every entry except an evictable `owner_dismissed` one holds a place; a backlog with free room is the ordinary queue, for example after an owner `requeue`/`createMissing`, and never alerts by itself; metrics `backlog`, `capHeld`, `capacity`), `letterboxd_identity_backlog_full` (the 2,000-id backlog is full) and `letterboxd_identity_check_unreadable` (the document or the ledger could not be read: an unreadable source is a fact, never "nothing waiting"). The reader writes nothing.

Limits: a successful Diary check deletes its entry and leaves no time, and a ledger row resolved from an already existing link counts although that step may have sent no request. So a queue older than 24 hours whose only answers in that day were Diary successes still alerts. A row resolved without a request can also postpone the alert by up to 24 hours while film pages are blocked.

Under a readable `cloudflare` Letterboxd authority the legacy daily Ratings monitor stream is non-authoritative evidence only, its persisted and queued messages are retired without recovery, and open Letterboxd source incidents are carried until newer validated own-source success (see the [Letterboxd Sync runbook](../runbooks/letterboxd-sync.md#monitor-semantics-and-diary-receipt-air-951)).

**Resource-class cooldown evidence (AIR-951, ADR 0260; dormant).** A class write or skip of the shared Letterboxd cooldown is reported on the existing `upstream_cooldown` Worker-log line with `resourceClass` (`letterboxd:diary`), plus `revoked`, `fenced` or `fallback` on a write; `resourceClass` is deliberately not the HTTP `class` of the `upstream_traffic` line. A skip names the blocking key, so a Sync outcome `rate_limited` / `upstream_cooldown` can be traced to the general or the Diary key. A Watchlist admission follow of `boxd.it` or the film page is Watchlist work (`letterboxd:watchlist`); a Diary-only class row does not skip it, and a general `letterboxd` row still does. Other identity checks and Catalog film-page reads stay general. The decision to switch the isolation on rests on the passive slot-history report (`scripts/letterboxd-resource-class-evidence-report.mjs`), which separates `observed`, `contrary` and `unknown` slots and never activates anything. See [upstream cooldown](../reference/integrations/upstream-cooldown.md#letterboxd-resource-class-cooldown-air-951-adr-0260-accepted-dormant).

## Ratings orchestration read model (AIR-347)

`ratings_sync_status.orchestration` is implemented and read-only: health idle/healthy/waiting/cooldown/stalled/quarantined/failed_permanent, stall threshold two hours after the 17:30 Madrid due time. A failed read yields `health: unknown` and does not break the status.

## Collection Events and milestones (AIR-1265)

Collections actions publish in the batch of the change. Milestones are evaluated best-effort after writes and repaired by the hourly tick, so a viewing Event can be an hour or more late. A failed evaluation logs `collection_evaluation_failed`, a failed pass `collection_sweep_failed`; neither fails the write that called it. No health state or notification is derived ([rules](../reference/domain/collections.md#events-and-milestones)).

## Ratings run result in the user Events Log (AIR-361)

The user-facing «События» journal carries at most one `ratings` event per terminal Ratings run, none for a clean run that changed nothing ([ADR 0297](../adr/0297-an-event-is-news.md)). It is a product view of the run record, separate from Cloudflare monitoring and alerting. The D1 terminal commit and the R2 event put are not atomic, so the event is reconciled from the record (written after the commit, repeated at the next look, carried bounded when the record is replaced) and is idempotent by run id. See the [events reference](../reference/domain/events.md#ratings-run-result-ratings).

## Discovery hourly report in the user Events Log (AIR-410)

The user-facing «События» journal carries at most one `discovery` event per **scheduled hourly firing**, and only for news: an added film, or a new or changed failure, waiting state or unreadable queue ([ADR 0297](../adr/0297-an-event-is-news.md), which narrows [ADR 0111](../adr/0111-discovery-hourly-reports.md) and [ADR 0239](../adr/0239-discovery-reports-a-change-of-state-not-an-unchanged-idle.md)). Every other hour is still handled by a fenced advance of `lastClosedHour`; the start of work writes no event, and the planned EPG-priority pause with nothing else to say writes no notice. A missing event therefore does not show whether the cron ran. It is a product view of the executor record, separate from monitoring and alerting, and it changes no Discovery step, schedule, lease or authority. Chunk checkpoints add their summary to one accumulator in the executor record (deduplicated by chunk key); the hourly cron closes the period in one compare-and-swap into a capped `outbox`, and the event is written create-only under the generation and UTC hour after that. A lost put is delivered by the next firing without repeating a chunk or a TMDB request; a close that cannot be persisted writes one compact `report_failed` notice without numbers, logs one typed line (`discovery_hour_close_failed`, with `notice` delivered or lost) and leaves the deltas for the next report ([ADR 0118](../adr/0118-discovery-report-failure-notice.md)); a missed hour is not backfilled, and a refused notice is not retried through an R2 ledger. A close refused by the EPG-priority pause ([ADR 0135](../adr/0135-epg-priority-discovery-pause.md)) is that notice with the reason `epg_priority`, shown as «Discovery приостановлен на время обновления программы» with a warning badge, not as a failed report; a genuine lost compare-and-swap stays `write_conflict` ([AIR-595](https://trello.com/c/dPjrNIbQ)). See the [events reference](../reference/domain/events.md#discovery-hourly-report-discovery).

## Deferred prediction start and repeated orphan starts (ADR 0193)

The deferred start of ADR 0193 is retired (AIR-835), so its step-timing counters (`deferredAccepted`, `deferredReplay`, `deferredUnavailable`), the `prediction_start_prepared` line and the `enrichment/batch-start/` records are no longer produced. A `start=200` and `already_running` are not progress. **Repeated orphan starts** are one more reason of the progress rule of the footer's row (`predictionStallAssessment`): with eligible work, at least three ownerless starts since the last confirmed progress (a start turned away with `already_running`, or a run abandoned without a film; a run still `running` is not counted) and at least 20 minutes without progress give `no_progress` with `reason: 'repeated_orphan_starts'`. The 60-minute rule is unchanged, and since [ADR 0210](../adr/0210-prediction-no-progress-verdict-survives-live-runs.md) (AIR-596, Accepted) both verdicts are decided before a live lease. Both need the eligible count, so where the footer does not read the queue (the computed `film_id` queue) neither is judged and the row follows hard stops and the 48-hour age of the last success. The Monitor has no rule of its own: it follows the row, holds an open `predictions_stopped` while the row is `running`, `unknown` or unreadable, and closes it when the row is `healthy`, `waiting` or `off` ([ADR 0182](../adr/0182-prediction-progress-policy-shared-by-footer-and-monitor.md), amendment of 2026-12-27).

## Prediction start latency (AIR-588)

The facts that judge the AIR-588 measures are separate and are never merged into "recovered": the start's `prediction_step_timing` line (`wallMs`, the stages, `notes.orderingDeferred`, `notes.claimChecks`, `notes.answerBytes` and `notes.envelopeAnswer`), and the run's own submits and durable commits. A short start is not recovery; natural `batch_submit` commits are ([ADR 0204](../adr/0204-prediction-ordering-drift-leaves-the-start.md), [ADR 0205](../adr/0205-batch-start-compact-ready-envelope.md)).

## Cloudflare-native monitor (AIR-349)

An inert monitor reads the stored status of EPG, Discovery, Ratings and the prediction queue on the hourly cron, judges it with a pure policy and alerts the owner through one deliberately chosen channel: a generic webhook or, per [ADR 0097](../adr/0097-monitor-telegram-bot-api-transport.md), the Telegram Bot API (a fixed outbound endpoint, a bot token in a Worker secret and a chat id in a Worker variable, at-least-once with a 429 hold). It diagnoses and reports only and does not observe a Cloudflare-wide outage unless an external dead-man service receives its heartbeat. See [ADR 0095](../adr/0095-cloudflare-native-production-monitor.md), the [monitor API](../reference/api/monitor.md) and the [runbook](../runbooks/monitoring.md).

## Canonical Producer stream (AIR-572)

AIR-708 (ADR 0228 stage 0) keeps that read at three statements plus one conditional prior lookup, including when `resolved_target` and `repair_outcome_id` exist. The authority statement probes the table text. The run statement then carries coverage, repair and, only if the probe matched, the film and unannounced scalars. A missing or non-integer coverage stays unknown, is not `current`, and does not clear an open no-progress incident. A chain-level stop still wins, and the repair figures stay visible on a moving or stalled run too. The Events drain renders `repaired` and an unknown outcome as a visible hold; this stage writes neither. [ADR 0266](../adr/0266-producer-identity-quarantine-and-same-generation-repair.md) (AIR-978) writes live `film_identity` quarantines under `sync` and retries them on the two-minute tick; a local unresolved listed lid no longer fail-closes the chain, so `partial` with `repair.open > 0` is the expected control for MNfO-shaped lists, not `blocked`. Stage 1 `repaired` Events stay unwritten (AIR-711 held).

The Producer was invisible for a week because no monitor stream judged it: 113 of 113 Workflow instances `errored` with zero steps while the EPG stayed healthy. `canonical_producer` now sits beside the other streams in the same hourly `Monitor.run`. It reads at most four bounded D1 rows (published `P:g`, its chain by primary key, its run by indexed generation), treats only a change of the run's own counters or cursor as progress (never a publication, takeover, lease renewal or heartbeat), alerts after 2 hours without it and at once on a stop, and reports a deliberate delivery hold as `held_by_delivery`, never healthy. Details and the state table: [monitor reference](../reference/api/monitor.md#canonical-producer-stream) and [runbook](../runbooks/monitoring.md#canonical-producer-canonical_producer_-alerts-air-572-adr-0141).

### Stage 3: streak notices (AIR-772)

Notices derive from the **durable state of the streak** at a confirmed transition, on a proven new schema only, and are emitted by every actor that makes the transition (the Workflow's stop, hand-off and completion, the hourly reconcile and the fast reconcile). `canonical_producer_streak_notice` with `notice: degraded` is emitted when a recover from a **durable recoverable stop** (transient or receipt, never authority, proof-gated or relaunch) crosses the observability threshold (`STREAK_NOTICE_THRESHOLD`, 4; a parameter of the notice, not a gate) upward, and when a durable recoverable stop of the same epoch carries a streak at or above it. A takeover of a dead owner crossing the threshold is not a degradation by itself: the streak is represented by the durable recoverable stop that follows it. `notice: recovered` is emitted when an epoch-creating CAS (a restart or a healthy credit-reset hand-off) resets a streak that had reached the threshold, and at the **acknowledged completion** of the epoch (the driver's completion callback, the same atomic commit as the chain completion; no readback) for the streak the epoch claimed. Both carry the same pseudonymous `streakKey` of (run, `streak_started_at`); the event id (`eid`) is the key plus the notice, so a reader **de-duplicates at-least-once logs** and pairs a `recovered` notice with a `degraded` notice of the same key; a `recovered` notice without a matching `degraded` one is an **unmatched observation** (for example the completion of an authority-only streak that counted attempts) and is never a degradation. There is no outbox and no exactly-once claim: an observation lost between a commit and its log line is not recoverable from the log, the durable chain row remains the source of truth. Historical immutable outcome rows are unchanged, and the Monitor repair state no longer reports an epoch-based `exhausted` on a proven new schema.

```mermaid
flowchart LR
    cas["Confirmed durable transition<br/>(recover, hand-off, recoverable stop,<br/>acknowledged completion)"] --> pair{"Proven new schema and<br/>exact revision step<br/>where the CAS creates an epoch?"}
    pair -->|"no"| none["no notice"]
    pair -->|"yes"| cross{"Streak state"}
    cross -->|"recover from a durable recoverable stop<br/>crosses threshold 4, or a recoverable<br/>stop at or above it"| deg["degraded notice<br/>eid = streak key + degraded"]
    cross -->|"credit reset, or acknowledged completion<br/>of a streak that had reached 4"| okn["recovered notice<br/>same streak key"]
    cross -->|"authority, proof-gated, relaunch,<br/>below threshold"| none
```

### Person Enrichment stream (AIR-981 U3)

The hourly Monitor judges the Person executor from the one shared read-only status model (the same facts as the Events Person line and the footer), never from a second classification: honest waiting (a pause, an absent or disabled scope) is not an alert; `stuck`, `failing` and an unreadable status are ordinary issues confirmed on a second snapshot. A stuck Film drain is the Film `catalog_enrichment` stream's to catch and does not affect this one. Contract and verdict table: [Person Enrichment stream](../reference/api/monitor.md#person-enrichment-stream).

## Canonical Producer outcomes in the user Events Log (AIR-594)

Beside the Monitor stream, the user-facing «События» journal carries one `canonical_producer` event per Producer outcome: a completed pass `P:g`, a recorded stop `(P, epoch)`, an in-flight pass superseded by a newer publication, or a held automatic retry ([ADR 0208](../adr/0208-producer-outcome-events-delivery-store.md), Accepted, option B). A completed pass that is recorded, applied and failed nothing and left nothing open writes no Event: its row is marked delivered ([ADR 0297](../adr/0297-an-event-is-news.md)). The outcome is a D1 row of `canonical_producer_outcome`, inserted last and asserted in the same batch as the transition, so a transition is never committed without its outcome. A Workflow instance that ends stopped or complete publishes the row at once; the hourly reconcile and an independent hourly step, which asks no pause, retry what is still pending; a failed delivery leaves the row pending and never blocks the Producer. The Event's `at` is the time of the outcome (ADR 0208, amendment of 2026-12-26). When that outcome row's `pub_mode` is `2`, the same drain puts `events/pub/<id>.json` and commits the publication index ([ADR 0230](../adr/0230-events-publication-index-in-d1.md)); with the flag off and the column unset, the key stays `events/items/`. Rows are kept indefinitely. Until migration `0038` is applied (a separate owner GO) the schema probe proves the table absent and nothing is reported. See the [events reference](../reference/domain/events.md#canonical-producer-outcome-report-canonical_producer).

Since [ADR 0272](../adr/0272-monitor-control-state-in-d1-and-silence-when-d1-is-unavailable.md) (AIR-1017) the Monitor keeps its control state in D1, stores no cross-cutting visibility facts, and on unavailable or invalid state sends and writes nothing and skips the dead-man ping.

```mermaid
flowchart LR
    wf["Producer Workflow instance"] -->|"pass completion or stop:<br/>one D1 batch, outcome row last"| d1[("D1 canonical_producer_outcome<br/>pending, kept indefinitely")]
    rec["Hourly reconcile"] -->|"in-flight supersede or held:<br/>one guarded D1 batch"| d1
    wf -->|"right after the transition:<br/>rows never tried"| drain
    d1 -->|"at most 8 due rows a tick"| drain["Drain of pending rows"]
    hour["Hourly tick step,<br/>asks no pause"] -->|"retry"| drain
    rec -->|"retry"| drain
    drain -->|"create-only publish"| journal["D1 event_record<br/>type canonical_producer"]
    drain -->|"CAS: delivered, or retry in 1 h"| d1
    journal --> api["GET /api/events<br/>read-only, at = outcome time"]
```

## Catalog Enrichment user events (AIR-733, AIR-737, AIR-739)

The product contract is [ADR 0233](../adr/0233-catalog-enrichment-episode-report.md) (one warning and one error at first observation, one final per busy episode, unknown stays unknown, the Monitor independent) with the physical shape and publication path of [ADR 0247](../adr/0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md), plus [ADR 0268](../adr/0268-catalog-enrichment-hourly-episode-progress.md) (Accepted 2026-12-20): one create-only hourly progress Event per completed UTC hour of useful work, computed from ticks on the existing drain and reconcile path; an empty hour publishes nothing; the incomplete hour and the seal’s close hour stay on the final. Schema 0088 is applied on production D1 `iptv`; nothing publishes until the first open episode row exists (AIR-739, a separate owner L3 GO). Per-tick `catalog_enrichment` Events stay retired ([ADR 0254](../adr/0254-technical-catalog-enrichment-tick-is-diagnostics-not-an-event.md)). The earlier carriers of ADR 0233 (migration `0061`) stay on hold as history. The Monitor stream stays on the same D1 facts and keeps its own recovery notifications. No new scheduler, column or Worker flag. A missing observation stays an honest unknown and never erases the owed final.

```mermaid
flowchart LR
    lease["Free-lease acquire<br/>returns attempt_gen"] --> work["Canonical effects<br/>no reporting statement"]
    work --> tick["Best-effort tick batch in finally<br/>terminal tick and first warning or error"]
    tick --> warn["Warning or error Event<br/>at the first observation"]
    tick --> hour["Hourly progress Event<br/>completed UTC hour with work"]
    tick --> seal["Seal at confirmed idle or control stop<br/>one batch, frozen result"]
    seal --> final["Final Event<br/>built from the episode row"]
    warn --> pub["Shared D1 publisher<br/>create-only Event row"]
    hour --> pub
    final --> pub
    pend["Drain and reconcile deliverOwed<br/>hourly then warning error final"] --> pub
    mon["Monitor recovery stays on the Monitor"]
```

## Catalog poster coverage

**Coverage** is a derived fact of the canonical catalogue: how many Films have a displayable poster, wait for their core metadata, have none at the source, or have no proved reason. `canonicalPosterCoverage` computes it from D1 on every read, stores nothing and answers unknown, never zero, when a fact is unreadable. The MCP `posters` view, Admin health and the Monitor stream `catalog_posters` use it ([classes](../reference/api/admin.md#the-classes)). The weekly poster retry that had its own health is retired ([ADR 0244, amendment of 27 December 2026](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md#amendment-2026-12-27-the-old-poster-writer-is-retired)).

```mermaid
flowchart LR
    facts[("D1: film, film_metadata,<br/>enrichment state")] -->|"SELECT only"| cov["canonicalPosterCoverage()"]
    cov --> admin["MCP admin_inventory: posters"]
    cov --> health["GET /api/admin/health<br/>posters"]
    cov --> monitor["Monitor stream catalog_posters"]
```

## Auxiliary prediction state in D1: failures and visibility (ADR 0194; dormant)

With the marker at `d1` an unavailable authority answers `502 {"error":"prediction_aux_unavailable"}` on the runner routes and writes nothing; a part of the manifest that fails its digest answers `manifest_unavailable`; a stale lease, gate token or marker generation fails the batch whole (`prediction_aux_cas`); a held stage that would pass its count or aggregate byte cap is refused (`prediction_aux_budget`). The event outbox status (`eventOutboxStatus`) reports pending, quarantined, the oldest pending time, the active skipped count with its cap (256) and the count of cap refusals; a cap refusal never changes the refused request's answer. Quarantined rows keep their payload and never take a drain slot. Offline measurement and limits: [evidence](../evidence/prediction/air-553-aux-state-d1-dormant-offline-2026-11-22.md).

## Prediction queue readers (AIR-892)

The MCP queue tools no longer read the legacy queue document: `prediction_pending` and `prediction_queue_overview` answer from the computed `film_id` reader, and on the `legacy` route report the queue as `not_recorded`. The footer, `/queue/status`, `/status`, `/pipeline/status` and the Monitor (which judges the footer's row) no longer read it either: outside `film_id` `/queue/status` answers `not_initialized`, `queue` in `/status` and `/pipeline/status` is `null` with no next hot ids, the footer takes hot and cold counts from coverage and leaves the retry slices `null`, and the verdict comes from the run history. Admin health, the limb inventory, prediction recovery and per-Film diagnostics read no queue document either: without the computed reader the queue facts are unknown.
