# Scheduling and orchestration

Scheduling is split. No **external ChatGPT Scheduled Task** is a current producer: the prediction Tasks are retired by [ADR 0318](../adr/0318-the-worker-computes-predictions-on-workers-ai.md) and switched off, and the legacy Daily EPG and Ratings Tasks are retired and disabled. Predictions come from the [Worker executor](#worker-prediction-executor-continuous-work-adr-0318-disabled) only while `PREDICTION_EXECUTOR` is `on`; otherwise nothing produces them. **Cloudflare** runs EPG (a Workflow, mode `cloudflare` since the AIR-348 cutover accepted on 8 November 2026), Ratings (written by the Letterboxd Sync Workflow on its own cron `30 * * * *`; the former Ratings Workflow is retired and deleted), Discovery (a Workflow, permanent since AIR-325; the `DISCOVERY_EXECUTOR` selector is retired and ignored), and the monitor, started from the Worker's hourly cron trigger (`0 * * * *`, hourly at minute 0 UTC; it was `37 * * * *` until AIR-348). A second trigger (`1-59/2 * * * *`, [ADR 0174](../adr/0174-discovery-only-fast-recovery-cron.md)) fires every two minutes for recovery paths, among them the Discovery recovery reconcile; of the consumers below it runs only the repeat of a Monitor tick that did not complete, at minutes 11, 23 and 35 ([ADR 0310](../adr/0310-monitor-repeats-a-failed-hourly-tick-within-the-hour.md), Accepted). The D1 enrichment projector is not on that tick ([ADR 0155](../adr/0155-retire-enrichment-projector-cron.md)). Each tick calls, independently of the others, the EPG `ensure` ([ADR 0100](../adr/0100-epg-cloudflare-workflow-executor.md); it creates the daily Workflow instance once the run is due, and nothing while its mode is `external`), `reconcileDiscoveryWorkflow` ([ADR 0093](../adr/0093-discovery-workflow-cron-reconcile.md), Accepted) and the monitor ([ADR 0095](../adr/0095-cloudflare-native-production-monitor.md)). `D1_ENRICHMENT_WRITE` is retired and does not start a projector run. The Discovery reconcile creates nothing without the Workflow binding and D1 admission. HTTP and MCP only delegate to or are refused by the Workflow; the Workflow owns chunk execution, budget renewal and recovery. The Worker exposes owner-only MCP tools that perform work only when invoked. Expected task behavior: [Scheduled Task contract](../reference/scheduled-tasks.md). Sources: [scheduling ADR](../adr/0005-external-chatgpt-tasks.md), [one-chunk ADR](../adr/0006-one-chunk-discovery.md), [MCP contract](../reference/api/mcp.md) and [prediction operations](../runbooks/prediction-operations.md).

**Research within each hourly Predictions Task (historical).** The Tasks are switched off. Before generating a prediction, the Task attempts to read original author reviews, distinguishes genuinely read full text from partial text and search snippets, and records per-film access outcomes and fallback reasons in its saved Task report. This work is internal to the external Task: it does not add an orchestration edge, Worker API call, storage table, Cron trigger or `assessment` field. The existing Task-to-MCP validation and submission flow, followed by D1/R2 persistence, remains as diagrammed. Consult the [maintained prompt](../reference/scheduled-task-prompts/hourly-predictions-batch-v2.md) and [research verification procedure](../runbooks/prediction-operations.md); the live registry alone determines whether the Task is currently enabled.

A check of the owner's pause ([ADR 0303](../adr/0303-owner-pause-of-background-work.md)) repeats a failed read after 300 ms and 1.5 s (AIR-1306); only a read that fails all three times counts as unreadable and holds a start.

The sequences below are **independent scheduled or externally driven flows**, not a single sequential execution. They are split for legibility; each uses the same existing Worker, Access, R2 and D1 boundaries. The hourly cron expression is `8 * * * *` (AIR-993: moved off the crowded :00, where the tick failed on D1 overload; it was `0 * * * *` since AIR-348). Its work does not run in the cron invocation: the cron hands the firing to the placed `fetch` handler of the same Worker ([ADR 0331](../adr/0331-hourly-tick-runs-beside-the-database.md)). The `11-59/15 * * * *` tick also calls `EpgOrchestration.startMissed` (held by the pause of `epg`; no mirror, certificate or Producer work). It starts a daily EPG run that is due and that nothing has claimed, so a daily start the hourly tick missed is taken at :11 rather than an hour later. It also [recovers today's claimed run](#epg-recovery-on-the-15-minute-tick-air-1307) whose instance is dead or was never confirmed created. The Predictions diagram shows the retired hourly Task and is a historical drawing. The sequences headed *Daily EPG and hourly discovery continuation* and the Ratings sequence that draws a `Daily EPG Task` show the **retired** ChatGPT Daily EPG Task and the former Stage A discovery catch-up: production EPG, Discovery and Ratings are Cloudflare Workflows now. They are historical drawings. They are not a rollback flow and not an executable procedure. The diagrams are not redrawn here. The publication path currently uses D1 because `published_epg_authority.mode=d1` and `cutover=open` ([ADR 0079](../adr/0079-d1-authoritative-published-epg.md), Accepted). R2 holds compatibility mirrors. *Historical (3 November 2026):* the first post-cutover D1 publication succeeded on a daily-task-created run completed by one explicitly owner-authorized manual `epg_sync_step`, and unattended completion and direct R2/D1 parity were then unverified. *Since then:* the first natural Cloudflare EPG run was accepted on 8 November 2026 with the R2 compatibility mirrors checked against the D1 generation ([AIR-348 evidence](../evidence/orchestration/epg-first-natural-run-air-348-2026-11-08.md)). Discovery continuation state is D1-owned ([ADR 0085](../adr/0085-d1-authoritative-discovery.md)). The changed label was [visually approved by the owner on 2026-11-01](https://trello.com/c/pQL8NUTC#comment-6ae7b1d91923578e9aaaca44). *Historical (2 November 2026):* the workflow `opt` in the daily and hourly sequence was accepted but inactive ([ADR 0083](../adr/0083-inert-discovery-workflow.md), Accepted), its diagrams were visually approved by the owner on 2 November 2026, and while `DISCOVERY_EXECUTOR` was absent the sequence stayed the external tasks. *Since then:* `DISCOVERY_EXECUTOR` read `workflow` (`feature_flags`, 10 November 2026), the Cloudflare Discovery Workflow became the executor ([AIR-324](https://trello.com/c/kNtaEbm8), accepted 7 November 2026), so that `opt` branch is the live one and the external-task branches are the retired flow. *Historical, external executor:* an interrupted discovery series is not one of the safe paused continuations in the hourly alt below: the hourly task does not call `epg_sync_step` for `reason: interrupted`. After a gated confirm has stored an ordinary checkpoint for the same published generation ([ADR 0088](../adr/0088-guarded-interrupted-discovery-recovery.md), Proposed), the next hourly invocation follows the existing stage A rule. The diagram is unchanged.

### Daily EPG and hourly discovery continuation (retired external flow)

This is the flow of the retired ChatGPT Daily EPG Task and of the hourly Stage A that it drew. It no longer runs: the Daily Task is disabled, the hourly prompt is Stage B only, and the Worker refuses `epg_sync_start` and `epg_sync_step` with `external_writer_fenced` while the EPG mode is `cloudflare`. The diagram is historical. It is not a supported rollback and not an executable procedure.

```mermaid
sequenceDiagram
    actor Daily as Daily EPG Task
    actor Hourly as Hourly Task
    participant MCP as Worker MCP
    participant EPG as EPG pipeline
    participant D1 as D1 authority
    participant R2 as R2 storage
    participant WF as Discovery Workflow
    Daily->>MCP: epg_sync_start
    loop Until EPG publication completes or pauses
        Daily->>MCP: epg_sync_step
        MCP->>EPG: Advance one bounded step
        EPG->>D1: Read or publish fenced generation
        EPG->>D1: Save the checkpoint (fenced batch)
        EPG->>R2: Store mirrors
        MCP-->>Daily: stage and nextAction
    end
    alt External Discovery executor
        Hourly->>MCP: Read published continuation
        opt Eligible and safe to resume
            Hourly->>MCP: epg_sync_step
            MCP->>EPG: At most one Discovery chunk per call
            EPG->>D1: Fenced Discovery writes
            MCP-->>Hourly: continue, wait or stop
        end
    else Discovery Workflow executor
        Note over MCP,WF: Old task requests are delegated, not executed
        EPG->>WF: Enqueue intent for published generation
        opt Existing Worker cron detects missing wakeup
            MCP->>WF: Reconcile intent and create at most one instance
        end
        WF->>EPG: One Discovery chunk per durable step
        EPG->>D1: Fenced Discovery writes
    end
```

Prediction selection does not wait for the EPG Workflow to finish a seal: an unsealed generation does not decide whether a trusted Film may be scored ([ADR 0154](../adr/0154-prediction-eligibility-independent-of-epg.md)).

### Hourly prediction pipeline

The producer of personal predictions is the [Worker executor](#worker-prediction-executor-continuous-work-adr-0318-disabled) while `PREDICTION_EXECUTOR` is `on`. The external batch v2 Scheduled Tasks described in the next sections are retired and switched off; those sections and their diagram are a historical record. Batch v2 is the only prediction protocol, and the one-film v5 path (`prediction_start`, `prediction_next`, `prediction_validate`, `prediction_submit`) is retired ([ADR 0167](../adr/0167-retire-prediction-runner-v5.md)). Read any Task state from the live registry; the dated readback is in the [Scheduled Tasks reference](../reference/scheduled-tasks.md).

The runner reads and writes predictions in D1 by `film.id` and writes no R2 body ([pipeline](prediction-pipeline.md)); it serves only the `d1` and `film_id` markers, and no rollback to `r2` exists ([ADR 0078](../adr/0078-d1-authoritative-prediction-domain.md)). A new `fingerprint_and_prediction` item carries `fingerprint.evidence` under fingerprint schema 2 ([ADR 0324](../adr/0324-fingerprint-schema-2-adds-three-plot-mechanics.md)), and the film's metadata is passed to `prediction_batch_validate` when an item cites a metadata token.

### Four independent hourly Predictions v2 Tasks

**Deferred start retired ([ADR 0193](../adr/0193-deferred-batch-start-with-server-issued-key.md), AIR-835 / P14).** [ADR 0195](../adr/0195-scheduled-task-id-as-run-owner-label.md) (Accepted) is the protocol of the four Tasks and is unchanged. The deferred start (issued key, receipt, Workflow preparation) was removed in runtime after the live registry read of 6 December 2026 found no Task using it ([evidence](../evidence/prediction/air-835-deferred-start-caller-trace-2026-12-05.md); the registry slice was not proven globally complete). The historical prompt delta is [a reference note](../reference/scheduled-task-prompts/hourly-predictions-batch-v2-deferred-start-delta.md).

**Historical.** This section and its diagram record the four hourly Tasks as they ran; the Tasks are switched off and the stored queue they used is retired. Four batch v2 Tasks were enabled following the owner's separate GOs for the scale-out, and a fifth registry entry stayed disabled. The live registry, not this page, is the authority for their state. Nothing here creates, edits, enables or runs a Task ([authorization](../process/authorization-and-escalation.md#chatgpt-scheduled-task-authorization)). The contract is [ADR 0122](../adr/0122-prediction-batch-runner-v2-dual-protocol.md), [ADR 0136](../adr/0136-prediction-batch-manifest-size-and-spent-complete.md) and [ADR 0167](../adr/0167-retire-prediction-runner-v5.md).

Four hourly Tasks, nominally offset by 15 minutes, each one a bounded invocation: A `:00`, B `:15`, C `:30`, D `:45` (Europe/Madrid). These are four independent hourly recurrences, not one 15-minute recurrence; scheduler drift can still produce overlaps. The Tasks share no memory and no orchestration; the only coordination is the one D1 queue and the one runner lease. The lease lives 12 minutes after its last write (since the [AIR-588](https://trello.com/c/vyxbU1l0) containment of 24 November 2026; 15 minutes before): a run that stops renewing within about the first 3 minutes of its slot frees the runner before the next quarter-hour slot, while a run that is still renewing keeps it, and that slot answers `already_running` as before. A fifth registry entry at `:48` is disabled. [Scheduled Tasks reference](../reference/scheduled-tasks.md#predictions-v2-four-active-hourly-tasks-00153045).

```mermaid
sequenceDiagram
    participant Sched as ChatGPT Scheduler, Tasks A to D
    participant Task as One v2 Task invocation
    participant MCP as Worker MCP
    participant D1 as D1 queue and lease
    Sched->>Task: Nominal slot, may be early or late
    Task->>MCP: prediction_batch_start with manifestSize 5
    MCP->>D1: Acquire the one runner lease or read the holder
    alt Another run holds the lease
        MCP-->>Task: already_running
        Note over Task: No adoption, no complete, the slot is lost
    else Nothing eligible or blocked
        MCP-->>Task: noop or blocked, no run and no Event
    else Run created
        MCP->>D1: Drain transferable stage onto this run when present
        MCP-->>Task: Manifest of up to 5 new films, runId, epoch, drained counts
        loop Until every selected film is settled
            Task->>Task: Research and predict one film into the buffer
            opt Buffer holds 5 items, next item would pass 56 KiB, or end of manifest
                Task->>MCP: prediction_batch_validate, prediction_batch_hold, then prediction_batch_submit
                MCP->>D1: Commit per film, settle queue, renew lease
                MCP-->>Task: Per-film results, replay same body after a lost answer
            end
        end
        alt All selected films settled
            Task->>MCP: prediction_complete with reason manifest_spent
            MCP->>D1: Normal complete Event once, release lease
        else Unsettled films, deferred_budget, profile or contract drift, or lease lost
            Note over Task,MCP: Existing fail-closed semantics, no manifest_spent, lease expires or systemic stop
        end
    end
    Note over Sched,D1: Overlap gives already_running for the later Task, retries stay in the queue, no manual make-up
```

Boundaries (historical): the legacy v5 Task cannot run because its tools are retired; the Worker never reads the Task registry; `IPTV Scheduled Task Drift` was not edited. A fifth Task with 12-minute spacing was tried on 20 November 2026 and withdrawn by the owner the same evening; it is recorded in the [early-stop evidence](../evidence/prediction/air-544-five-task-early-stop-2026-11-20.md), with no throughput or research-quality acceptance claimed and no automatic rollback installed. The earlier four-Task rollout ran as one one-off canary Task, then `:00`, then `:15/:30/:45`, each a separate owner GO ([historical runbook](../runbooks/prediction-operations.md#planned-rollout-of-four-hourly-v2-tasks-air-451)).

### Read-only Scheduled Task registry drift

The drift monitor now peeks **one** Task, the hourly Predictions Task. The *Peek Daily EPG Task by ID* step below belongs to the earlier two-Task scope (AIR-377): the Daily EPG Task is retired and disabled and is no longer audited. The updated scope is [AIR-406](https://trello.com/c/PPe2fFcu); the diagram is not redrawn here.

```mermaid
sequenceDiagram
    actor Monitor as ChatGPT registry drift (18:15)
    actor Owner as Owner
    participant Registry as ChatGPT Task registry
    participant Docs as GitHub main contract
    Note over Monitor,Registry: Registry-only without Worker or MCP status reads
    Monitor->>Registry: Peek Daily EPG Task by ID
    Registry-->>Monitor: Configuration and last run
    Monitor->>Registry: Peek Hourly Predictions Task by ID
    Registry-->>Monitor: Configuration and last run
    Monitor->>Docs: Read expected Task configuration
    Docs-->>Monitor: Semantic scope and permission boundaries
    opt Confirmed drift or failed run or unavailable registry
        Monitor->>Owner: Notify with Task ID and mismatch
    end
```

### Worker cron: enrichment projector retired (AIR-308)

```mermaid
sequenceDiagram
    participant Cron as Worker cron
    participant Discovery as Discovery reconcile
    participant Epg as EPG ensure
    participant Monitor as Monitor
    Cron->>Discovery: Scheduled event at minute 8, first
    Note over Cron,Discovery: No enrichment projector. D1_ENRICHMENT_WRITE is ignored
    par After reconcile settles or the 45 s head start
        Cron->>Epg: ensure
    and
        Cron->>Monitor: run
    end
```

The diagram above is the live tick. The historical R2-to-D1 projector sequence (ADR 0056, ADR 0103, ADR 0106) is no longer started by this cron.

**Prediction ordering writer (retired, [ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) P12, AIR-892).** The hourly tick no longer calls `reconcilePredictionOrdering` ([ADR 0204](../adr/0204-prediction-ordering-drift-leaves-the-start.md)); the writer and its `prediction_ordering_reconcile` log line are removed. While `film_id` serves, selection is computed at batch start.

The cron expression is `8 * * * *` (AIR-993; `0 * * * *` from AIR-348, `37 * * * *` before; Madrid is a whole-hour offset, so an hourly UTC cron has a tick at Madrid 17:08 in CET and CEST, and each daily `ensure` decides due itself from the Madrid date). Since AIR-482, as a best-effort mitigation only (not an isolation guarantee, the OOM allocator is unproven), the tick starts `reconcileDiscoveryWorkflow` (which closes the hourly Discovery report) first and starts EPG `ensure` and the monitor together when that reconcile settles or after a 45 s head start. A reconcile or report close still pending at 45 s overlaps the other members in the same invocation and stays exposed to the same memory kill. A rejected reconcile never blocks the other members. The tick does not call the legacy Ratings executor: no code creates an `iptv-ratings` Workflow instance, and the Ratings phase runs only inside the Letterboxd Sync (cron `30 * * * *`). The EPG `ensure` creates the daily Workflow instance once the run is due. The Discovery reconcile acts on a missing intent or a dead instance. Each reconcile attempt is a Workers Log `discovery_workflow_reconcile`; a green cron is not a Discovery recovery. The enrichment projector is not a member of this tick ([ADR 0155](../adr/0155-retire-enrichment-projector-cron.md)). `D1_ENRICHMENT_WRITE` does not start a run. Since AIR-1064 ([ADR 0289](../adr/0289-retire-the-exclusive-projector-window-fences.md)) Discovery does not read `projector_window`.

**Notification Center step (AIR-1070, [ADR 0291](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md)).** The same hourly tick starts `reconcileNotifications` as an independent promise with its own catch, once the Discovery reconcile, EPG `ensure` and Monitor of that tick have settled (AIR-993: run together they overloaded D1 at :00). A very slow member therefore delays the pass, and an invocation that ends before they settle skips it until the next hour. It adds no cron, Task, Workflow, queue or writer hook. One pass reads the «Программа» window and writes only the [Notification Center tables](../reference/data/d1-schema.md#notification-center-tables-migration-0099-applied-24-dec-2026); it logs one `notification_pass` line (outcome, mode, counts, skipped kinds, milliseconds; no film id or title). A missed or failed pass is repaired by the next one; a last successful pass older than 48 hours makes the next one a silent rebaseline.

**Rare notification reasons (AIR-1275).** The notification step reads the projection as the previous hourly maintenance left it, so a new episode gets its rare reason one pass later at the earliest. It writes them only after the [activation](../runbooks/airing-rarity-activation.md).

**Airing rarity maintenance (AIR-1270, [ADR 0322](../adr/0322-airing-rarity-is-a-derived-per-film-projection.md)).** When the Notification Center step has settled, the same chain runs `maintainAiringRarity` with its own catch (so it also waits out the owner's pause of `notifications`). No cron, queue or writer hook. While the two projection tables are absent it costs one `sqlite_master` probe per hour; it is inert until the owner-approved fill. Past the probe and the fill check it logs one `airing_rarity_pass` line (outcome, pages, candidates, rows written, milliseconds). A pass computes the snapshots owed to new episodes before it pages the other candidate sources, so a backlog cut by the write or page cap does not hold back a new episode's rare reason. See [airing rarity](epg-and-availability.md#airing-rarity-adr-0322-accepted-filled-30-december-2026).

**Collection milestones (AIR-1265, [ADR 0321](../adr/0321-collections-are-derived-from-provenance-and-exclusions.md)).** The same hourly tick runs `sweepCollections` with its own catch after the Notification Center and Airing Rarity chain has settled, never beside it: bounded pages of all collections from a stored cursor. Only the owner's «stop all» holds it; no cron or queue of its own ([rules](../reference/domain/collections.md#events-and-milestones)).

**English-name link backlog (AIR-1311).** The `11-59/15` firing also calls `advanceNameLinkBacklog` as an independent promise: inert unless `PERSON_NAME_LINK_ENGLISH` is `preview` or `on`, held by the pause of `people` ([contract](../reference/domain/canonical-person.md#the-english-name-and-its-backlog-air-1311)). No new cron.

**Obvious duplicate People (AIR-1310, [ADR 0296](../adr/0296-owner-film-and-people-admin-with-platform-checked-person-names.md) amendment 4, Accepted).** `mergeDuplicatePeople` runs in the `11-59/15` firing at :26, :41 and :56, not in the hourly tick (engineering choice after AIR-1311: at the end of the tick D1 was overloaded and the step had one chance an hour); the :11 firing follows the tick and is left alone. A firing whose merge did work or failed does not also run the name link backlog page, a rested merge costs a few single-row reads and the backlog then runs, and one run at a time holds the lease of the `projection_run` row. It judges the whole programme in one call with no cap of its own, ended early only by the platform's invocation limit or D1 overload and then finished by the next firing from the stored groups, resting until another programme run is published. Inert unless `PERSON_AUTO_MERGE=on`; the owner's pause of `people` holds it. No new cron, queue or writer hook ([contract](../reference/api/admin.md#obvious-duplicates-merge-by-themselves)).

**`person` reason (AIR-1135).** Part of the same pass, not a new step. Reads added by it: one `sqlite_master` probe (the only addition while the table of 0105 is absent or nobody is subscribed, besides reading the empty table); the subscription rows and their `person_redirect` chains; the credit rows of the subscribed Persons only, by `film_person_credit_record_by_person` (bounded by their filmographies, never by the programme size); for matched Films in the window, the watched probes and the Watchlist membership probe (AIR-1149); and name facts for the Persons who get a reason. A subscribe additionally runs the step for that one Person after the response: it reads the Person's credits and, only if there are any, the «Программа» window once, then limits episodes and reasons to those Films. It never writes `notification_pass`. The D1 cost of either is not measured on production data.

The same hourly tick also removes «Начал просмотр» marks finished by a viewing or rating that arrived in the last 72 hours, as an independent promise with its own catch ([rule](../reference/domain/film-search.md)). It adds no cron, Task or flag.

**Discovery work during the day (AIR-1187, [ADR 0142 amendment of 2026-12-28](../adr/0142-epg-owned-generation-addressed-discovery-slots.md#amendment-accepted-air-1187-2026-12-28-work-that-can-be-checked-is-processed-during-the-day), Accepted).** A scheduled hourly reconcile that finds a drained `complete` or `backlog_empty` series of the published generation asks whether a pass would take a row now (keyset pages of the pass's actionable set, with the resolver's rule in code, until a row it takes or the end). If it would, the reconcile writes a `due_work` continuation and creates the successor instance; if not, nothing is written and the series rests until the next hour. The EPG-priority pause and the background pause hold it. A firing that died between the two writes is finished by the next one. The two-minute tick does not ask. The successor the hourly tick creates sleeps 90 s (durable `step.sleep` `tick-quiet`, `quietMs` in the instance payload) before its first chunk: the tick creates it at its start and then reads D1 for about a minute (hourly report, Monitor, queue census, catalogue summary), and a first chunk beside those reads is refused as overloaded. Instances started by an EPG publication, a watchlist wake, a recovery or a rollover do not sleep. A series whose first chunk is asleep is an ordinary live owner for the two-minute tick, and holds no Discovery lease. The `due_work` series skips a replay, binder or legacy lap that the run has already finished, unless it verified a name whose showings it could not write. A check that fails logs `discovery_due_check_failed`.

**Discovery fast recovery tick (AIR-534, [ADR 0174](../adr/0174-discovery-only-fast-recovery-cron.md), Accepted).** The Worker has a second cron trigger, `1-59/2 * * * *` (every two minutes on odd minutes, never minute 0). Its Discovery path calls only `reconcileDiscoveryRecovery`: no chunk, no TMDB, no EPG or Ratings, and no hourly report. Of the Monitor the firing runs only the repeat of a failed hourly tick ([ADR 0310](../adr/0310-monitor-repeats-a-failed-hourly-tick-within-the-hour.md), Accepted). It is a fallback for a killed, completed or errored instance, a lost or uncertain wake, an overdue recovery and a missed EPG handoff (no record, or a record of an older generation than the published one); the EPG-publication fast start and the durable `step.sleepUntil` of a live instance ([ADR 0098](../adr/0098-discovery-workflow-step-failure-recovery.md)) stay primary. A captured handoff re-arms through `rearmWatchlistDiscovery` only when the owner carries `ownerKind: watchlist` or the same-generation checkpoint is a drained `complete` or `backlog_empty` lap, capture owes work, **and** the item queue of that generation has a real remainder (`remaining`, `cheapRemaining`, `deferred` or `waitingRetry` > 0). A leftover `remainingChunks` budget is not that remainder: Watchlist does not invent `remainingChunks ≥ 1` and does not start a Workflow on a proven-empty item queue ([AIR-970](https://trello.com/c/6SswV1vn), [ADR 0232](../adr/0232-watchlist-admission-wakes-discovery.md) amendment 2026-12-20). A pending handoff, a Watchlist version ahead of the watermark, or a due acknowledgement on that empty queue still records receipts and settles them under a short Discovery lease on the same wake path, then releases the lease; it creates no instance ([AIR-697](https://trello.com/c/hgcBWBXg), ADR 0232 decisions 2 and 7). The fast tick, the hourly reconcile and the direct ensure reach that boundary before the ordinary stopped-intent return, including a drained `complete` checkpoint. The Sync run calls it best-effort after the watchlist phase and again before the slot closes, and logs a typed `watchlist_discovery_wake` failure; it does not reconcile after the close. `watchlist-discovery-ack.js` is in the Worker bundle so those calls can read the summary. `confirmWatchlistAdmission` advances the owner revision in the same batch that still requires the continuation revision, the capture generation, the programme pin and no live lease. The platform create follows that commit and does not write the owner first. A foreign lease, a moved checkpoint or a platform instance that is already complete, errored or terminated creates nothing. A finished platform instance takes the existing bounded recovery stop. A pre-create `starting` or `uncertain` watchlist owner does not fall through to an ordinary create. A running owner whose continuation has left `watchlist_admission` uses ordinary recovery. Capture off and a missing schema 59 leave that ordinary recovery unchanged. A deploy does not apply schemas 58 or 59 and does not turn capture on.

```mermaid
sequenceDiagram
    autonumber
    participant Fast as Fast cron
    participant W as Fast tick
    participant D1 as D1 record
    participant CF as Workflows
    participant R as Reconcile
    Fast->>W: Every 2 min, no report
    W->>D1: Read Workflow record
    W->>D1: Read published run
    opt Instance alive, same run
        W->>CF: Read instance status
    end
    alt Captured handoff owed
        Note over W: Drained complete or backlog_empty, capture owes work
        W->>D1: Claim the owner in the confirmation batch
        alt Refused
            W-->>Fast: Nothing created
        else Accepted
            W->>CF: Create that same id
        end
    else Nothing to do
        Note over W: Alive, not due, ordinary terminal, quarantined, or cannot decide
        W-->>Fast: No-op, no write
    else Needs a decision
        Note over W: No record, older run, dead instance, or due
        W->>R: Hand over
        R->>D1: Admission reads, one CAS write
        alt Refused
            R-->>W: Typed reason, nothing created
            W-->>Fast: refused or overdue
        else Accepted
            R->>CF: Create deterministic id
            R-->>W: Started or attached
            W-->>Fast: started, recoveryDelayMs
        end
    end
```

**Receipts, settlement and the post-close step (AIR-697, [ADR 0232](../adr/0232-watchlist-admission-wakes-discovery.md) decisions 2 and 4 to 7; inert while capture is off).** A Discovery chunk of the lease holder records one pending receipt per captured change that has none (`recordPendingReceipts`) and then settles at most five due receipts, oldest due first (`settleReadyReceipts`). It settles the exact occurrence, the trusted identity, usable core metadata (ADR 0244 decision 7) and showings. `lookupCoverage` (`src/watchlist-discovery-coverage.js`) reads existing indexes only and adds none. An unverified exact-title candidate within a year of the Film stays unresolved. The existing guarded slot assignment writes the verified observations of the Film. A showing counts only as the assigned side: the binder's current authorization of the typed references. There is no storage-key bridge, and without the typed columns nothing is judged or settled (AIR-861). A verified assignment with no earlier showing is proved by the binder after that write, still in the same chunk, and settles only while the attached tuple is current. Settlement runs after the replay slice and stops on the chunk deadline, including between assignment batches and after the acknowledgement's own preparation reads, before its fenced write, leaving the receipt pending. An unresolved candidate, an incomplete lookup or an empty lookup stays pending with a real due time and a breach once ten minutes after the slot close have passed. The exception is an unreleased Film ([ADR 0278](../adr/0278-an-unreleased-film-is-proven-absent-at-once.md): a year later than the current Europe/Madrid year, or a metadata row with no year): its complete lookup with no positive showing settles `absent`. A released Film also settles `absent` once its TMDB and Wikidata titles are fetched and no candidate stays open ([ADR 0279](../adr/0279-titles-before-a-released-film-is-judged-absent.md)); the addressed Catalog Enrichment pick fetches those titles right after core. A Film added to the Watchlist in the last 72 hours stays addressed for core, titles and credits after its receipt has settled ([ADR 0286](../adr/0286-a-recent-watchlist-add-is-addressed-for-titles-and-credits.md)). The terminal write re-checks that same showing proof and the exact core read-set. An empty lookup never proves absence of a released Film before its titles are fetched. Before it classifies a wake, `ensureWatchlistDiscovery` runs `advanceHandoff`: it marks the next handoff row done and advances the watermark one version at a time, only for a closed slot with every change receipted, without the Discovery fence and without reopening the slot. The diagram above is unchanged: no new actor or edge, all steps run inside the existing chunk and wake read.

The diagram shows the fast tick only; the hourly tick above is unchanged and may overlap with it. Overlap, a repeated cron and a durable wake create no second owner: the successor id is deterministic and the record write is an expected-etag CAS, both unchanged. An idle tick is one record read, one published-pointer read (plus one platform status call while an instance is alive) and no write.

**Historical: pre-AIR-308 projector.** Before ADR 0155 the same tick also called the projector. When the tick granted a projector window, a scheduled reconcile that was refused as `projector_window` waited for that window's one expiry in the same invocation (at most three attempts) and then created a due successor. With the flag unset, the projector performed no R2 reads or D1 writes. With `dry`, it read the source and change keys and never wrote. With `on` and the Film/Person marker below `open`, it wrote changed Films and Persons in existing fenced batches. At `open` those canonical writes were refused as compare-only; the fenced adapters own them. At schema v5, `film_sync_state` used that same writer: sync clocks for an already-changing Film shared its batch, while a clock-only change used its own fenced batch. That schema is applied. At schema v6, the same clocks were written, and when the metadata cache marker is `d1` the metadata records came from D1. Schema v7 and v8 kept those clocks and cache reads; the projector wrote neither the prediction nor the published EPG domain. A partial prediction domain, or a complete one without a valid marker, failed the run before a write. None of the prediction tables on a later contract does not: prediction stays on the objects. `PREDICTION_DB_REQUIRED=on` makes a missing `DB` binding, or a bound database without `schema_contract`, fail the same way. The variable is not a new cron and not a new operational flag. The projector did not write R2 or the cache. A code deploy does not apply migration `0006` or `0007`. Production has applied `0006` and that marker is `d1` ([ADR 0073](../adr/0073-metadata-cache-d1-authority.md), [cutover](../evidence/d1-migration/air-313-metadata-cache-cutover-2026-11-01.md)). Production applied `0007` and activated the prediction marker on 3 November 2026 ([ADR 0078](../adr/0078-d1-authoritative-prediction-domain.md)).

What follows is the recorded contract of the drift monitor ([Scheduled Tasks reference](../reference/scheduled-tasks.md#read-only-drift-monitor)); read its live state, and that of the Task it audits, from the registry. The drift monitor is a read-only automation in the same ChatGPT registry, enabled daily at 18:15 Europe/Madrid (DTSTART 2026-10-31). It reads only the live hourly Predictions Task entry (and, until AIR-406 is applied to the live Task, the retired Daily EPG entry as well) and the maintained GitHub contract, and reports confirmed drift or failed execution. It neither reads Worker/MCP status nor watches Ratings. The independent Cloudflare-native monitor owns EPG, Discovery, Ratings and Predictions progress and alerts ([monitor runbook](../runbooks/monitoring.md)). The drift audit shares the scheduler with the producers, so no notification does not prove availability.

A scheduled trigger does not imply successful completion. `already_running`, `busy`, lease ownership, deferred backoff and a previous run's retries that could not yet be written (`prediction_retry_heal_pending`) may prevent new work. No writer of a stored prediction queue remains; the runner lease and its epoch fence prediction writes. Discovery runs **one chunk per durable Workflow step** (no HTTP request runs a chunk since AIR-325); it does not recursively self-fetch through an Access bypass or an internal continuation service. The [MCP security boundary](authentication-and-mcp.md) verifies signed identity and restricts tool arguments.

### Projector exclusive window ([ADR 0103](../adr/0103-projector-exclusive-window.md); `D1_ENRICHMENT_WINDOW` read `on` on 10 November 2026)

**Live (ADR 0155).** The hourly cron does not acquire `projector_window`. `D1_ENRICHMENT_WINDOW` starts no production run. Since AIR-1064 ([ADR 0289](../adr/0289-retire-the-exclusive-projector-window-fences.md)) no code reads the row.

**Historical: pre-AIR-308 projector.** The following paragraphs describe how a projector run acquired the window. They are not the current cron.

The projector's strict generation pin cannot pass while Discovery writes about seventeen times a minute, so a `D1_ENRICHMENT_WRITE=on` run may first take an exclusive window, behind `D1_ENRICHMENT_WINDOW` (off by default, [flag contract](../reference/feature-flags.md)) and the table `projector_window` of migration `0018` (applied to production on 2026-11-08, one `idle` row). The run asks for the single row; from then on every Discovery lease acquisition (a chunk, a seal, a publish handoff, an owner correction) is refused with the typed busy `projector_window` and its absolute deadline, and the in-flight chunk is not interrupted. When the lease row is free (and no ledger transfer is loading), one D1 batch gives it to the projector and marks the row `held`; the three generation writers that do not need the lease are refused by their own statement while it is held. The run then reads, diffs and writes under the unchanged generation pin, projector lease and batch fences, each batch also asserting that the run still owns an unexpired `held` row, and releases both rows at the end. One absolute deadline (a proposal of 300 s, with at least a minimum run time left at the grant) covers the request and the hold, is never extended, and an expired row is idle for every reader, so a crashed run frees Discovery by itself. The hourly cron, the Scheduled Tasks, the Ratings executor and the monitor do not read the row. An EPG publication that meets the window is answered with a structured `busy` until the deadline and is not failed; the external daily Task contract waits only for a `lease_held` seal busy within about 93 s, so that contract is the activation blocker named in the ADR. Nothing here is activated. The Discovery Workflow treats a refused state write as a soft wait: every caller (progress, wait, busy, start, rollover, final stop, recovery arming and its successor) turns the typed refusal into a value, sleeps to the window's one expiry, re-saves the record afterwards and charges neither the stall nor the recovery budget. A checkpoint (progress, final stop, recovery arming) counts as done only when it is confirmed persisted by the owner: a window refusal is retried after its expiry (at most 24 times, each a bounded sleep), a lost compare-and-swap up to three times, and the step cap bounds both. Exhausted retries are never reported as saved and never as lost ownership; the instance ends in an explicit `deferred` state (`window_checkpoint_unsaved`, `window_stop_unsaved`, `window_recovery_unarmed`, or the `*_write_conflict` forms), the record still names that instance, and the hourly reconcile recovers it. The coordination API itself refuses a window longer than 300 s, a zero or non-integer run time and a malformed clock before any statement runs, and the table repeats the bound as a CHECK.

**Marker fence on every batch ([ADR 0116](../adr/0116-projector-marker-and-generation-fence-on-every-batch.md)).** Every `on` run reads the `film_person_authority` marker first (not `r2`/`prepared`: deferred `authority_unavailable`), and every per-entity and grouped write batch asserts mode, `cutover='open'` and generation inside the batch, so a marker move fails the batch whole (`authority_moved`).

### EPG-priority Discovery pause ([ADR 0135](../adr/0135-epg-priority-discovery-pause.md), Accepted and live since 14 Nov 2026; release point moved by [ADR 0175](../adr/0175-epg-priority-holds-until-run-complete.md), Accepted, code by AIR-539)

The pause is live (migration `0022` applied). ADR 0175 changes **when it lifts**: not in the pointer batch but after the run is durably `stage=complete`, certified by one fenced D1 batch. Migration `0026` (two certificate columns) was applied to production on 19 Nov 2026 under a separate owner GO, so that behaviour is active; before it, with the columns absent, every statement was the ADR 0135 behaviour and the pause lifted at the pointer. Its natural-run acceptance is not yet recorded. The diagram shows the ADR 0175 behaviour: new Discovery admission closes at 16:55 Europe/Madrid by a predicate on the lease write, with no business TTL and no cron at that minute. `sealArchive` moves the Discovery pin first and does not lift the pause. `publishGeneration` later switches the pointer and writes `published_epg_authority.madrid_run_key` from `sync.json.runKey`, frozen when that sync run started. A later Workflow that resumes the seal does not relabel the day with its own `runKey`. The day is not `published_at` and not the live orchestration control. An in-flight chunk may finish. EPG does not run Discovery; it may wait, without a failure count, while a Discovery lease is live.  GitHub's own SVG of this figure is a reviewer's check of the blob; a headless session does not run GitHub's Mermaid enricher.

```mermaid
sequenceDiagram
    participant Disc as Discovery admission
    participant D1 as D1
    participant EPG as EPG publication
    Note over Disc,EPG: Pause live. ADR 0175 release point active since 0026 (19 Nov 2026). No business TTL. No 16:55 cron.
    Disc->>D1: New acquire after 16:55, pointer unchanged
    D1-->>Disc: Lease unchanged. epg_priority, no failure
    Note over D1: Second statement sets paused while the predicate holds
    Note over Disc: In-flight renew skips the predicate
    EPG->>D1: Acquire while a holder is live
    D1-->>EPG: lease_held, no failure
    Note over EPG: Holder finishes or the 90 s lease expires
    EPG->>D1: Acquire, exempt from the pause
    Note over D1: sealArchive moves the pin. Pointer stays previous.
    EPG->>D1: publishGeneration moves the pointer and resets the certificate. The pause stays closed.
    Disc->>D1: Previous programme id acquire
    D1-->>Disc: stale_generation, no lease
    Disc->>D1: Published programme id acquire
    D1-->>Disc: epg_priority, awaiting_complete
    Note over EPG: finalize, queue attempted, then one completion batch
    EPG->>D1: Complete and certify batch: mode revision and step lease fence, checkpoint complete, CAS on run and day, pause clear
    Disc->>D1: Published programme id acquire
    D1-->>Disc: admitted
    Note over EPG,D1: Hourly ensure certifies a complete but uncertified run. No Workflow, no control or sync.json write.
```

**Current (D1-authoritative since 21 Nov 2026, [ADR 0185](../adr/0185-epg-checkpoint-d1-authority.md), [ADR 0199](../adr/0199-retire-the-epg-checkpoint-r2-arm.md)):** the run checkpoint is in D1 and its marker is `d1`, so the two steps "sync.json stage complete in R2" and "Certify batch" in the diagram above are one fenced batch (the certificate stays conditional and non-aborting), and the crash window between them no longer exists for runs completed in this mode. The single-call completion route uses the same operation and attempts the queue refresh before it. The diagram above draws that single batch; the hourly repair `certifyComplete` stays for a certificate that did not match.

### Seal in a successor instance ([ADR 0144](../adr/0144-epg-seal-successor-workflow-instance.md), implemented by AIR-484; production acceptance awaits a natural run)

**State:** the diagram is implemented in `src/epg-orchestration.js`; it has not yet run in production. The successor is the next series id (a terminal Workflow id cannot be created again) and is **not** claimed to get a fresh isolate. After ADR 0145 the producing instance stores `epg/seal/<runId>/publication.json` (no catalog) with `run.seal.layout: 2` and `publicationEtag` beside the ledger `etag`, then saves `sync.json` at `stage: seal`. A leftover `payload.json` run is finished by the legacy reader. A pending claim, even of a previous Madrid day, takes priority over today's start.

```mermaid
sequenceDiagram
    participant P as Producing instance
    participant R2 as R2 publication.json
    participant C as D1 control document
    participant S as Successor instance
    participant H as Hourly ensure
    P->>R2: Store publication.json (the D1 checkpoint is saved at stage seal)
    P->>C: CAS claim, next series, no failure recorded
    P->>S: create() with the next series id
    Note over P: Ends normally. Takes no more step leases.
    S->>C: Admit against claim and mode revision
    S->>R2: Read publication.json as today
    S->>C: Seal phases ledger then publish, no catalog phase
    Note over H,S: Claim pending while sync.json still says seal
    H->>C: Read claim and successor status
    Note left of H: Absent or unknown, create the same id or attach
    Note left of H: Alive, wait
    H->>C: Errored or terminated, CAS to a new recovery series
    Note left of H: Complete while still seal, fail closed
```

### EPG recovery on the 15-minute tick (AIR-1307)

For a control record of today's Madrid date that is not finished or quarantined, the tick enters the same `ensureWorkflow` as the hourly `ensure`, in a narrow recovery mode:

- A recorded instance (`starting`, `running`, `waiting`) is acted on only when the platform answers `errored`, `terminated` or `absent`. A live, `complete` or unreadable status writes nothing and spends no budget; it stays with the hourly `ensure`.
- A `stopped` record is taken only for `instance_errored`, `instance_terminated` or `create_uncertain`, and only after its cooldown. A terminal instance is counted on one tick and its successor is created on the next one.
- `absent` is no proof of absence: any failed status read can give it. The tick therefore calls the idempotent create of the **same** id before any write. An existing id, or an unconfirmed create, writes and charges nothing. Only a create that succeeds shows the instance was missing: for `running` or `waiting` it is then counted once; a `starting` or `stopped` record (a hand-off still on its way, or a create that never landed) is not charged.

Cooldown, attempt caps, quarantine and the owner's pause are those of the hourly path. A terminal instance is still charged once, but attempts can now follow each other every 15 minutes (or after the cooldown, if longer) instead of hourly, so a repeatedly dying instance reaches `budget_exhausted` sooner. A run of an earlier Madrid day, including an unfinished seal, stays with the hourly tick, and nothing changes between Madrid midnight and 17:00.

Added D1 reads: none. The tick already read the control record once when the run was due; a healthy or finished day still costs that one read, plus the unchanged pause read. The further reads of `ensureWorkflow` happen only when a recovery is attempted. An instance status read is a Workflow call, not a D1 read.

## Display count summary step

The hourly tick runs `refreshDisplayCounts` after the rest of the hourly work has settled and before the Notification Center step ([ADR 0315](../adr/0315-display-counts-come-from-one-stored-summary.md)). D1 refuses statements with `overloaded: too many resources consumed within a 10 second window`, so the step first waits 15 seconds, leaving the window of the census behind it (AIR-1315); the Notification Center step follows that much later. The owner's pause does not hold it. While `display_count_summary` is absent it only probes for the table. Otherwise it counts with the footer's own `part=index` computation and replaces the `catalogue` row; if any source is unread or the computation fails, it is made once more after 30 seconds (AIR-1315), and if that fails too the previous row and its time stay. Each run logs `display_counts`. The maximum age is 60 minutes, the hourly tick itself; there is no owner setting for it yet.

The `queue` group is the census of the same tick (`refreshQueueCounts`). It succeeds at most once a tick. It runs after the Discovery reconcile and the EPG ensure have settled (at most three minutes of waiting, then it runs anyway) and a further 15 seconds for the same D1 window (AIR-1315), and is stored as the `queue` row. The Monitor reads no census; it reads the predictions row and writes its state only after the step has finished, so the two do not load D1 together. It judges predictions from the footer's row ([ADR 0182](../adr/0182-prediction-progress-policy-shared-by-footer-and-monitor.md), amendment of 2026-12-27). A failed write keeps the previous row. While the table is absent, or on the legacy Predictions route, the step computes nothing and waits for nothing. The `catalogue` step still follows the whole hourly work, so it does not run beside the census. An overloaded D1 (`overloaded`, `too many requests`, `queued for too long`) gets one more attempt per tick after 30 seconds. A refused route read before the census (`route_unreadable`, which carries no cause) is repeated the same way. A failed census is repeated only if the repeat starts within the tick's own census bound (the 45-second head plus the three-minute wait, counted from the scheduled time). A failed write repeats the write alone. Any other error is not retried. The pause, the cron and the flags are unchanged. Log lines: `display_counts` (`group: "queue"`; `retry: true` marks a failure that will be attempted again) and `prediction_census` with `caller: "summary"`.

So that D1 can serve that census, in UTC minutes 08:00–11:59 of every hour the Film drain holds its canonical writes, the Person drain starts no unit and the TMDB detail backfill skips its firing ([census window](../reference/domain/catalog-enrichment.md#contention-with-epg-publication), temporary under the [ADR 0219 amendment](../adr/0219-discovery-film-enrichment-and-refresh.md#amendment-of-2026-12-27-a-temporary-census-window)).

## The separate ratings pipeline

**EPG executor (AIR-348, active).** [ADR 0100](../adr/0100-epg-cloudflare-workflow-executor.md) (Accepted) adds a Cloudflare EPG Workflow that drives the existing `/api/sync/*` steps in-process after an owner-approved three-step switch (`external`, `switching`, `cloudflare`; epoch fence asserted inside the D1 pointer batch). The switch is done: `epg_status` read `mode=cloudflare`, epoch 1, and the first natural run was accepted on 8 November 2026 ([evidence](../evidence/orchestration/epg-first-natural-run-air-348-2026-11-08.md)); the Daily Task is disabled. The diagram below shows the retired Daily Task. It is historical, not a rollback flow. The hourly cron calls `EpgOrchestration.ensure`, the Discovery reconcile and the monitor. The enrichment projector is removed. The Ratings `ensure` of that tick is retired. The cron expression is `8 * * * *` since the AIR-993 change (`0 * * * *` from AIR-348, `37 * * * *` before). The Ratings Cloudflare executor shares the 17:00 Europe/Madrid logical due time ([ADR 0101](../adr/0101-ratings-logical-due-time-1700.md), which supersedes the 17:30 of ADR 0090 in that one respect); the diagram below shows the legacy Ratings Task and is unchanged.

[ADR 0060](../adr/0060-independent-letterboxd-ratings-pipeline.md) moved Letterboxd ratings out of the EPG commit. [ADR 0074](../adr/0074-retire-ratings-pipeline-switch.md) (Accepted 2026-11-01) makes that the only path: the Worker does not read `RATINGS_PIPELINE`. On supported storage (the removal queue at schema version 2 and the Diary cursor in its merge form, [ADR 0161](../adr/0161-retire-ratings-storage-migration.md)) the commit only enqueues removed films, and the Ratings phase runs inside the Letterboxd Sync Workflow. The tools `ratings_sync_start` and `ratings_sync_step` and their POST routes no longer exist (unknown tools and a plain `404`); the sequence and state diagrams of this section show that retired external Ratings Task path and are kept as history of the run record's states. On any other stored state the commit publishes and does not read Diary, look up films or enqueue; that failure is not drawn here. A live read-only check on 2026-10-31 found the storage migrated, the binding `separate` and the Ratings Task enabled. The registry-only drift audit does not read Ratings status; the Cloudflare-native production monitor observes durable Ratings progress. Neither monitor invokes ratings writers. The one-time owner tool that converted the storage to version 2 no longer exists in the Worker; the commit never called it. The expected recurrence of the Ratings Task, after the owner-approved registry change on 2026-10-31, is daily at 17:30 Europe/Madrid with flexible timing and DTSTART 2026-11-01. A scheduled start is not refused for following the previous one ([ADR 0069](../adr/0069-no-scheduled-ratings-start-gap.md), Accepted). `busy` and `isolated` still end the invocation. The six-hour pause after a Letterboxd 403 or 429 on the removal queue stays. While a rated legacy entry still needs event references, a removal step first lists one page of existing removal events and links the exact film id, then settles stored ratings ([ADR 0071](../adr/0071-legacy-removal-event-link.md), Accepted 2026-10-31). A step with nothing left to link does not list. This page does not change a flag or a task, and it does not start that scan. Contracts: [ratings reference](../reference/integrations/letterboxd-ratings.md#separate-ratings-pipeline), [MCP reference](../reference/api/mcp.md), [Scheduled Tasks](../reference/scheduled-tasks.md#ratings-task); operation: [runbook](../runbooks/letterboxd-diary-history.md#separate-ratings-pipeline).

```mermaid
sequenceDiagram
    actor Daily as Daily EPG Task
    actor Ratings as Ratings Task (17:30, enabled)
    Note over Daily,Ratings: Permanent separate mode on supported storage. Unsupported storage is not drawn here
    participant MCP as Worker MCP
    participant Run as Run record in D1
    participant LB as Letterboxd
    participant D1 as D1 mutable ratings
    participant R2 as Event log in R2
    Note over MCP,D1: Marker d1/open. History, facts, cursor, queue and the run record are D1. Events stay in R2.
    Daily->>MCP: epg_sync_step(runId)
    MCP->>R2: Watchlist removal event
    MCP->>D1: One queue reference for that event
    Note over Daily,R2: The commit reads no Diary and runs no lookup
    Ratings->>MCP: ratings_sync_start(scheduled)
    MCP->>Run: Create run, or answer busy or isolated
    loop While nextAction is continue
        Ratings->>MCP: ratings_sync_step(runId)
        MCP->>Run: Lease the run document
        alt Diary phase
            MCP->>LB: Diary profile feed, once
            MCP->>D1: History, facts, then cursor merge, forward only
            MCP->>D1: Queue entry the Diary rated becomes rated
        else Removal phase
            opt Rated legacy entry still needs its event scan
                MCP->>R2: One page of events/items, exact film id only
                MCP->>D1: Store that event key on the queue entry
            end
            MCP->>R2: Stored rating onto the referenced event key, items or pub
            MCP->>D1: Mark the queue reference resolved after the event shows it
            MCP->>LB: At most 5 member pages, claim on the queue first
            MCP->>D1: Outcome only under its own claim, then the fact
            MCP->>R2: That confirmed rating onto the removal event
        end
        MCP->>Run: Run counter, end the step
        MCP-->>Ratings: continue, wait or stop
    end
    Note over Ratings,Run: A stale run is closed unknown, never resumed
```

```mermaid
stateDiagram-v2
    [*] --> Diary: ratings_sync_start
    Diary --> Diary: the same page again, when it was not read
    Diary --> Removal: RSS feed read
    Diary --> Removal: RSS read blocked, rate-limited or failed
    Removal --> Removal: one legacy-link page while needed, then settle, then up to 5 lookups
    Removal --> Finished: queue done or paused, diary recent window
    Removal --> Error: queue done or paused, diary blocked, rate-limited or failed
    Diary --> Unknown: step lease expired or idle 30 min
    Removal --> Unknown: step lease expired or idle 30 min
    Unknown --> Isolated: second interruption at same phase and checkpoint
    Finished --> [*]
    Error --> [*]
    Unknown --> [*]
    Isolated --> [*]: owner-approved manual start with clearIsolation
```

The run record is one D1 document. It admits one running run and one active step, and the lease is that document. Diary history, the diary cursor, facts and the removal queue are separate D1 documents. A compare-and-swap of one document is one fenced batch: the batch advances `ratings_domain_authority.generation`. A stale etag leaves the batch uncommitted. Those documents do not fall back to R2. Removal events stay in the R2 event log. There is no transaction across D1 and R2, so a settle writes the event by compare-and-swap and only then marks the queue reference resolved. A kill between the two repeats the event write. The cursor join only moves forward. Its last-attempt diagnostics are a deterministic last-writer-wins record that never plans a read. The queue accepts an outcome only under the step's own claim. History and facts take an idempotent merge, so a late write can add a newer observation and does not move an existing one backwards. A late event merge can add the rating and does not move the D1 fact. The cursor and the queue are authoritative; the run record's checkpoint is a per-run counter. Each removal event keeps its own reference in the queue, and an unresolved one is never pruned. The diagram shows that open marker. The event log still has no multi-key transaction, so a step that outlived its lease is not fenced out of an event object. A removal step lists one page of `events/items/` only while a rated legacy entry still needs that scan, then writes the ratings of rated entries onto the referenced key, `events/items/` or `events/pub/` (at most 100 references per step, plus the 100 newest indexed watchlist payloads when the publication index is active), then runs the lookups. Payloads stay in R2. GET /api/events merges the index with the legacy list only while that index is active; until migration 0057 is applied the page is the legacy list. With nothing left to link, the list does not run. Deploying this page does not start a ratings run. The ratings run reads only the recent window ([ADR 0067](../adr/0067-diary-recent-window.md)), since [ADR 0275](../adr/0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md) from the public profile RSS feed. That is not a byte copy of the earlier multi-page reader. The queue and the cursor forms are unchanged. The separate pipeline runs only on supported storage, the queue at schema version 2 and the cursor in its merge form, and the status reports that as `storage`; on any other stored state the commit fails closed. Nothing in the Worker converts the storage ([ADR 0161](../adr/0161-retire-ratings-storage-migration.md)). A stale run is closed by the next start or step, never by the status read. Ownership, contracts, races and rollback are in the ADR. The diagram is the production mode as of the 2026-10-31 live read (storage migrated, Ratings Task enabled). The Worker does not read `RATINGS_PIPELINE`, `LETTERBOXD_DIARY_HISTORY` ([ADR 0075](../adr/0075-retire-letterboxd-diary-history-switch.md), Accepted 2026-11-01) or `REMOVAL_RATING_LOOKUP` ([ADR 0077](../adr/0077-retire-removal-rating-lookup-switch.md), Proposed). The up-to-five lookups on the Removal loop are that permanent fallback: a film the Diary already rated, or absent from the current Diary page with a confirmed stored fact, is not requested, including after a new reference reopens its queue entry, and a paused queue is not requested. A film that page lists without a rating is still looked up. A null or absent rating is not watched. A step probes at most five stored ratings and does not request a film it has not probed. The state-diagram arrows are unchanged. The sequence diagram draws the open marker ([ADR 0084](../adr/0084-d1-authoritative-ratings.md), Accepted). History, facts, the cursor, the removal queue and the run record go to the D1 participant. Event payloads stay in R2. The historical scan in the diagram lists `events/items/` only. A reference already stored as `events/pub/<id>.json` is settled on that key. When the publication index is present, `GET /api/events` merges it; until migration 0057 is applied the page stays the legacy list. While `0010` is absent, or the marker is `r2`, those documents stay in R2; that state is not drawn. `0010` is applied and the marker is `d1` / `open`. Activation left generation 1 ([activation record](../evidence/d1-migration/air-318-ratings-activate-2026-11-04.md)). A manual MCP run at 08:28 UTC left generation 12 ([manual run](../evidence/d1-migration/air-318-ratings-manual-run-2026-11-04.md)) and did not change the 17:30 Europe/Madrid Ratings Task. The owner visually approved an earlier note on 2026-11-04, while these arrows still pointed at R2. This participant change needs a fresh rendered owner visual approval, as does the persistence arrow. A removal does not become a viewing. The Diary read, the removal-lookup budgets, and the fail-closed migration states are unchanged. A migrated run enters Diary. One arrow leaves Diary for Removal when the feed was read. A second leaves Diary for Removal when that request was blocked, rate-limited or failed and the page was not read: the removal phase still runs, and the run ends `error` on the arrow from Removal to Error. There is no off-gate arrow. Neither this diagram nor a deploy changes a task or deletes a leftover binding.

## Historical design snapshot: proposed Cloudflare executors (ADR 0089, 4 Nov 2026)

**Historical (drawn 4 Nov 2026).** Both diagrams below show the then-future implementation of [ADR 0089](../adr/0089-shared-orchestration-reliability-contract.md) (Accepted; both diagrams visually approved by the owner on 2026-11-04). The accepted ADR is unchanged. At the time of that drawing, EPG, Discovery and Ratings were still driven by the external tasks above, the Discovery Workflow was inert, and the cron ran the enrichment projector plus inert ratings `ensure` and Discovery `reconcile`. **Current production (16 Nov 2026 UTC):** EPG and Ratings run as Cloudflare Workflow executors (`mode=cloudflare`); Discovery is executed by the Cloudflare Discovery Workflow; the hourly cron runs EPG `ensure`, Ratings `ensure`, Discovery reconcile and Producer reconcile. It does not run the enrichment projector (ADR 0155). The Daily EPG and Ratings Tasks are retired. Each domain moved to its executor through its own owner-approved switch; the field-level contract is the [orchestration reliability reference](../reference/orchestration-reliability.md).

```mermaid
flowchart TD
    cron["Worker cron: UTC firings,<br/>Madrid logical schedule"]
    subgraph epgDomain["EPG domain"]
        ensureEpg["ensure: reads, at most one create"]
        epgCtl[("D1 control record:<br/>mode, epoch, Madrid date, budget")]
        epgWf["Workflow instance:<br/>one bounded step each"]
        epgAuth[("D1 published generation;<br/>R2 raw XML and mirrors")]
        ensureEpg --> epgCtl --> epgWf -->|write, then checkpoint| epgAuth
    end
    subgraph discDomain["Discovery domain, after its D1 marker is open"]
        ensureDisc["ensure: reads, at most one create"]
        discCtl[("D1 control record:<br/>generation, series, budget")]
        discWf["Workflow instance:<br/>one chunk per step"]
        discAuth[("D1 discovery ledger")]
        ensureDisc --> discCtl --> discWf -->|write, then checkpoint| discAuth
    end
    subgraph ratDomain["Ratings domain"]
        ensureRat["ensure: reads, at most one create"]
        ratCtl[("D1 control record:<br/>Madrid date, budget")]
        ratWf["Workflow instance:<br/>one bounded step each"]
        ratAuth[("D1 ratings documents;<br/>R2 removal events")]
        ensureRat --> ratCtl --> ratWf -->|write, then checkpoint| ratAuth
    end
    status["Read-only status routes:<br/>orchestration read model"]
    monitor["External monitor and alert,<br/>outside ChatGPT"]
    hourly["Worker prediction executor:<br/>not one of these domains"]
    cron --> ensureEpg & ensureDisc & ensureRat
    epgAuth -.->|fast path: queue fenced intent| discCtl
    epgAuth -.->|ensure reconstructs intent from published generation| ensureDisc
    epgAuth & discAuth & ratAuth -.->|read only| status
    status -.-> monitor
```

The three domains share no lease, queue, store or Workflow instance; the only shared element is the clock. Each domain commit to D1 compares the epoch and mode in the same batch; R2 side effects are idempotent and bounded by the lease, and a mode switch is close admission, verified drain, then complete ([reference](../reference/orchestration-reliability.md#mode-switch-and-write-fencing)). Each instance writes its domain data first and then its fenced checkpoint and budget into its own control record, compared against the epoch. Each `ensure` runs no chunk, download or lookup. It reads its own control record and creates or attaches at most one instance with an id derived from the run key, so a duplicate firing attaches to the same instance. EPG publication may queue Discovery's fenced intent as a fast path, not in one transaction with the pointer switch; `ensure Discovery` reconstructs the intent from the published generation if that write is missing, and EPG never waits for Discovery. The dotted arrows to the status routes are reads only; the read model reads each domain's control record and its authority.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Due: due
    Due --> Running: owner CAS won
    Running --> Due: checkpoint read back, more work
    Running --> Idle: checkpoint read back, run key done
    Running --> Unknown: outcome lost
    Unknown --> Due: write found
    Unknown --> Cooldown: no write
    Running --> Cooldown: transient
    Cooldown --> Due: cooldown over
    Running --> Quarantined: unsafe, or cap reached
    Unknown --> Quarantined: unreadable, or cap reached
    Running --> FailedPermanent: credentials or contract
    FailedPermanent --> Due: precondition holds
    Quarantined --> Due: next run key or owner clear
```

`Due` includes a known future wake (`retryAt`, `Retry-After`, a pause or a lease), which the read model reports as `waiting`. `Unknown` means a timeout, a lost response or a killed step, resolved only by reading back. A duplicate firing while a run is `Due` or `Running` attaches to it. `Quarantined` returns to `Due` on the next run key only after a budget exhaustion; after unsafe evidence only an owner-approved clear does. Only a read-back checkpoint that moved forward resets the consecutive failure count; a create, an HTTP 200 or a lease does not. The executor never forces a step, never resets a lease and never clears its own quarantine. Predictions are outside both diagrams.

## Canonical Film/Person writer routing

The hourly cron does not run the D1 enrichment projector (ADR 0155). After the EPG mirror reconcile, `EpgOrchestration.ensure` also calls `reconcileProducerChain` ([ADR 0141](../adr/0141-producer-workflow-chain-protocol.md)). That call stays dormant unless the Film/Person marker is `d1`/`open` **and** the `PRODUCER_WORKFLOW` binding exists; it never throws into `ensure`. There is no new cron, flag or Scheduled Task. With the marker at `open` (generation 2 as of 16 Nov 2026 UTC) the fenced adapters are the only canonical Film/Person writers. The hourly projector no longer runs; its former compare-only behaviour at `open` is historical, and the Producer Workflow chain is the EPG-origin producer when the binding exists. Natural EPG runs after `open` are recorded in [AIR-551 H5](../evidence/d1-migration/air-551-h5-natural-run-2026-11-22.md) and [AIR-579](../evidence/d1-migration/air-579-post-0036-natural-run-2026-11-24.md). The 16 November flip note did not observe one. A projector batch built before the move carries a fence assertion on the marker generation and fails whole, so the two writers never overlap. No timing of the existing cron changes. The enrichment-projection sequence on this page labels compare-only at `open`; it does not claim a completed Producer Workflow run.

### Producer fast recovery on the existing two-minute tick ([ADR 0238](../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md); identity cadence [ADR 0265](../adr/0265-producer-identity-restart-on-the-two-minute-tick.md))

The existing `1-59/2 * * * *` firing (the fast recovery cron of [ADR 0174](../adr/0174-discovery-only-fast-recovery-cron.md)) now starts `reconcileProducerRecovery` as an **independent promise with its own catch**, next to the unchanged `reconcileDiscoveryRecovery`. There is no new cron, Scheduled Task, flag or durable sleep, and the hourly `reconcileProducerChain` stays the residual fallback for everything the fast path leaves out (initial launch, supersede, relaunch, reopen, authority restarts). A **proof-gated** `fail_closed` stop `producer_identity_unresolved` of the published generation is restarted on this tick once a **systemic-ok** sealed snapshot of the same `(P, g)` holds (readable, membership `sync`, same generation) ([ADR 0226](../adr/0226-proof-gated-restart-of-identity-unresolved-producer-stop.md) proof, [ADR 0265](../adr/0265-producer-identity-restart-on-the-two-minute-tick.md) cadence, [ADR 0266](../adr/0266-producer-identity-quarantine-and-same-generation-repair.md) isolation); remaining local quarantines are not a wait. A **complete** chain of that generation with live `film_identity` rows reopens on this tick (rule 12) when at least one quarantined id now resolves (repair-lite; hourly fallback). The hourly path keeps the same helpers. The fast path takes part only on a **proven new ledger schema**; under an old or invalid schema it does nothing and the hourly rules of today apply. On a proven new schema both actors share one lease boundary (inclusive: expired at lease + margin, the same instant the due function's lease floor opens), read the real clock at the decision and at the CAS (never the nominal fire time or a time taken before the reads), and create the successor with the same revalidated series: after an uncertain create answer the retry is for the same deterministic id and only while the marker is open, the published pair is unchanged, the chain is still pending at that epoch without a claim, and (for an ensure) the lease has not elapsed; an observed claim is no create. The hourly path keeps its bare create under an old or invalid schema. Identity is not due-gated. An idle tick still acquires no snapshot; only an identity-stopped or identity-repair published chain does.

```mermaid
flowchart TD
    tick["Cron 1-59/2: one firing"] --> disc["reconcileDiscoveryRecovery<br/>(unchanged)"]
    tick --> fast["reconcileProducerRecovery<br/>independent promise, own catch"]
    fast --> gate{"Real clock; hold, binding,<br/>Film/Person marker open,<br/>published (P, g), chain by key"}
    gate -->|"any unreadable or closed"| idle["typed non-decision, no write"]
    gate -->|"readable"| ledger{"Ledger schema<br/>proven new?"}
    ledger -->|"no"| idle
    ledger -->|"yes"| rule{"Eligibility rules 1 to 12"}
    rule -->|"stopped fail_closed identity, same g"| ident["proof-gated identity restart<br/>same generation (ADR 0265/0266)"]
    rule -->|"complete with live film_identity"| repair["identity repair reopen<br/>same generation (ADR 0266)"]
    rule -->|"stopped transient or receipt, due"| rec["recoverChain: revision CAS"]
    rule -->|"pending or active, lease expired, due"| take["takeoverChain: revision CAS"]
    rule -->|"pending, lease valid, age at least one tick"| ens["ensure-successor:<br/>revalidate P/g, schema, epoch, id,<br/>no claim, valid lease, then create"]
    rule -->|"live owner, in flight, not due,<br/>authority or other fail-closed classes"| idle
    rec --> create["create deterministic instance,<br/>revalidated before a retry;<br/>an observed claim is no create"]
    take --> create
    ident --> snap["one sealed snapshot of P,g;<br/>caps checked first"]
    snap -->|"unreadable, not-sync, moved g"| idle
    snap -->|"systemic-ok snapshot"| create
    repair --> probe["probe live film_identity"]
    probe -->|"none resolved"| idle
    probe -->|"at least one target"| create
    hourly["Hourly reconcileProducerChain<br/>same due function, same CAS,<br/>same identity proof helper"] --> rule
```

Repair-lite applies `film_facts` and dependent **person** units (ADR 0266 decision 3 as amended by [ADR 0269](../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md)). The live required-child set is `src/canonical-producer-required-children.js` (`EPG_FILM_CREDITS_RETIRED=true`): `film_facts`, `person_mutation`, `person_state`. A missing `film_credits` unit does not block identity settle. Person units stay. Cadence is unchanged. Occupancy resolution is live in C1.

```mermaid
flowchart LR
    repair["repair-lite"] --> facts["film_facts"]
    repair --> pers["person units"]
    repair -.->|not required| cred["retired film_credits"]
```

The streak is accounted **inside the epoch-creating CAS** (restart adds one without credit; credit needs progress of the same generation and pass; a handoff only resets on credit), so no path skips it and `owner_epoch` is a fencing identity, not a budget. Details and the contract: [Canonical Producer chain and recovery](../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) and the [Scheduled Task contract](../reference/scheduled-tasks.md), which is **unchanged** (this path is Worker cron, not a Scheduled Task).

### Owner-started Person search parity pass on the existing two-minute tick (AIR-980)

The same firing also takes at most one portion of a Person search parity pass, but only after an owner `start` call: a fourth independent promise with its own catch, one R2 read when no run exists, paused 15:30 to 17:30 UTC. It writes no index row. Stop conditions: [runbook](../runbooks/person-search-index-backfill.md#self-running-parity-pass-air-980).

```mermaid
flowchart LR
    owner["Owner: start (confirmGo, pins)"] --> state[("R2 autorun.json")]
    tick["Cron 1-59/2: one firing"] --> state
    state -->|"running and lease free"| portion["parity: limit 50, pages 5"]
    portion --> pass[("R2 pass checkpoint")]
    portion --> state
```

### Catalog Enrichment fast recovery on the existing two-minute tick ([ADR 0259](../adr/0259-catalog-enrichment-fast-recovery-on-the-existing-two-minute-tick.md), AIR-814)

The existing `1-59/2 * * * *` firing additionally starts `CatalogEnrichmentRunner.reconcileFast` as a **third independent promise with its own catch**, next to `reconcileDiscoveryRecovery` and `reconcileProducerRecovery`. There is no new cron, Scheduled Task, flag, schema or checkpoint protocol, and the periodic `11-59/15` reconcile (runnable check, outbox delivery, episode sealing) is unchanged and not run more often. An **eligible named-owner record** (`running`, or `parked` whose platform status is terminal) is recovered earlier; a live parked wait, a retired record, an absent or malformed one and an unknown authority keep the existing fallback and its latency. A failed `hold_park` ends the instance without waiting; leftover `started` ticks are not rewritten. Every outcome is typed (`idle`, `held`, `refused`, `recovered`, `uncertain`) and logged as one `catalog_enrichment_fast_tick` line; an outage is `refused`, never a healthy idle.

```mermaid
flowchart TD
    tick["Cron 1-59/2: one firing"] --> disc["Discovery recovery (unchanged)"]
    tick --> prod["Producer recovery (ADR 0238)"]
    tick --> fast["Enrichment reconcileFast<br/>independent promise, own catch"]
    fast --> ctl{"control active?"}
    ctl -->|"no"| held["held"]
    ctl -->|"unreadable"| refused["refused (logged)"]
    ctl -->|"yes"| rec{"run record valid, running or parked,<br/>older than the 120 s grace?"}
    rec -->|"absent, retired,<br/>younger than grace"| held
    rec -->|"malformed or unreadable"| refused
    rec -->|"yes"| lease{"drainer lease known<br/>absent or expired?"}
    lease -->|"live"| held
    lease -->|"unreadable or malformed"| refused
    lease -->|"yes"| st{"platform status of record.instance"}
    st -->|"terminal (complete, errored, terminated)"| cas["one conditional statement: exact record text,<br/>no live lease, control active at the generation;<br/>claim next seq, then create"]
    st -->|"live"| held
    st -->|"unknown"| refused
    cas --> gate["new instance: its lease statement asserts<br/>the record names it, else superseded"]
    periodic["Cron 11-59/15: full reconcile<br/>runnable check, outbox, sealing (unchanged)"] --> cas
```

The run record says whom to wake; the drainer lease and the control generation stay the authority to write, so the guarantee is one fenced writer, not one platform instance. Both the recovery claim and the Workflow lease acquisition are single conditional statements (the claim asserts the exact record text, a proven free or expired lease and the active control generation; the lease statement asserts that the record names the caller and the control generation), so neither commit order can overtake the other. Reference: [Catalog Enrichment](../reference/domain/catalog-enrichment.md); runbook: [producer runbook](../runbooks/catalog-enrichment-producer.md).

## Worker prediction executor: continuous work (ADR 0318, disabled)

With `PREDICTION_EXECUTOR` = `on` the executor works while there are Films to predict, as Catalog Enrichment does; with `off` or `shadow` nothing below runs.

`PREDICTION_EXECUTOR_SCOPE` = `watchlist` temporarily bounds that work to the Watchlist ([bound](prediction-pipeline.md#worker-executor-adr-0318-disabled)): once no member is ready, instances start idle and pay for nothing.

```mermaid
flowchart TD
  T[two-minute cron] --> G{on, not paused, under the monthly limit, lease free, no recent abnormal stop}
  G -->|no| X[nothing]
  G -->|yes| I[create instance, one id per 10 minutes]
  I --> P[one portion: batch start of up to 20 Films, compute, submit, complete]
  P -->|Film committed or recorded failed, no stop| N[create successor instance]
  N --> P
  P -->|empty, paused or stopped| X
```

No new state: the runner lease gives single flight, the instance id gives one start per bucket and per predecessor, and the latest run records give the wait after an abnormal stop, on the 1, 5, 15, 60 minute tiers of [ADR 0098](../adr/0098-discovery-workflow-step-failure-recovery.md) by the number of runs in a row that committed nothing: the first interrupted portion (`runner_aborted`, `storage_error`, or an instance that died with its run open) is revived by the next tick; a provider outage (`api_error`, `model_unavailable`) starts at 5 minutes; `quota` waits 60. A run of a standing Scheduled Task (label `task00`–`task45`) is skipped by this: once its lease is gone it holds nothing, and it does not cancel the wait of the executor's own last run. A database step refused for load (`window_limit`, `queued_too_long`, `reset`, a retryable `blocked` answer) is repeated after 2, 10 and 30 seconds; a paid provider call is never repeated by this. On an empty queue the tick still creates one instance per 10 minutes, which calls batch start and gets no Films: no paid call, run record or Event. Each portion is an ordinary batch run, so it has its own Event, and the «Прогнозы» row and the Monitor judge it from the same run records as before; at the monthly limit the row is `waiting` (`prediction_spend_limit`). The external Scheduled Tasks share the lease: they are switched off by their owner when the executor is switched on.

## Timing and authority

The timetable and enabled status belong to the external automation registry. The Worker does not store that recurrence and does not display a next Task time; it keeps its own discovery wait gate apart from registry clocks; see [Scheduled Task timing](../reference/scheduled-tasks.md#timing-nominal-trigger-versus-server-gate). Historical records of successful scheduling are not a live status check; production task changes or manual invocations require separate owner approval. A GitHub deployment does not trigger any of these workflows.

## Ratings executor (retired)

The Cloudflare Workflow that drove the daily Ratings run is retired: the hourly cron does not call `RatingsOrchestration.ensure`, the class `RatingsWorkflow`, its loop and the `RATINGS_WORKFLOW` binding are removed, and no code creates or runs an instance. `src/ratings-orchestration.js` keeps what the Letterboxd Sync still reads: the Ratings mode document and its fence, the drain check, the external-writer gate and the read model used by the monitor and `ratings_sync_status`. The owner mode route can no longer enter `cloudflare` (it answers `legacy_executor_retired`), and the drain check fails closed for a control record in a live phase because no instance can be read any more. There is no rollback to a legacy writer: recovery is forward only ([runbook](../runbooks/letterboxd-sync.md#recovery-forward-only)). The decision record of the former executor is [ADR 0090](../adr/0090-ratings-cloudflare-workflow-executor.md); the sequence and state diagrams of this section are history.

## Discovery Workflow handover ([ADR 0094](../adr/0094-discovery-workflow-invocation-budget.md), Accepted)

A Discovery Workflow instance hands over to a successor at 20 chunks or when the D1 statements it has issued reach 6,000, whichever comes first, so no instance runs into the level at which two instances failed on 6 November 2026. The durable steps, the owner fence and the recovery are those of [ADR 0083](../adr/0083-inert-discovery-workflow.md); no diagram changes.

**Chunk wall budget (AIR-682).** Each Workflow chunk runs under a 300 s wall budget, passed by the Workflow to `advanceDiscovery`; the 40 s default of the paged resolver (AIR-352) applies only to a caller that passes none. The lease TTL (90 s), its renewal at each long phase, the fence on a changed generation and the TMDB, subrequest and checkpoint limits are unchanged. The owner instruction is on [AIR-682](https://trello.com/c/UWYTPEDB), 25 November 2026.

**Replay and binder laps (AIR-1005).** The slot replay and the availability binder share the first quarter of the chunk budget (75 s of 300 s, 10 s of 40 s). The first page of each is bounded only by the chunk's persist deadline, so every chunk that reaches them moves their cursor however slow D1 is. A chunk takes at most 12 pages of each, about half of the 6,000 statements at which the instance hands over. A series does not become `complete` while the lap of the pinned run is open: it continues inside its own 12 chunks, as it does for an unfinished legacy alias lap. Rows that cannot be assigned or attached do not hold it open, a finished lap rests for 30 minutes as before, and no terminal series is re-armed. If the 12 chunks end with a lap open and no candidate left, the series stops as it did before. Fields and limits: [slot replay](../reference/api/enrichment.md).

## Letterboxd archive import Workflow ([ADR 0292](../adr/0292-letterboxd-archive-import-is-one-server-side-job.md), Accepted)

`iptv-letterboxd-import` (`LetterboxdImportWorkflow`) is created only by the owner's POST and by its own successors. It runs one step per chunk, then one step per film to admit with a 3 second `step.sleep` between them, and hands over after 600 D1 statements and requests (the pattern of ADR 0094). The `1-59/2` tick starts a successor for a running job that has not moved for two minutes and whose instance is not alive (at most 60 in a row without a completed step), and resumes a `paused` job once its resume time has passed. While `LETTERBOXD_ARCHIVE_IMPORT` is not `on` the tick reads nothing ([import job](../reference/integrations/letterboxd-export.md#import-job)).

## Controlled Discovery Workflow rollover ([ADR 0164](../adr/0164-controlled-discovery-workflow-rollover.md), Accepted)

An instance keeps the Worker version it was created on until its own handover. The owner can move Discovery onto the deployed version earlier with the owner-only MCP tool `discovery_workflow_rollover` ([runbook](../runbooks/discovery-workflow-rollover.md)). It is never called by the cron, a Workflow schedule or a Scheduled Task. The only ownership change is one compare-and-swap of the executor record, admitted only while the owner sleeps durably; the old instance then fails its own owner gate when it wakes. A create that cannot be confirmed is recovered by the hourly reconcile under the same deterministic id.

```mermaid
sequenceDiagram
    autonumber
    participant Owner as Owner via /mcp (Access JWT)
    participant Op as Rollover operator in the Worker
    participant D1 as D1 executor record and gates
    participant CF as Cloudflare Workflows
    participant Old as Old instance (asleep)
    participant New as Successor instance
    participant Cron as Hourly reconcile

    Owner->>Op: dry_run
    Op->>D1: Read authority, pin, record, checkpoint, lease, gates
    Op->>CF: Read owner instance status
    Op-->>Owner: eligible, already_current, unsafe or unknown, with expect pins
    Note over Op,D1: dry_run writes nothing
    Owner->>Op: apply with confirmGo, requestId and the expect pins
    Op->>D1: Same reads again, pins and eligibility re-checked
    alt Not eligible, stale pin, generation moved or refused write
        Op-->>Owner: Refusal, writes 0
    else Eligible
        Op->>D1: Pinned CAS: successor named, starting
        Note over Op,D1: Same statement checks the generation. Report, outbox, receipt carried
        Op->>CF: Create discovery_generation_series+1
        alt Created or already exists
            Op->>D1: Settle running while still starting for that id
        else Create uncertain or failed
            Op->>D1: Settle uncertain with the start recovery due time
            Cron->>D1: When due, read the record
            Cron->>CF: Create the same deterministic id
        end
        Op->>D1: Read back owner, checkpoint revision, recorded version
        Op->>CF: Read back successor status
        Op-->>Owner: Receipt: accepted, version confirmed or pending
        New->>D1: First step records its own Worker version
        Old->>D1: Wakes, owner gate reads another instance
        Old-->>Old: Stops without a write
    end
```

The sequence shows only the operator path. The natural handover, the step-failure recovery and the reconcile are unchanged. The diagram is not evidence that a live apply ran; each production `apply` needs its own owner approval.

## Controlled EPG Workflow rollover ([ADR 0176](../adr/0176-controlled-epg-workflow-rollover.md), Accepted)

A live EPG Workflow instance keeps the Worker version it was created on until it hands over or ends. The owner can move the run onto the deployed version earlier with the owner-only MCP tool `epg_workflow_rollover` ([runbook](../runbooks/epg-workflow-rollover.md)). It is never called by the cron, a Workflow schedule or a Scheduled Task. The only ownership change is one compare-and-set of the control record to the deterministic successor (`series + 1`, same run key, epoch and run id), conditioned on the mode revision and on the step-lease row being unchanged since the read, and admitted only while the owner is provably asleep outside a step.

```mermaid
sequenceDiagram
    autonumber
    participant Owner as Owner via /mcp (Access JWT)
    participant Op as Rollover operator in the Worker
    participant D1 as D1 control, mode and lease rows
    participant CF as Cloudflare Workflows
    participant Old as Old instance (asleep)
    participant New as Successor instance
    participant Cron as Hourly ensure

    Owner->>Op: dry_run
    Op->>D1: Read mode, control, lease, sync.json, published authority
    Op->>CF: Read owner instance status
    Op-->>Owner: eligible, already_current, unsafe or unknown, with expect pins
    Note over Op,D1: dry_run writes nothing
    Owner->>Op: apply with confirmGo, requestId and the expect pins
    Op->>D1: Same reads again, pins and eligibility re-checked
    alt Not eligible, stale pin or lost compare-and-set
        Op-->>Owner: Refusal, writes 0
    else Eligible: durable sleep ahead, no live lease
        Op->>D1: One CAS: successor named, starting, receipt stored
        Note over Op,D1: Same statement checks mode and lease revisions<br/>Run, checkpoint, budget, cooldown and claim carried
        Op->>CF: Create epg_runKey_series+1 (existing id attaches)
        alt Create unproven
            Cron->>D1: Read control, phase starting with the receipt
            Cron->>CF: Create the same id, no budget spent
        end
        Op->>D1: Read back record, run and checkpoint
        Op->>CF: Read back successor status
        Op-->>Owner: Receipt: accepted, version confirmed or pending
        New->>D1: First act records its own Worker version
        Old->>D1: Wakes, admit reads another owner
        Old-->>Old: Stops with not_owner, no write
    end
```

The sequence shows only the operator path. The natural seal hand-off, the orphan-claim recovery and the failure budget are unchanged: a rollover never writes a claim naming the old series, so the old instance cannot recover one. The diagram is not evidence that a live apply ran; each production `apply` needs its own owner approval.

## Discovery Workflow step-failure recovery ([ADR 0098](../adr/0098-discovery-workflow-step-failure-recovery.md), Accepted)

An instance whose step fails after the platform's retries, with a recognised transient failure (the `discovery_unavailable` code or a transient class), arms the existing recovery once, sleeps durably until `recovery.dueAt` (60 s for the first failure, then 5 min, 15 min, 1 h; four, then quarantine) and, after re-checking owner, authority, pinned generation and mode, opens the deterministic successor through `ensureDiscoveryWorkflow`. The hourly cron remains the fallback and covers what this cannot: an instance killed by the platform, a failure of the arming step, and a `stopped` record without a live owner. No trigger, binding or cron changes; no diagram changes.

## Shared upstream cooldown (AIR-604; mode `enforce` since 29 Nov 2026)

One durable cooldown per upstream scope (`tmdb`, `letterboxd`, `wikidata`), read by the Discovery chunks, the Letterboxd Sync phases (Diary page, Watchlist scan, identity checks, removal lookups), metadata sync and EPG localization, and written by the same writer paths on a 429, a Cloudflare challenge or a 403 (`src/upstream-cooldown.js`). It adds no schedule, Workflow or writer. Production mode is `enforce` since 29 Nov 2026 ([AIR-610](../evidence/catalog-enrichment/air-610-enforce-2026-11-29.md)). A fresh install defaults to `off`; `observe` writes without skipping and `enforce` skips, and a skip costs the caller no attempt, failure or quarantine budget. It is not a rate limiter. Each caller's skip path and the fail-safe are in the [contract](../reference/integrations/upstream-cooldown.md); the schema is [migration 0045](../../migrations/0045_upstream_cooldown.sql) (not applied by a deploy). The flow of control between components is unchanged, so no diagram changes. The `off -> observe` change (UC2, [AIR-609](https://trello.com/c/q8XXpWAi), [runbook](../runbooks/upstream-cooldown-observe.md)) and the `observe -> enforce` change (UC3, [AIR-610](https://trello.com/c/zM8ZlmaV), [runbook](../runbooks/upstream-cooldown-enforce.md)) are separate owner production operations through the same operator and add no schedule, Workflow or writer. Each takes effect at the next natural run of each caller. Rollback of either live mode is `off`.

## Catalog Enrichment Producer

**Pick order ([ADR 0280](../adr/0280-films-without-core-are-served-first.md), [ADR 0282](../adr/0282-films-without-core-go-before-all-other-film-work.md), universal mode).** The drain serves Films without a terminal core, live and background, before all other Film work, `core` only, read through a separate bounded stream of due core rows; other work keeps about one unit in eight. The addressed Watchlist obligation stays ahead (a Diary one yields the share). Rules: [priority and fairness](../reference/domain/catalog-enrichment.md#priority-and-fairness).

**Diary Films ([ADR 0281](../adr/0281-diary-films-without-core-are-addressed-like-watchlist.md)).** The addressed obligations also hold the Diary Films without usable core viewed in the last day (bounded, ADR 0281), after all Watchlist ones; no occurrence, acknowledgement or ten-minute breach record exists for them.

The producer is woken by the change that causes its work, not by a timer: triggers on the identity tables write one coalesced row per cause in `enrichment_signal`, and a run consumes them. A run is one call of `drain` (`src/catalog-enrichment-drain.js`): it owns the `projection_run` lease named `catalog_enrichment`, consumes the runnable signals, drains due Films and stops only for a reason (`idle`, `parked`, `handover`, `paused`, `generation_moved`, `lease_held`, `yield`, `error_backoff`). It carries no throughput quota: its budgets are safety budgets on D1 statements, upstream requests, steps and the lease, and a handover or a pause never counts toward the 72-hour transport fallback. It takes not the Discovery lease and writes only canonical Film and Person state behind the Film/Person authority marker. The producer acts only while its control row is `active` (stored state, read live; the first activation, rated scope only, is recorded in the [dated evidence](../evidence/catalog-enrichment/air-607-rated-scope-activation-2026-11-28.md)) and is dormant without it. A Cloudflare Workflow (`CatalogEnrichmentWorkflow`) runs the drainer in steps with a durable run record, a kick that wakes a parked instance, a handover at the statement budget and a reconcile as the safety net. The reconcile cron `11-59/15 * * * *` (minutes 11, 26, 41 and 56 UTC) is declared in `wrangler.jsonc` (AIR-607) and dispatched on the exact expression before any other branch; it reads the control first and returns `not_active` while the control is not `active`, so it was delivered **before** the rated-scope activation (a one-time owner operation; its operator is retired). The Discovery scope (dormant, [AIR-684](https://trello.com/c/G8hayTH6)) adds no Workflow, cron or Scheduled Task: its admission signals come from triggers on `discovery_admission` (a `staged` signal inside a transfer, settled by the transfer's own commit; a `pending` one on the steady path), `upsertAdmissions` and `replaceCatalog` kick the producer after their commit only when work is runnable, and a lost kick is recovered by the same reconcile. Contract: [Catalog Enrichment Producer](../reference/domain/catalog-enrichment.md).

**Instance placement (AIR-816).** A drain step issues its D1 statements sequentially (except the Person units of one credits chunk, [a few at a time](../reference/domain/catalog-enrichment.md), AIR-1194), so its duration follows the round trip from the instance to the D1 primary (WEUR). Every create of a `CatalogEnrichmentWorkflow` instance (kick, reconcile, handover, fast recovery) passes the platform `locationHint` `weur`. The hint is best effort: an instance keeps the place it was given for its whole life, and the invocation colo in Workers analytics is where to check it.

**Person Enrichment executor ([ADR 0290](../adr/0290-person-enrichment-has-its-own-executor.md)).** All Person work runs in the `iptv-person-enrichment-eu` Workflow (jurisdiction `eu`), with its own `person_enrichment` lease, paced by its own sleeps and recreated by the `11-59/15` cron; this drain does none. It stays inert while the `person` scope row is off, and stops under the Catalog Enrichment pause and the owner's pause of people (ADR 0303). See [Catalog Enrichment, Scheduling](../reference/domain/catalog-enrichment.md) for the pick, the recheck re-arm and the AI gate.

## Background fill of countries and characters

The same `1-59/2 * * * *` firing starts `backfillTmdbDetail` ([ADR 0244 amendment](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md#amendment-2026-12-27-production-countries-and-characters-of-a-film)) as one more independent promise. It takes at most 10 queued Films of `film_tmdb_detail`, one TMDB request each. It does nothing before migration 0116, while enrichment is paused or not active, while a Film or Person enrichment run holds its lease, or during an EPG publication window or the [census window](../reference/domain/catalog-enrichment.md#contention-with-epg-publication). A transport outcome ends the firing.

```mermaid
flowchart LR
    tick["Cron 1-59/2: one firing"] --> gate{"queue owed, enrichment idle,<br/>not paused, no publication hold?"}
    gate -- no --> stop["nothing"]
    gate -- yes --> fetch["TMDB movie detail with credits<br/>(at most 10 Films)"]
    fetch --> write["one batch per Film:<br/>countries, characters, observed_at"]
```

## Monitor tick (AIR-349)

The hourly cron also calls `Monitor.run`, which does nothing unless `MONITOR` is `on` (`off` is a permanent emergency gate that also stops the dead-man heartbeat). It reads status records the domains keep, never calls `ensure`, `reconcile` or a resolver, and writes only its own D1 control tables. Recovery stays with the domain executors ([ADR 0089](../adr/0089-shared-orchestration-reliability-contract.md)). See [ADR 0095](../adr/0095-cloudflare-native-production-monitor.md).

### Monitor control state in D1 ([ADR 0272](../adr/0272-monitor-control-state-in-d1-and-silence-when-d1-is-unavailable.md), Accepted; AIR-1017)

The hourly tick keeps only control state in D1 and stays silent when it cannot use it.

```mermaid
flowchart LR
    cron["Hourly cron"] --> tick["Monitor tick"]
    records[("Domain records")] -->|"read only"| tick
    tick <-->|"lease, incidents, clocks"| state[("D1 Monitor tables")]
    tick -->|"after a committed claim"| channel["Alert transport"]
    tick -->|"ping only when all state reads and writes succeeded"| deadman["External dead-man service"]
    state -->|"read only"| readers["Status route and footer"]
    fast["2-minute cron, minutes 11, 23, 35"] -->|"repeat a run that did not complete"| tick
```

**Repeat of a failed run ([ADR 0310](../adr/0310-monitor-repeats-a-failed-hourly-tick-within-the-hour.md), Accepted).** The `1-59/2` cron calls `Monitor.retry`, which reads nothing except at minutes 11, 23 and 35 of the hour. There it reads the control row by primary key: a `heartbeat_at` since this hour's tick (minute 8) with no lease means the run completed. No commit in this hour: the whole run is repeated (nothing of this hour was sent). Committed but settlement or release failed: nothing is evaluated or sent; the run takes the lease, writes `heartbeat_at`, releases and pings. A run that fails after it attempted its commit keeps its lease until it expires (10 minutes, less than the distance between two repeats).

## Owner pause of background work ([ADR 0303](../adr/0303-owner-pause-of-background-work.md), Accepted; code; migration 0110 applied 25 Dec 2026)

Every cron branch, Workflow step boundary and prediction batch start asks `backgroundHeld` first: one read of at most two rows of `background_pause` (the process and `all`).

The owner's run-now ([ADR 0307](../adr/0307-owner-run-now-of-background-processes.md), Accepted) enters the same functions as the schedule, behind a per-process claim. Amendment 1: an owner pause holds the schedule only; the press permits the one Workflow instance it starts or wakes (and that instance's successors) against pauses set before it.

```mermaid
flowchart LR
    owner["Control panel, processes tab"] -->|"owner POST"| table[("D1 background_pause")]
    table --> cron["Cron branches"]
    table --> steps["Workflow step boundaries: sleep while held"]
    table --> starts["Prediction batch start: 409"]
    monitor["Monitor tick and alerts"] --- never["never held"]
```

No table: nothing is held. A failed read holds new starts; a running instance that is not parked goes on under its own retry rules. Owner-started jobs (archive import, Person search index, admin actions) are not held.

## EPG diagnostic canary (retired)

The canary flow (route, Workflow, diagnostic D1 and R2) is gone: [ADR 0159](../adr/0159-detach-epg-diagnostic-runtime.md) detached it and [ADR 0161](../adr/0160-delete-epg-diagnostic-canary-code.md) deleted the code. Its diagram was removed with it; the original design stays in ADR 0121/0124 as history.

## Letterboxd Sync: four daily slots ([ADR 0186](../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md), Accepted; live since 23 Nov 2026)

**Current.** Holdpoints B through F2 were performed ([activation evidence](../evidence/d1-migration/air-571-letterboxd-sync-activation-2026-11-22-23.md)). The mode is `cloudflare`, epoch 1, with no canary hold. Cron `30 * * * *` calls only the Letterboxd `ensure`. The four Madrid slots are 04:30, 10:30, 16:30 and 22:30. `watchlist_authority` is `d1` generation 3. On 30 November 2026 `watchlist_membership_authority` read `sync` generation 1: Letterboxd Sync writes `watchlist_film`. The EPG run reads that D1 snapshot and does not fetch Letterboxd for membership. The diagram below is the staging drawing from before F2. Its `proposed` styling is historical. It is not redrawn.

The later admission continuation inside a slot (AIR-697) is a separate change of the same Workflow. It is not a second schedule and it is not this activation.

```mermaid
flowchart TD
    cron["New cron 30 * * * * UTC<br/>calls only the Letterboxd ensure"]
    claim["ensure: claim the latest due slot by CAS<br/>04:30 10:30 16:30 22:30 Madrid<br/>a missed slot is recorded, never run late"]
    wf["One LetterboxdWorkflow instance per slot"]
    diary["1 Diary and Ratings<br/>ratings outcome"]
    scan["2 Complete Watchlist scan<br/>commit, or no-op, or incomplete<br/>watchlist outcome"]
    recon["3 Removal reconciliation<br/>operational result only"]
    ev["Two create-only Events per run:<br/>ratings and watchlist"]
    snap[("Proposed Watchlist authority<br/>current pointer, snapshot, members")]
    epg["EPG Workflow 17:00<br/>one snapshot read, no Letterboxd call"]
    cron --> claim --> wf --> diary --> scan --> recon
    diary --> ev
    scan --> ev
    scan -->|"one fenced batch"| snap
    snap -->|"read once at run start"| epg
    classDef proposed fill:#fff3de,stroke:#a56c2b,color:#42300e
    class cron,claim,wf,diary,scan,recon,ev,snap proposed
```

The four wall times are never inside the Madrid DST gap or fold, so a day has exactly four slots on every date; the spacing is 5 or 7 real hours across a changeover. A slot is eligible from its due instant until the next slot's due instant, and no retry crosses that boundary. Diary and Watchlist outcomes are independent (a Diary outage does not stop the scan, a Watchlist outage does not unconfirm Ratings). The mode document, epoch fence and three-step switch of [ADR 0090](../adr/0090-ratings-cloudflare-workflow-executor.md) apply, and the Ratings writer is closed, drained and fenced (the legacy start and step entry points included, not only the `external` mode) before the Letterboxd one is opened, so two Diary writers never coexist; the old 17:00 contract is retired only in a later cleanup, and the shared hourly cron stays. Neither the EPG, Discovery nor the EPG-priority pause gates a Letterboxd step, and the Letterboxd cron does not call them.

### Live executor

The binding `LETTERBOXD_WORKFLOW`, the cron `30 * * * *` and the mode row are the live path described above. The pieces:

- **Slots** (`src/domain/letterboxd-slots.js`): four Madrid slots, their keys, due instants, the window to the next slot, the instance id `lbsync_<YYYYMMDD>_<HHMM>_<series>` and the two Event keys `lbsync-<YYYYMMDDTHHMM>-ratings|watchlist`.
- **Control plane** (`src/letterboxd-sync.js`): the owner's three-step mode switch with the epoch fence; `ensure` claiming the latest due slot by primary key and creating one instance, recording a wholly missed slot as `skipped_missed` without an instance; the instance loop through three phase ports with a deadline that never crosses the next slot; the slot close that writes both outbox rows in one batch; delivery by `ensure`, by each run and in slot order; the read model.
- **Phase ports** (assembled by `letterboxdPorts` in the Worker): `ratings` (the Diary part of one ratings-pipeline run) and `reconcile` (the removal part of the same run) over `LetterboxdRatings` (`src/letterboxd-sync-ratings.js`); `watchlist` (`src/letterboxd-sync-watchlist.js`), the complete-scan rule and one call into the Watchlist authority repository through `src/letterboxd-sync-repository.js`. A phase whose port is missing fails closed.
- **Causal effects** (`src/letterboxd-sync-effects.js`): `retention` and `removal_enqueue` (and, only after the owner switches the membership marker to `sync`, the fourth effect `membership` of `src/watchlist-membership.js`, [ADR 0203](../adr/0203-watchlist-membership-letterboxd-single-writer-projection.md), Accepted; the 30 November 2026 readback was `watchlist_membership_authority` `sync` generation 1: it also carries a bounded reconcile step of its handoff ledger after each scan; no new cron or Task). AIR-905 (G5, S5a AIR-826 Done) no longer enqueues `scan_facts` on a new promotion; leftover pending rows still drain first and complete with `facts:retired:<snapshotId>` without writing Personal facts. Effects are applied oldest version first from the durable snapshot and change rows, each idempotent and returning a receipt; a failure holds the drain and the scan. Every authoritative write of an effect, of the admission identity check and of the ratings pipeline step goes through an env fenced by the Letterboxd mode epoch (`ratingsFence.guard` for the Ratings documents and the `letterboxd` producer fence for the canonical writers), so a step whose mode moved mid-flight commits nothing. Removal is membership only: the writers delete no Film, show or rating and infer no watched state. `removal_enqueue` hands the removed films to the Ratings lookup queue with a reference to the slot's own `watchlist` Event, whose key is deterministic (the slot Event key and the Watchlist phase time recorded on the slot), so it can run between the scan and the reconciliation: a removal is reconciled by phase 3 of the same run, before the Event object is stored at the slot close (the queue tolerates that as `event_missing`).
- **Facts before admission (AIR-697), retired at G5 (AIR-905).** S5a (AIR-826) made Watchlist admission LID-first through Film-domain claims, so the Watchlist phase no longer drains `scan_facts` between commit and `admitNew`. Within the phase the order is: apply pending effects of earlier versions, scan, commit the snapshot, then the bounded admission step. Identity after Stage A is open is `diaryLinks` from trusted claims (`own.factKey` is `film.id` when a trusted Letterboxd claim already exists). A new Watchlist lid with no claim yet proceeds to the S5a LID-first page check; the leftover Personal `factKey` skip applies only to Diary. `retention` and `removal_enqueue` keep their place after the Watchlist phase outcome and its time are recorded on the slot (`afterRecorded`); that is not the delivery or storage of the Event itself, which the slot close writes to the outbox, and the removal hand-over references the slot's deterministic Event key. The scan, the snapshot, the Event outcomes, the epoch, generation and operation-key fences and the retry contract are unchanged. The phase result's `facts` field is `null`.
- **Admission continuation (AIR-697).** One admission step resolves at most three ids. After the effects step the Workflow can repeat the same step as durable `step.do` units of the same run (`ports.watchlist.continueAdmission`: the same admission step, then the same bounded membership reconcile). It starts only through `continuationGate`, from the **actual outcome of the step that already ran**: never after an error, a transport stop or an unknown pending total (the shared cooldown may be off or observing, so the next due batch would meet the same upstream at once), and only when that step durably moved rows (`counts.moved`: a resolved or terminal row, or a pending settlement that wrote a retry time or raised the attempt count; a check that was merely attempted, or a settlement that only restates the same due row, is not progress). AIR-905 retired the bounded facts-missing recovery: leftover `facts` on a historical summary does not open the gate. It continues only while a step durably moves rows and rows remain, and ends at the first step that does not, on a transport stop or cooldown, on a failed step, at the slot deadline or at the repository's existing `LIMITS.stepCap`. It never changes an Event outcome, adds no scheduler, flag or Task, and leaves any remaining rows to the next slot by the unchanged retry contract. It exists for the ordinary case of a handful of additions in one sync; a large bulk is not a goal of this mechanism.
- **The slot's admission aggregate (AIR-697).** The slot keeps one aggregate in `watchlist_summary` ([ADR 0207 decision 4b](../adr/0207-letterboxd-admissions-coordinated-in-d1-only.md)): the event counters summed over every admission step (known, possibly partial counts), and the **pending total and the overdue gauges from one final authoritative read of the ledger** after the last step (`admissionStatus`: the same read-only `dueAdmissions` projection, no writer), because a step reads them before it settles its rows. A value that read could not give is unknown (`null`), never a previous one; `readback` says where the values came from (`ledger`, `unreadable`, or `last_step` for an adapter without the final read), `observation` is `complete` or `partial`, `steps` is the number of continuation steps, and `stop` is a typed reason: `drained`, `no_progress`, `transport`, `pending_unknown`, `pending_remaining`, a step's own error code, `step_failed`, `unclassified`, `step_cap` or `deadline`. `drained` is the loop's own exit ("a step saw nothing left") and is kept only when the final read agrees: an unknown final pending total makes it `pending_unknown` and a positive one `pending_remaining`, so an unknown pending total is never `drained`; the other reasons are facts about the loop and are preserved. `observation` is `partial` when the final read failed, a step reported no counts or any gauge or the pending total is unknown. The Event payload is unchanged. The Monitor does not yet surface the stop reason.
- **Admission** (`src/letterboxd-sync-admission.js`): at most three due ledger rows per step through the existing same-run identity check; resolved, or still pending with a backoff. A transport stop or a deferral uses no attempt. **[ADR 0264](../adr/0264-lid-first-pending-survives-leave-and-watchlist-add-keeps-personal-enrichment.md) (AIR-974):** leave does not supersede pending; `removal_enqueue` stays O3 Ratings enqueue; historical leave-superseded rows reopen as `pending` on the step, bounded under the pending cap. ADR 0252: no attempt count, age or receipt exhaustion ends a row (only an owner dismissal is terminal); past the former cap the row keeps its attempts, stays pending and waits at the last backoff tier, and a row pending longer than 14 days is only reported (`overdue`). A pass over the due rows that moves nothing (restatements, not-now) does not close the step while other due rows remain: the step offers up to four passes of three rows (the rows already offered are excluded), stops on movement, on a transport stop, on an error (kept, never read as `no_progress`) or when the invocation budget reserve is reached (`stopped: budget`), and invents no movement. Legacy terminals of ids still on the Watchlist are reopened lazily, one per step, by a fenced write; the unknown class is reconciled once at the last tier.
- **No pipeline Event.** A ratings-pipeline run started by a slot carries the slot key and writes no `ratings` Event of its own; the slot outbox is the only source, so there is no duplicate. Such a run reads no EPG state. Every pipeline write rides in a batch with the Letterboxd mode-epoch guard.
- **Handover proof.** The mode switch refuses `cloudflare` unless `letterboxdHandover` reads live evidence: the Ratings executor is closed and drained, the legacy Ratings start and step gate (`externalGate`) answers fenced (it does, while the Letterboxd mode is `switching`), the Watchlist authority is an open `d1`, and all three phase ports exist. It also requires Personal Stage C open: the facts the proof rests on come only from that state (`readHandoverStatus` in `src/personal-consumer-exits.js`: the Watchlist marker, the Ratings domain authority and the I5b executor, orchestration and current-run revisions), they are read before and after the proof and must be identical, and the same pins are asserted in the batch that writes the mode row; without an open Stage C there is no evidence and the switch is refused (AIR-1039). There is no HTTP route for the switch yet; its operation belongs to the cutover plan.
- **Status and monitor.** `status().letterboxdSync` and a `letterboxd` monitor stream carry the slot read model while the executor is `switching` or `cloudflare`, with a signal per source (a failed Diary and a failed or incomplete Watchlist alert separately; a rate limit is recorded as delayed and never alerts); with no mode row both are absent, so today's status and monitor are unchanged.
- **Legacy writer fence.** While the Letterboxd mode is `switching` or `cloudflare`, `RatingsOrchestration.externalGate` refuses `start` and `step` (`external_writer_fenced`), an old instance's `admit` is refused, so the two Diary writers can never both be admitted. Setting the Ratings mode to `external` alone is not that fence.

A recorded instance that the binding reports as `instance.not_found` is recovered by creating the same id again, never a new series, and the drain and canary gates do not treat it as absent ([reading a missing Workflow instance](../reference/orchestration-reliability.md#reading-a-missing-workflow-instance-air-1147); the same rule covers the EPG and Discovery recovery).

Operating the slots is described in the [Letterboxd Sync runbook](../runbooks/letterboxd-sync.md); the numeric budgets are in the [orchestration reliability reference](../reference/orchestration-reliability.md#letterboxd-sync-slots).

## Target derivation of work (Accepted target, [ADR 0237](../adr/0237-d1-native-target-architecture.md); not current behavior)

The orchestration above is unchanged. In the accepted target a producer derives which Films need which process (metadata, credits, poster, availability matching, prediction, refresh) from authoritative facts, so every admitted Film is covered. Origin, Watchlist membership and availability set priority and never permanent eligibility. Only control state is persisted: leases, retries, cooldowns, in-flight operations, receipts and idempotency keys. An enrichment cohort is a rollout stage with an exit condition, not a permanent boundary.

```mermaid
flowchart TD
    facts[("Authoritative facts: Film, metadata, membership,<br/>availability, personal facts, predictions")]
    derive["Derive eligibility, readiness, freshness"]
    priority["Priority from origin, membership, availability"]
    select["Bounded indexed selection of Films"]
    producer["Producer pass with per-Film isolation"]
    control[("Persisted control state only: lease, retry, cooldown, receipt;<br/>any projection justified and owned")]
    facts --> derive --> select --> producer
    priority --> select
    producer --> control
    control -.-> select
    classDef future fill:#fff3de,stroke:#a56c2b,color:#42300e
    class derive,priority future
```

## Accepted target: wake and catch-up for universal Film enrichment ([ADR 0244](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), Accepted; not current behavior)

The post-commit wake classifier would gain a Film-insert token and a Watchlist-membership token; the 15-minute reconcile cron stays a safety net and is not the AIR-697 proof. A one-row catch-up control state (cursor, residual, closed_at) seeds existing Films and is retired at its exit. No new scheduler, inbox or Scheduled Task is introduced.

**AIR-811 (D5a) status.** The catch-up pages and `seedAhead` run inside the existing Catalog Enrichment drain loop (budget-gated, guarded, never blocking ordinary work); they add no scheduler, inbox or Scheduled Task and do nothing while the flag is off or the control row is absent or closed. The wake classifier token for Film inserts is not part of this node.

<a id="predictions-selection-and-queue-writers-accepted-change-not-delivered-adr-0245-accepted"></a>

## Predictions selection and queue writers ([ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), delivered)

Selection is computed at batch start from indexed facts. The hourly ordering writer and the queue writes of the EPG commit tail, `epg_scan`, profile publication and the resolver checkpoint are removed (P12, AIR-892). The runner lease remains; the four hourly Tasks and their labels belong to the retired Task path.

## Accepted, not implemented: Notification Center ([ADR 0291](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md))

One level-triggered step, `reconcileNotifications`, as an independent promise on the existing hourly cron, inert behind a temporary flag. No new cron, Scheduled Task, queue or writer hook.
