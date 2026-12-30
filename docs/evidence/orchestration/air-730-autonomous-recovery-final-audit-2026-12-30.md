# AIR-730: final audit of autonomous recovery of background processes (30 December 2026)

Card: [AIR-730](https://trello.com/c/bLwaXCPW). Read-only research and documentation; no production write, run, retry, lease reset, flag, Task, cron, Access or migration. This is a dated record, not runtime authority. Independent review of this audit is pending.

## Scope, sources and limits

- Code: `origin/main` at `cd0ea88a8`. The deployed Worker version was not separately verified.
- Production, about 17:49 UTC on 30 December: read-only MCP status tools, `SELECT`-only D1 reads, and Worker log queries over the preceding 3 days (at most 200 events per search text). Log counts are lower bounds; an absent event is not proof that it never happened.
- Verdicts: **covered** (a reachable recovery path exists in code), **gap** (a reachable path leaves work idle or unseen without a stated reason), **accepted** (a deliberate constraint of an Accepted ADR or owner decision), **unknown** (not observed or not traced). "Covered" is a code verdict; production behaviour is claimed only where the evidence column says so.

## Result

Two gaps. No permanent autonomous stall was found in the traced paths outside quarantines and pauses that an ADR or the owner chose.

| Id | Gap | Impact | Production evidence |
| --- | --- | --- | --- |
| G1 | One failed pause read holds an hourly-only step for a whole hour | Lost notification passes, collection sweeps, and possibly a producer launch or Letterboxd tick; repeated misses in consecutive hours during D1 overload | Observed |
| G2 | A dead or uncertainly created EPG instance is recovered only by hourly ticks | A one-minute cooldown becomes up to about two hours of idle EPG run | Not observed (code and test only) |

## Audit matrix

| Process | Trigger and owner | Checkpoint / receipt; unknown commit, replay, lease loss | Backoff and actual wake | Terminal, no progress, Retry-After, isolation, pause, escalation | Verdict |
| --- | --- | --- | --- | --- | --- |
| EPG | Publication schedule; hourly `EpgOrchestration.ensure`, 15-minute `startMissed` for an unclaimed day (`src/worker.js` `scheduled`, `src/epg-orchestration.js`); ADR 0100, 0144 | Control record with compare-and-set, `sync.json` stage and seal ledger, step lease; lost create read back with the same instance id; isolate kill charged once as `step_interrupted` | Transient failure inside a live instance sleeps to `cooldownUntil`. Dead instance or `create_uncertain`: next hourly `ensure` records it and stops; a later one creates the successor (`ensureWorkflow`; `tests/epg-orchestration.mjs`, "instance ended with the run unfinished") | ADR 0089 quarantine; Monitor `epg` stream; owner pause `epg` | Covered except **G2** |
| Discovery | EPG publication, hourly `reconcileDiscoveryWorkflow`, two-minute `reconcileDiscoveryRecovery`; ADR 0235, 0250, 0261 | Workflow record with recovery object; chunk checkpoint; holds and fenced refusals do not spend attempts where the blocker can clear | 1, 5, 15, 60 minutes, four attempts, woken by the two-minute tick; a successful chunk resets the count | `recovery_exhausted` quarantine until the next EPG generation: **accepted** (ADR 0235). EPG-priority pause has no TTL: **accepted** (ADR 0135). Monitor `discovery_quarantined`, `discovery_stalled` | Covered |
| Canonical Producer | Hourly `reconcileProducerChain` (only launcher); two-minute `reconcileProducerRecovery`; ADR 0238, 0265, 0266 | Claim, handoff and outcome rows; takeover of a dead owner | 0, 2, 4, 8, 15 minutes for transient and receipt. Initial launch, released relaunch and `authority` class are hourly: **accepted** (ADR 0238) | Identity restarts capped at 5; Monitor `canonical_producer` | Covered. Takeovers by the fast tick seen on 28 to 30 December |
| Catalog Enrichment | Kick/park, 15-minute reconcile, two-minute `reconcileFast`; ADR 0098, 0259 | Unit plans and epochs in D1; dead running or parked owner replaced after grace and lease | Yield and error tiers 1, 5, 15 minutes, hourly; slower pace on `d1_overloaded` | `not_found_stopped`, `needs_attention`, identity disagreement wait for the owner: **accepted**; owner control pause; Monitor `catalog_enrichment` | Covered. 52 `d1_overloaded` Film failures, 0 `catalog_enrichment_defer_failed`; last failure 07:21 UTC on 30 December. AIR-1290 natural acceptance stays open |
| Person Enrichment | Own instance with handover; 15-minute `reconcilePerson` | Typed Person state and lease; dead instance restarted after release or expiry | 1, 2, 4, 8, 15 minutes on overload | Pause `people`; Monitor `person_enrichment`; does not block Film work | Covered. 43 overload failures seen while progress continued |
| Letterboxd Sync | `30 * * * *` `ensure`, four Madrid slots; ADR 0260 | Slot rows; `recoverUnclosed` applies the failure and creates the successor in the same tick; effects retried in-run at 1, 5, 15 minutes | Hourly detection, bounded by the slot window | Missed window closes `interrupted`; quarantine; class cooldowns; upstream coordination is `enforce` with isolation `on`, no active row at capture; Retry-After is preserved. Monitor `letterboxd` | Covered. Recent slots all finished |
| Letterboxd archive import | Two-minute `ensureImport` | `letterboxd_import_job` phase, `resume_after`, instance number | Dead or stale instance restarted; paused job resumes after `resume_after` | `failed` is terminal for the job. No Monitor stream; no active job at capture | Covered; terminal-failure visibility **unknown** (Admin only, not traced further) |
| Predictions | Worker executor (two-minute) or external Scheduled Task; ADR 0318 | Runner lease, per-Film retry rows; 10 attempts holds a Film | Quota 60 minutes; outage or interruption 1, 5, 15, 60 minutes | Footer row drives Monitor `predictions_stopped` after 48 hours | **Accepted** pause: executor flag absent (off) and the owner stopped the external tasks (AIR-1235). Executor recovery in production is **unknown** (AIR-1234). Last run 28 December 18:59 UTC, so the alert was due about 18:59 UTC on 30 December |
| Events publication | Frozen outbox rows, delivered by their writers and ticks | `letterboxd_slot_event` stays `pending` with `next_retry_at`; publisher commits the delivered mark in the same batch | Backoff capped at the fourth cooldown level, no give-up (`deliverEvents`; `LIMITS.eventAttempts` is not used) | Counts are shown, not judged by the Monitor | Covered. No undelivered row in the slot, producer or prediction outboxes at capture |
| Notification Center | Hourly pass; ADR 0291 | `notification_pass` written last; a partial pass is completed by the next; unique reason keys | Next hour | No alert; dashboard turns late after 3 hours (`src/admin/dashboard.js`); pause `notifications`. ADR 0291: a failed pass retries at its next natural run | Covered except **G1**. One failed pass (`d1_overloaded`) recovered the next hour |
| Collections sweep, airing rarity | Hourly | Cursor row; open imports closed again next tick | Next hour | No alert | Covered except **G1** |
| Display counts and queue census | Hourly | Derived values | Next hour (census retry added by PR 2597) | Stale footer for up to an hour: **accepted** | Covered. 45 `failed` and 15 `unread` lines in 3 days; AIR-1295 and AIR-1301 in verification |
| Monitoring | Hourly `Monitor.run`; ADR 0095, 0206, 0310 | State document with outbox claimed by compare-and-set | Retried every tick | Repeats while an issue stays open; silence under a D1 outage relies on the external dead-man (**accepted**, ADR 0272) | Covered. Heartbeat 17:08 UTC, no open issue |

## G1. A failed pause read costs the whole hour

Path: `scheduled` wraps each step in `unlessHeld`; `BackgroundPause.backgroundHeld` (`src/background-pause.js`) reads the pause rows once and, on any error except a missing table, logs `background_pause_unreadable` and returns held. Steps with only the hourly trigger wait for the next hour.

Evidence: 78 such lines in the sample, almost all `d1_overloaded`. Hourly cron: notifications 18 lines, collections 3, producer 1; Letterboxd cron: 1 (timeout). Of 72 hourly notification passes from 27 December 18:00 to 30 December 17:00 UTC, 57 succeeded, 1 failed and 14 are absent; the 14 absent hours are exactly the hours with a skip line. Skips on the two-minute tick (enrichment 20, producer 10, discovery 10) recover two minutes later, and Workflow boundary skips let the instance continue.

Holding on an unreadable pause is **accepted** (ADR 0303) and must stay. The unjustified part is deciding from a single attempt.

- Minimal fix: in the start-check path, repeat the pause read once or twice after a short delay before answering held. No ADR change; a persistent failure still holds.
- Acceptance: a test where the first read fails and the step runs; a test where every read fails and the step is held; natural hourly ticks under a single overload show no skipped hourly step.
- Cards: none found. AIR-1305 (ADR 0331) changes where the hourly tick runs and may reduce the frequency; it was not assessed here and does not change this decision rule. AIR-1294 is about page 503s.

## G2. EPG recovery of a dead instance waits for hourly ticks

Path: `ensureWorkflow` finds the control phase alive but the instance `errored` or `terminated`, records the failure, writes the stopped phase and returns `cooldown` without creating. The cooldown is one minute for the first failure, but the next caller is the following hourly `ensure`. `startMissed` returns `claimed` for a day already claimed, and no two-minute path exists for EPG. So detection takes up to an hour and the restart another hour. `create_uncertain` follows the same rhythm. Failures classified inside a live instance are not affected.

Evidence: code and `tests/epg-orchestration.mjs`. No such event appeared in the log sample, so frequency and production behaviour are **unknown**.

- Minimal fix: let the existing 15-minute tick call `ensure` for today's claimed run when its instance is dead or its cooldown is due, keeping cooldown, budget, quarantine and pause; earlier days stay hourly, as `startMissed` does today. Update `docs/architecture/scheduling-and-orchestration.md`.
- Acceptance: a test where a terminal instance gets its successor within two 15-minute ticks, not before the cooldown, with no second instance on a live or unreadable status and no extra budget spent on repeated ticks.
- Cards: none found. It adds a caller within the ADR 0089 budget rules; whether the ADR 0100 wording needs an amendment is for the Controller to confirm.

## Waits, failure scope and owner gates

- Necessary waits: upstream Retry-After and class cooldowns, leases and grace periods, the failure backoff tiers, quarantines.
- Local failures (one Film, Person, slot or outbox row) are parked without stopping the domain. D1 overload is a system failure that hits several domains in the same tick; hourly errors at minute 09 in Discovery steps (53 `discovery_workflow_step_failed` lines, mostly provider overload, no quarantine) belong to that pattern. Its cause is outside this audit.
- Owner gates: identity disagreements, `needs_attention` rows, quarantines without an automatic release, pauses, prediction executor activation.

## Unknown

- Production behaviour of quarantine paths, EPG dead-instance recovery and the prediction executor.
- The live external Scheduled Task registry (`external_tasks` reports unknown).
- AIR-1290 natural acceptance; effect of AIR-1305 on overload frequency.
- Visibility of a terminally failed archive import beyond Admin.

## Documentation observations

Found in passing, not recovery gaps: `docs/reference/api/monitor.md` omits the `letterboxd` and `catalog_enrichment` streams; `docs/architecture/scheduling-and-orchestration.md` names both `0 * * * *` and `8 * * * *` as the hourly cron; the header of `docs/reference/orchestration-reliability.md` still calls ADR 0089 not activated.
