# Data health: quality rules and the issue model

**Role:** maintained contract for the pure health evaluator `src/domain/data-health.js`. It turns bounded stored projections the caller already holds into a sorted, deduplicated list of health issues with stable ids. It is an offline library: no storage, network or clock of its own, no route, no UI, no writer. The Worker bundle carries it only as the `DataHealth` namespace for the owner health read ([`GET /api/admin/health`](../api/admin.md#data-health-get-apiadminhealth)) and the [limbo inventory](#limbo-inventory) read, each of which builds the snapshot from bounded reads and passes it in; the public pages and the admin page scripts do not include it, the page renders the Worker's answer. Rules and thresholds here are the implemented ones; consumers (the health page, the limbo inventory, a guarded action contract) must not change the model's meaning to fit a screen.

Related contracts: [Film/Person lifecycle](film-person.md) for the dimension envelopes the film rules read, [admin read contract](admin-read-contract.md) for the record shape and the snapshot pin, [prediction runner](../api/prediction-runner.md) and [prediction diagnostics](../api/prediction-diagnostics.md) for the queue and retry semantics, [read models](../../architecture/ui-and-read-models.md) for the projections themselves.

## Principles

- **Completeness, freshness and progress are three facts, not one.** A film can be complete and stale, incomplete and progressing, fresh and stuck. Each issue carries all three; none is folded into the other.
- **A retry inside its backoff is waiting, never stuck.** The policy caps of the existing retry writers are the rule: six hours for predictions, seven days for discovery. A retry due for longer than the grace period was not picked up and is stuck. A retry scheduled beyond the cap is an anomaly, also stuck.
- **Unknown is never healthy.** A subsystem whose projection the snapshot does not carry is `unknown` and reported as an issue. Missing observation times, missing progress times and timestamps from the future weaken the evidence and block eligibility instead of hiding the issue.
- **No aggregate score.** The result has per-subsystem evidence and status, per-severity and per-category counts, and the list. It has no number that pretends to summarize them.
- **Ids are stable.** An id names the subsystem, the category and the subject. Severity, counts and timestamps are not part of it, so two evaluations can be compared by id and a problem keeps its identity while it worsens, improves or resolves.
- **Bounded inputs.** The evaluator reads plain objects: the published-generation pointer, a list of Film records, a list of unresolved discovery observations, the prediction queue object, the discovery continuation record, a poster summary and the Letterboxd baseline facts. It never lists a bucket, never reads a lease or a continuation on its own, never calls TMDB, Letterboxd or a model.

## Call

```js
evaluateDataHealth(snapshot, {thresholds}) -> result | {error}
diffHealthIssues(previous, current) -> {appeared, persisting, resolved, unobserved}
healthIssueId(subsystem, category, subject) -> string
compareHealthIssues(left, right) -> number
progressOf(facts, clock, thresholds, maxBackoffMs) -> progress
```

Errors, checked in this order, return `{error}` and nothing else: `invalid_snapshot` (not a plain object), `invalid_clock` (`now` missing or unparseable), `invalid_thresholds` (an unknown key, or a value that is not a positive integer), `invalid_films`, `invalid_observations` (present and not an array), `invalid_coverage` (not an object, a key other than `films` / `observations`, or a value other than `complete` / `partial`). Any other field is optional. Entries of `films` that are not objects with a string `id`, and observations without a string `key`, are skipped.

### Snapshot

| Field | Source projection | Read fields |
| --- | --- | --- |
| `now` | the caller's clock, ISO string or milliseconds | required; every age and every "in the future" is relative to it |
| `pin` | the caller's snapshot pin | `programmeRunId`; a non-object is ignored |
| `coverage` | the caller's declaration of each list | `films`, `observations`: `complete` (the whole population) or `partial` (a bounded page); undeclared is `partial` |
| `published` | `epg/published-generation.json` | `programmeRunId`, `phase`, `publishedAt`, `observedAt` |
| `films[]` | Film records in the admin read contract shape | `id`, `programmeRunId`, `observedAt`, `identity`, `metadata`, `localization`, `localizationConflicts`, `externalIds`, `fingerprint`, `prediction`, `poster` |
| `metadataAge` | the composer, optional | `"unevaluated"` when the records carry no retrieval time (below, **metadata**) |
| `observations[]` | unresolved entries of the discovery resolution ledger, already bounded by the caller | `key`, `status`, `attempts`, `retryAt`, `lastAttemptAt`, `checkedAt`, `terminalReason`, `programmeRunId`, `observedAt` |
| `predictionQueue` | `enrichment/prediction-queue.json` | `programmeRunId`, `hotPending`, `coldPending`, `pending`, `retries[id].{retryAt, attempts, kind, scope, failedAt, lastRunId}`, `lastCheckAt`, `lastBatch.{startedAt, finishedAt, stage, reason}`, `observedAt` |
| `discovery` | `epg/resolver-continuation.json` as the pipeline status reports it | `stage`, `reason`, `at`, `retryAt`, `nextCatchUpAt`, `remainingChunks`, `programmeRunId`, `observedAt` |
| `posters` | the canonical poster coverage of the whole catalogue ([classes](../api/admin.md#the-classes)); it belongs to no programme generation | `films`, `awaitingCore`, `noPosterAtSource`, `unproved`, `sample`, `observedAt` |
| `letterboxd` | the Letterboxd baseline facts | `baseline.{confirmedAt, sha256}`, `observedAt` |

A dimension envelope (`identity`, `metadata`, `fingerprint`, `prediction`) is read for `status`, `updatedAt`, `retryAt`, `attempts`, `nextAction`, `failureReason`, `terminalReason` and `provenance.conflictingTmdbIds`. Unknown fields are ignored. A field that is `undefined` was not supplied; a field that is `null` was read and the object was absent. The two are reported differently (below).

**Dormant computed queue (AIR-920, bundled inert by AIR-921).** Since [AIR-921](../../evidence/prediction/air-921-p17e-bundle-integration-2026-12-13.md) the Worker bundle defines `PredictionComputedDiagnostics` with a route seam that answers `legacy`, so production keeps the document path; the `film_id` branch below is reached only when P11 installs the marker seam and the planner providers. While `PredictionComputedDiagnostics` is undefined, `predictionQueue` is the document in the table. When that global is defined and the route is `film_id`, the input is `{computed: true, membership, retries, counts, sample, sampleFrontier, sampleDeferred, sampleExhausted, frontier, programmeRunId: null}` and the queue document is not read. Membership is `true`, `false` or `null`. A `null` membership on a film that is not already failed or retrying is `progress_unknown` (`supply_evidence`, `evidence_incomplete`), not `work_pending`. A film with a retry row uses the same progress rule as a legacy retry (`retry_waiting`, `backoff_beyond_policy`, `repeated_failures`), not `work_queued`. Queue-level eligible and deferred verdicts are `queueRemainderIssue`, the same rule as the document path. `eligible_work_without_runs` is raised only when proven eligible work has a real `lastCheckAt` or `lastBatch` clock older than `queueStalledMs`. Waiting age (`frontier.oldestAgeMs`, derived at evaluation from `oldestReadySinceMs` and the evaluation clock) stays on the frontier and is not that clock. A recent supplied run with pending work is `work_pending`. A queue with no run clock is `progress_unknown` on the eligible subject even when the waiting age is older than the stall. No timestamp is invented from the age, and the overlay does not read a run mirror: `lastCheckAt` and `lastBatch` are null unless the caller passes a run clock it already holds. Unclassified films are `progress_unknown` on subject `prediction_frontier`, and that issue's sample is `sampleFrontier`. Recovery work and held work are `progress_unknown` on `prediction_recovery` and `prediction_held` whenever those counts are positive, including beside eligible or exhausted work. `all_deferred_by_retry` and `backoff_beyond_policy` apply only when eligible and unclassified are both zero and `nextRetryAt` parses; a missing retry time is `progress_unknown`. The bundle's route seam answers `legacy` until P11, so today's evaluation is the document path.

`observedAt` on a projection is when the caller read it. It is not required, but without it the issue's evidence is `partial` and `observedAt` on the issue is `null`.

### Result

```text
{
  schemaVersion: 1,
  now,                                   // the caller's clock as ISO
  clock: {skewToleranceMs, anomalies},   // anomalies: ['clock_skew'] when any evidence time lies in the future
  published: {programmeRunId, phase, publishedAt},
  scope: {programmeRunId, coverage: {films, observations}, sources: {<source>: evidence}, subjects: {films: [ids], observations: [keys]}, fields: {films: {<id>: [observed fields]}}},
  subsystems: {<name>: {evidence, status, issues, worst}},
  counts: {bySeverity: {critical, warning, info}, byCategory: {...}},
  thresholds,                            // the thresholds in force
  issues: [issue, ...]                   // sorted, deduplicated
}
```

`scope` says what the evaluation actually saw: the published generation, the declared coverage of each list, the evidence of every source (`observed`, `not_supplied`, `object_missing`), the sorted ids of the films and observations that were read, and for each film the fields its record carried in a usable shape (`identity`, `metadata`, `fingerprint`, `prediction` as objects; `externalIds`, `localizationConflicts` as arrays; `poster` as a string or `null`). An `undefined`, `null` envelope or malformed value is not an observed field. `DATA_HEALTH_FILM_FIELDS` names the fields each film subsystem reads: `identity` needs `identity` and `externalIds`, `localization` needs `localizationConflicts`, the others their own envelope or `poster`. It is what `diffHealthIssues` uses to tell a resolved issue from one whose subject merely left the snapshot.

`subsystems[name].evidence` is `observed`, `not_supplied` or `object_missing`; `status` is `clear` (observed, no issue, and every list the subsystem reads is declared `complete`), `clear_in_scope` (observed, no issue, but the evaluation saw a bounded page, so nothing is claimed about subjects outside it), `attention` (observed, at least one issue) or `unknown` (not observed, whatever the issue count). `identity` is `clear` only with complete films **and** complete observations; `poster` only with complete films and the poster summary; the other film dimensions with complete films. A page of 25 films can never make a subsystem `clear`. The subsystems are `programme`, `identity`, `metadata`, `localization`, `fingerprint`, `prediction`, `prediction_queue`, `discovery`, `poster` and `letterboxd_archive`. The film dimensions and `poster` are observed when `films` is supplied; `programme` reads `published`, `prediction_queue` reads `predictionQueue`, `discovery` reads `discovery`, `letterboxd_archive` reads `letterboxd`. The `posters` summary and `observations` add issues to `poster` and `identity` without being a subsystem of their own.

### Issue

```text
{
  schemaVersion: 1,
  id,                       // `<subsystem>/<category>/<subjectKind>:<subjectId>`
  subsystem, subject: {kind, id}, category, severity, reason,
  evidence: {completeness, source, missing, anomalies},
  observedAt, lastProgressAt,
  freshness: {status, ageMs, thresholdMs},
  progress: {status, reason, retryAt, lastProgressAt, sinceProgressMs, attempts, thresholdMs, skew, overdueMs?},
  threshold: {code, value, unit} | null,
  provenance: {source, rule, ...},
  affected: {count, sample},
  action: {suggested, code, eligible, reason}
}
```

Vocabularies are closed and exported (`DATA_HEALTH_*`):

| Field | Values |
| --- | --- |
| `category` | `conflict`, `stuck`, `stale`, `missing_asset`, `external_refresh`, `incomplete` |
| `severity` | `critical`, `warning`, `info` |
| `subject.kind` | `generation`, `film`, `observation`, `queue`, `continuation`, `catalog`, `archive`, `subsystem` |
| `evidence.completeness` | `complete`, `partial` (something is missing or anomalous), `missing` (the projection itself) |
| `evidence.anomalies` | `clock_skew`, `projection_generation_differs`, `duplicate_subject` |
| `freshness.status` | `fresh`, `stale`, `unknown` |
| `progress.status` | `progressing`, `waiting`, `due`, `overdue`, `stalled`, `terminal`, `unknown`, `not_applicable` |
| `action.suggested` | `wait`, `investigate`, `bounded_action` |
| `action.code` | `reread_snapshot`, `check_scheduled_tasks`, `manual_review`, `discovery_retry`, `metadata_refresh`, `prediction_retry`, `poster_hydration`, `archive_import`, `supply_evidence` |
| `action.eligible` | `true` (the subject's state allows the named action now), `false` (it does not; `reason` says why), `null` (the evidence cannot tell) |
| `action.reason` | `eligible`, `no_action_defined`, `in_backoff`, `awaiting_progress`, `evidence_incomplete`, `generation_changed`, `manual_review_required`, `identity_unverified`, `terminal`, `owner_input_required`, `already_queued` |

`action` is a suggestion and an eligibility statement about the subject, nothing more. An `eligible: true` does not run anything and does not replace the owner gate of the action it names; a guarded action contract decides execution. `eligible` is `true` only with `reason: eligible` and only on `complete` evidence: when a rule would call the subject eligible but the issue's evidence is `partial` (no `observedAt`, a skewed timestamp, another generation) or `missing`, the action is downgraded to `suggested: investigate`, `eligible: null`, `reason: evidence_incomplete`, and `code` still names the action that would apply. This guard sits in the issue constructor, so every rule obeys it.

`affected.count` is the number of records the issue stands for: `1` for one film or observation, the eligible or deferred count for the queue, the stored count for the poster summary, the number of held conflicts for a localization conflict, `0` for a coverage issue. `affected.sample` holds at most `sampleSize` ids, sorted.

## Progress

`progressOf` is the one rule for anything retried or pending. It reads `retryAt`, the latest of `lastProgressAt` / `lastAttemptAt` / `updatedAt` / `failedAt`, `attempts` and `terminal`.

| Facts | `progress.status` | Category | Severity | Action |
| --- | --- | --- | --- | --- |
| `terminal` | `terminal` | `incomplete` | warning | `investigate` / `manual_review`, reason `terminal` |
| `retryAt` in the future, within the cap plus the skew tolerance | `waiting` | `incomplete` | info (warning at `repeatedFailureAttempts`, reason `repeated_failures`) | `wait`, reason `in_backoff` |
| `retryAt` in the future, beyond the cap | `overdue`, reason `backoff_beyond_policy` | `stuck` | warning | `bounded_action` with the subsystem's retry code, eligible |
| `retryAt` passed, within `retryGraceMs` | `due` | `incomplete` | info | `bounded_action`, eligible |
| `retryAt` passed by more than `retryGraceMs` | `overdue`, reason `retry_overdue` | `stuck` | warning | `bounded_action`, eligible |
| no `retryAt`, last progress older than `stalledMs` | `stalled`, reason `no_progress` | `stuck` | warning | `investigate` with the retry code, eligible |
| no `retryAt`, recent progress | `progressing`, reason `work_pending` | `incomplete` | info | `wait`, reason `awaiting_progress` |
| no `retryAt`, no usable progress time | `unknown` | `incomplete` | warning | `investigate` / `supply_evidence`, eligible `null` |

Exactly at a threshold the state is the milder one (a retry exactly at the grace is `due`; progress exactly at `stalledMs` is `progressing`). The per-subsystem cap is `discoveryMaxBackoffMs` for identity and observations, `metadataMaxBackoffMs` for metadata, `predictionMaxBackoffMs` for fingerprint, prediction and the queue. The threshold the issue reports is the one that decided: the cap while waiting or beyond it, `retryGraceMs` when due or overdue, `stalledMs` otherwise.

A record of another generation than the published one cannot be acted on: its action becomes `wait` / `reread_snapshot`, reason `generation_changed`, whatever the progress says, and its evidence carries `projection_generation_differs`.

## Rules by subsystem

**programme** (`published`). `phase` other than `published`, or no `programmeRunId`: `incomplete` / `generation_not_published`, critical. `publishedAt` older than `programmeStaleMs`: `stale` / `generation_stale`, warning, `investigate` / `check_scheduled_tasks`. `publishedAt` missing or in the future: `incomplete` / `progress_unknown`, info. A `pin.programmeRunId` that differs from the published one: `stale` / `pin_generation_changed`, warning, `wait` / `reread_snapshot`; the subject is the pinned generation.

**identity** (`films[]`, `observations[]`). Any `externalIds[]` entry with `conflicting: true`, more than one `provenance.conflictingTmdbIds`, or `identity.status === 'ambiguous'`: `conflict` / `identity_conflict` or `identity_ambiguous`, warning, `investigate` / `manual_review`. `unresolved` and `resolving` go through the progress rule; `rejected` is terminal. `nextAction: keep_letterboxd_id` (a Letterboxd film kept without TMDB) is not an issue. An observation with `status: ambiguous` is a conflict; `verified` and `excluded_nonfilm` yield nothing; anything else goes through the progress rule with `terminalReason` as terminal. The observation subject kind is `observation`, so an unresolved observation is never counted as a Film. An eligible `discovery_retry` on an observation says only that its retry time has passed. Whether a retry would change anything also depends on its EPG activity, its evidence key, the non-film screening and the discovery series, which the [recovery assessment](discovery-recovery.md) judges.

**metadata** (`films[]`). `failed` goes through the progress rule with `metadata_refresh`. `missing`: `incomplete` / `metadata_missing`, warning. `partial`: `incomplete` / `metadata_partial`, info. `stale`: `stale` / `metadata_stale`, info, with `freshness` from `updatedAt` against `metadataFreshMs`. All three suggest `bounded_action` / `metadata_refresh`, eligible when the generation matches. `fetching` and `fresh` yield nothing.

**Unevaluated metadata age** (`metadataAge: "unevaluated"` with `films`). The composer declares that its records carry no retrieval time (the live owner health read, ADR 0273). `metadataState` receives `ageUnevaluated` and makes no freshness judgement, and the evaluation adds one issue for the `subsystem` subject `metadata`: `incomplete` / `metadata_age_unknown`, info, evidence partial (`films` missing `metadata.updatedAt`), affected count 0, `investigate` / `supply_evidence`. The `metadata` subsystem is therefore never `clear` or `clear_in_scope`. Missing and partial metadata are reported as above.

**localization** (`films[]`). Held conflicts (`localizationConflicts.length > 0`): `conflict` / `localization_conflict`, info, `manual_review`, with the number of conflicts as `affected.count`. `missing` and `provisional` are review queues, not health issues, and yield nothing here.

**fingerprint**, **prediction** (`films[]` with `predictionQueue`). `current` yields nothing. A `failed` state, or a film with a queue `retries` entry, goes through the progress rule with the retry's `retryAt`, `failedAt` and `attempts` and the `prediction_retry` code; `provenance` keeps `retryScope` and `lastRunId`. Otherwise a non-current state is `incomplete` / `work_queued` (the queue lists the film; `wait`, reason `already_queued`) or `work_pending`, and `stuck` / `no_progress` once `updatedAt` is older than `stalledMs`; a stalled film the queue still lists is `investigate` with reason `already_queued`, because a second enqueue is not the answer, while a stalled film the queue does not list is eligible for `prediction_retry`. A non-current state that the queue does **not** list is a `conflict` / `queue_disagreement`: warning when the queue was checked after the state changed, info (evidence `partial`) when the queue may simply not have been refreshed yet. Without the queue projection the film's issue says so (`evidence.missing: ['predictionQueue']`, eligible `null`). These verdicts rest on the queue, so they fail closed on a generation mismatch: when `predictionQueue.programmeRunId` differs from the published run, or the envelope carries its own `programmeRunId` that differs, the issue keeps its category and progress but its evidence carries `projection_generation_differs` and its action is `wait` / `reread_snapshot` with `eligible: false`, reason `generation_changed`; the film's programme-derived dimensions (identity, metadata, localization, poster) keep their own verdict.

**prediction_queue** (`predictionQueue`). Outstanding work is the union of `hotPending`, `coldPending` and `pending`; a film with `retries[id].retryAt` in the future is deferred, the rest is eligible. Nothing outstanding yields nothing. Eligible work and the latest of `lastCheckAt` / `lastBatch.finishedAt` / `lastBatch.startedAt` older than `queueStalledMs`: `stuck` / `eligible_work_without_runs`, warning, `investigate` / `check_scheduled_tasks`; with a recent check: `incomplete` / `work_pending`, info; with no check time at all: `incomplete` / `progress_unknown`, warning. Only deferred work: `incomplete` / `all_deferred_by_retry`, info, `progress.retryAt` the earliest retry; a retry beyond `predictionMaxBackoffMs` is `stuck` / `backoff_beyond_policy`, warning. A queue built for another generation adds `stale` / `projection_generation_differs`, warning, and its other issues wait for a re-read. `affected` is the eligible or deferred count with a sample.

**discovery** (`discovery`). A record of another generation: `stale` / `projection_generation_differs`, info, `wait`. `running` older than `continuationRunningStaleMs`: `stuck` / `continuation_running_stale`, warning, `manual_review` (the read-only pipeline status decides whether the writer is orphaned; this rule only says it is old). `paused` or `error` with a gate (`retryAt`, else `nextCatchUpAt`) go through the progress rule: a future gate waits, a gate just passed is `due` (reason `already_queued`: the Cloudflare Discovery Workflow takes it), a gate passed by more than the grace or progress older than `stalledMs` is `stuck` / `continuation_not_advanced`, a gate beyond `discoveryMaxBackoffMs` is `backoff_beyond_policy`. The record carries `queue`, the shared [Discovery queue classification](../api/enrichment.md#discovery-queue-state) of the same read (the admin health route reads the continuation through the shared Discovery reader, so at D1 Discovery authority it is the D1 record, not the frozen R2 object). A queue classified `empty` or `paused` (the EPG-priority pause) yields nothing, whatever gate the drained record still carries; `unknown` is `incomplete` / `progress_unknown`, info, `investigate` / `supply_evidence` (`evidence_incomplete`); owed work goes through the gate and progress rules above even when `remainingChunks` is 0 (a `chunk_budget` pause). Without a classification (a caller of the pure model that supplies only the record) `complete`, `idle`, and `paused` with nothing left and no retry yield nothing. `affected.count` is `remainingChunks`. The public footer does not use this evaluator but the same classification: its recognition line maps it as the [Discovery queue state](../api/enrichment.md#discovery-queue-state) says, with the discovery-gate grace for a `chunk_budget` backlog (`resolverProgressGraceEnd` is exactly `nextCatchUpAt` plus two hours and 45 minutes) only when the checkpoint and the same-generation batch time both parse. A missing or unusable time is unknown evidence there, not that stall. A `continuation_not_advanced` issue here is a different presentation of the same classification, not a different reading of the facts.

**poster** (`films[]`, `posters`). A film with `poster: null` is `missing_asset` / `poster_missing`, info, and its `posterGap` gives the next step: `awaitingCore` is `wait` / `metadata_refresh`, reason `already_queued` (the core metadata brings the poster); `unproved` is `investigate` / `manual_review`; without a class it is `supply_evidence`, reason `evidence_incomplete`; `noPosterAtSource` is a settled absence and no issue. `poster: undefined` is not a missing poster. The summary is one `missing_asset` / `posters_missing` for the `catalog` subject when `awaitingCore + unproved > 0`, with that sum as the affected count and the settled absences only in `provenance`. Its severity is info, and warning once `unproved` reaches `posterBacklogCount` (threshold unit `records`): only the count of unproved Films escalates, never their age, and never the Films that wait for enrichment. A summary in which any of the three numbers is missing is `incomplete` / `progress_unknown`, so an unreadable coverage is never evaluated as zero. No poster issue is eligible for an action; `poster_hydration` stays in the closed vocabulary and is no longer produced.

**letterboxd_archive** (`letterboxd`). `baseline: null`: `external_refresh` / `baseline_missing`, warning. A baseline older than `archiveStaleMs`: `external_refresh` / `baseline_stale`, warning. A baseline without a usable `confirmedAt`: `external_refresh` / `baseline_age_unknown`, info, evidence partial. The action is always `bounded_action` / `archive_import` with `eligible: false`, reason `owner_input_required`: the export comes from the owner, the system cannot make it eligible. `provenance.sha256` repeats the stored baseline digest. The owner's [archive preview](../api/admin.md#letterboxd-archive-preview-post-apiadminletterboxd-archivepreview) uses the same `archiveStaleMs` when a checked export is older than that threshold or a compared rating in R2 is newer. An incomplete comparison, including an unavailable programme or metadata or a missing ratings file, leaves rating freshness unconfirmed and does not by itself ask for a new archive. The preview supplies no `letterboxd` input: it stores nothing, so the baseline stays unknown here.

**coverage** (every subsystem). A projection the snapshot does not carry yields one `incomplete` issue per affected subsystem with `subject.kind: subsystem`, evidence `missing`, `affected.count: 0` and eligible `null`: `evidence_not_supplied` (info) when the field is `undefined`, `evidence_object_missing` (warning; critical for `published`) when it is `null`. These issues are what keeps an unobserved subsystem from looking clear.

## Thresholds

`DATA_HEALTH_THRESHOLDS` are the defaults; `options.thresholds` overrides any of them with a positive integer and the result reports the values in force. Every threshold is milliseconds except the three counts at the end of the table; an issue's `threshold.unit` says which (`ms` or `records`).

| Code | Default | Decides |
| --- | --- | --- |
| `programmeStaleMs` | 36 h | the published generation is stale (the daily update missed a cycle and half of the next) |
| `metadataFreshMs` | 30 d | metadata freshness, the same window as the Film lifecycle |
| `stalledMs` | 14 d | no recorded progress is stalled |
| `retryGraceMs` | 2 h | a due retry was not picked up by the hourly work |
| `predictionMaxBackoffMs` | 6 h | the cap of the prediction retry policy |
| `discoveryMaxBackoffMs` | 7 d | the cap of the discovery retry policy |
| `metadataMaxBackoffMs` | 7 d | no stored policy; the widest cap in use |
| `queueStalledMs` | 24 h | eligible prediction work without a run or a check |
| `continuationRunningStaleMs` | 30 min | a running continuation older than twice its lease |
| `archiveStaleMs` | 60 d | a Letterboxd baseline asks for a fresh export |
| `skewToleranceMs` | 5 min | a timestamp this far ahead of `now` is treated as now |
| `repeatedFailureAttempts` | 5 | attempts that escalate a waiting retry to warning |
| `sampleSize` | 5 | ids kept on an aggregate issue |
| `posterBacklogCount` | 20 records | canonical Films without a displayable poster and without a proved reason (`unproved`) that escalate the poster summary to warning |

## Clock skew and generations

Every evidence time is compared with the caller's `now`. A progress or publication time ahead of `now` by more than `skewToleranceMs` is clock skew: the issue gets `clock_skew` in `evidence.anomalies`, its `progress.status` or `freshness.status` is `unknown`, its action is `supply_evidence` with eligible `null`, and `result.clock.anomalies` lists `clock_skew`. Within the tolerance a future time has age `0`. A `retryAt` is expected in the future and is never skew; the policy cap bounds it instead.

Each projection may say which `programmeRunId` it was built from. One that differs from `published.programmeRunId` is of another generation: film and observation issues keep their category and severity but carry `projection_generation_differs` with partial evidence and a `wait` / `reread_snapshot` action; the queue and the continuation add a `stale` / `projection_generation_differs` issue. Without a published pointer no generation comparison is made. The pin check is separate: `pin.programmeRunId` is what the caller believed it was reading and produces its own `pin_generation_changed` issue. An observation index that is `stale` without a manifest (`generation_moved`) supplies no `observations` input and no `coverage.observations`: it is unreadable, not an empty projection.

## Order and deduplication

Issues are sorted by severity (`critical`, `warning`, `info`), then category (`conflict`, `stuck`, `stale`, `missing_asset`, `external_refresh`, `incomplete`), then subsystem in the order listed above, then subject kind, then subject id and id with `en` comparison. Input order never changes the output.

Two issues with one id describe one problem: the more severe is kept; on equal severity the one with weaker evidence, then the earlier in input order; the kept issue carries `duplicate_subject` in its anomalies and its count is not doubled. A repeated Film record therefore yields one issue per subsystem and category, and the same film in `stuck` and `incomplete` of one subsystem stays two issues, because they are two categories.

`diffHealthIssues(previous, current)` compares two results by id and returns `appeared`, `persisting`, `resolved` and `unobserved`, each sorted the same way (`unobserved` entries are `{reason, issue}`). An issue that disappeared is **resolved only when its subject was observed again** in `current`: a film when its id is in `current.scope.subjects.films` **and** `current.scope.fields.films[id]` carries every field its subsystem reads (a record of the same Film with `poster: undefined` or without `metadata` does not resolve a poster or metadata issue; `poster: 'https://…'` or `metadata.status: 'fresh'` does); an observation when its key is in `current.scope.subjects.observations`; a whole-object subject (`generation`, `queue`, `continuation`, `catalog`, `archive`) when its source is `observed`, and for the generation-bound ones also under the same `scope.programmeRunId`; a coverage issue when its source is now `observed`. Otherwise it is `unobserved` with `subject_not_observed` (another page of films), `dimension_not_observed` (the Film was read, the field was not), `source_not_observed` (the projection was not read, or `current` has no `scope`) or `generation_changed`. Comparing two bounded pages therefore never reports a film as resolved because it fell off the page, and a missing projection never resolves anything it used to report.

## Owner page vocabulary

The page `/admin/health` renders this answer and does not re-evaluate it. «Требует внимания» is a subsystem `attention`. «В пределах проверенного всё хорошо» is `clear` or `clear_in_scope`. «Недостаточно данных» is `unknown`. On a group, неизвестно, частично, устарело and ожидание repeat `unknown`, partial evidence, `stale` and `waiting`; they do not add a status. An empty group list is the clear verdict only when no subsystem is `unknown` and film coverage is `complete`. The page does not turn these words into a score, and it does not change a threshold. A source that was not supplied, or an evidence object that is absent, is not an affected count of zero; the page says that count is unknown. A counted zero is a count the snapshot observed. «срочно», «важно» and «не срочно» are `critical`, `warning` and `info`. The page keeps every critical and warning group, including a missing published source and unknown queue progress, in the selectable inbox above routine waiting. The panel for the selected group is labelled «Выбранная проблема», and the group's own name is the heading inside that panel. «Критично» counts groups of severity `critical`, «Предупреждения» counts groups of severity `warning`, and «Неизвестно» counts sources whose evidence is not `observed`. An info group that is told to wait, and is not eligible, is routine waiting. An info group with a missing source is missing evidence. A poster summary whose `missingPoster` is not a count is an unknown affected count, not zero; a queue whose eligible count is known stays that count. That placement reads the existing severity, reason and action; it does not add a status or change a threshold. An eligible action is not an owner control. `poster_hydration` and `archive_import` are the codes whose admin pages have their own confirmation; `metadata_refresh` and `prediction_retry` stay a read-only list on `/admin/limb`; `discovery_retry` has no owner page. The page does not add a writer.

## Boundaries

- The library has no I/O and no clock. `build.mjs` bundles it into the Worker as the `DataHealth` namespace (`scoped`), where the owner health read and the limbo inventory read call it (the health read composes live D1 facts since AIR-1028; the limbo inventory composes the same live Film records since AIR-1030); `public/app.js` and the admin page scripts do not import it. The health read supplies `published`, the whole programme's Film records (`coverage.films: complete`, with fingerprint and prediction envelopes derived from the view index when it and the profile are present), the prediction queue re-keyed to record ids, the raw continuation record and the catalog poster counts; it does **not** supply `observations` or `letterboxd`, which this model therefore reports as unknown, and it aggregates per-film issues into groups for the page ([route contract](../api/admin.md#data-health-get-apiadminhealth)). The limbo inventory read supplies a different, smaller snapshot; see [below](#limbo-inventory). It supplies `observations` only from a readable [observation index](discovery-observation-index.md) of the published generation, as `coverage.observations: partial`, with `observedAt` set to the index's `writtenAt`.
- The model does not rank films, does not compute a health score, does not retry, does not reset a lease, does not touch flags or Tasks. `action.eligible` is a statement about the subject, not an authorization. The [guarded action contract](../api/admin-actions.md) reads it as the eligibility input of a preview: an issue whose `action.code` is a capability's code and whose `eligible` is `true` on complete evidence makes that subject eligible for that capability; `false` and `null` keep it out, with the model's reason. An eligible `discovery_retry` has no capability either; the one discovery capability, `discovery_reconsider`, is judged by the issue the [recovery assessment](discovery-recovery.md#the-reconsideration-gate) derives, not by this model's retry rule. An eligible `prediction_retry` has no capability: no targeted prediction write exists, and the owner page explains such a film with the [prediction recovery read](../api/admin.md#prediction-recovery-get-apiadminprediction-recovery) instead ([why](../api/admin-actions.md#prediction-recovery)).
- A consumer that reads a bounded page passes `coverage: {films: 'partial'}` (or nothing) and shows `clear_in_scope` for what it is; only a reader of the whole population may declare `complete`.
- Tests: `node tests/data-health.mjs` covers the vocabularies, errors, coverage and scope, empty snapshots in both senses, stale, stalled, backoff at the edges, missing evidence and clock skew, the eligibility guard on every path, identity and queue conflicts, resolved and unobserved issues in the diff across pages, missing projections and generations, a stale pin and a changed generation, the queue, the continuation, posters, thresholds and determinism. No network, no clock.

## Limbo inventory

`src/domain/limbo-inventory.js` is the per-subject view of one evaluation: the films and unresolved observations that are not progressing, each with the cause it is waiting on. It is pure as well and runs in the Worker as `LimboInventory`; the owner route `GET /api/admin/limbo` ([route contract](../api/admin.md#limbo-inventory)) feeds it and the page `/admin/limb` shows it.

```js
limboItems(health, {films, observations}) -> [item]   // film and observation issues of identity, metadata, localization, fingerprint, prediction, in the result's order
limboContext(health) -> {issues, unread}         // whole-object issues (generation, queue, continuation, catalog, archive) and subsystems not observed
limboCounts(items) -> {total, byCause, bySubsystem, byKind}
limboFilter({kind, subsystem, cause, causes, minAgeDays, attention}) -> {kind, subsystem, cause, causes, minAgeDays, attention, key} | {error}
filterLimboItems(items, filter) -> {items, key} | {error}
pageLimboItems(items, {limit, key, cursor, now, compare}) -> {items, total, nextCursor} | {error}   // keyset by the health order
```

**Causes.** One per issue, decided in this order:

| Cause | When |
| --- | --- |
| `stale_projection` | the action waits on `generation_changed`, or the evidence carries `projection_generation_differs` |
| `external_archive` | category `external_refresh` |
| `manual_review` | category `conflict`, or progress `terminal` |
| `unknown` | evidence `missing`, `action.eligible: null`, or progress `unknown`: the model cannot tell, which is not healthy |
| `retry_eligible` | progress `due` or `overdue` (including a backoff beyond the policy cap), or an eligible bounded retry or refresh |
| `stalled` | progress `stalled`: no retry scheduled and no progress for longer than `stalledMs` |
| `backoff` | progress `waiting`: a retry is scheduled inside the policy cap; a normal wait |
| `pending` | progress `progressing` or not applicable: recent progress or work already queued |

A poster gap is an asset issue, not limbo, and is left to the health page. A Letterboxd film kept without a TMDB id yields no identity issue and so no item.

**Item.** `{id, kind, subjectId, subsystem, cause, category, severity, reason, film, age, progress, freshness, action, evidence, threshold, diagnostics, affected, links}`. `id` is the stable health issue id. `film` (null for an observation) names the record the evaluation saw: `id`, `storedId`, `title`, `year`, `inProgramme`, and `identity` (`status`, `canonicalIdentity`, sorted trusted non-conflicting external ids, `conflicting`); a film the caller had no record for keeps `title: null` and `identity: null` rather than an invented value. `age` is the time since the last recorded progress (`basis: progress`) or the freshness age (`basis: freshness`), with `ms: null` when neither is known. `diagnostics` copies the safe provenance fields of the issue (`status`, `nextAction`, `failureReason`, `retryScope`, `lastRunId`, `queued`, `terminalReason`, `queueRefreshedAt`) plus `attempts` and the rule. `links.film` is the `/admin` detail link of a film, built from the record's `storedId` (not the record `id`: `film:<lid>` is not the `film.id` of a Film admitted as `film:tmdb:<n>`, while the card resolves a lid or `tmdb_<n>` through the Film's claims; [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) S0), given only when the record came from the published programme (the detail route reads nothing else); otherwise it is `null` and `links.filmUnavailable` says why: `not_in_programme` (for example a catalog film known only from the prediction queue), `record_not_observed` (no record in the evaluation) or `observation`. `links.identityReview` is `null` until an identity review page exists. An observation item also carries `observation: {key, title, year, programmeRunId}` from the [observation index](discovery-observation-index.md) record the evaluation saw (`title: null` when it saw none).

**Filters and pages.** An unknown `kind`, `subsystem` or `cause`, or an age that is not an integer from 0 to 365, is an error, never "everything". `cause` is one cause. `causes` is a disjunction of several, sorted and de-duplicated; passing both is `conflicting_cause`, and an unknown member is `unknown_cause`. An empty `causes` array keeps nothing: an unpressed set is not every cause. `attention: 'now'` keeps only items the caller already marked `ownerAction.now === true`; omitted and `'all'` keep every item, and any other attention is `unknown_attention`. This library does not decide `ownerAction`. The key is `kind|subsystem|cause|age`. An array of causes appends `~` and those causes; `now` appends `@now`. Omitting both leaves the key `|||`. `minAgeDays` keeps items whose age is at least that many days **and** items whose age is unknown, because a missing clock never proves that something is recent. `limit` is required, an integer from 1 to 25. The cursor binds the filter key, the limit, the list length and the id at its position; a cursor from another filter, limit or list is `stale_cursor`.

Limbo kinds are `film` and `observation`. A Letterboxd rated candidate before verification is not a health subject here; the accepted, not-yet-implemented cross-source design is [identity work inventory](identity-work-inventory.md).

Tests: `node tests/limbo-inventory.mjs`.

## Catalog posters (owner health read)

The owner health read `GET /api/admin/health` carries a `catalogPosters` section next to the model's `health` object ([admin reference](../api/admin.md#catalog-posters-section)): the full coverage object the `posters` projection above was taken from, with reasons and samples. It adds no rule, threshold or group.
