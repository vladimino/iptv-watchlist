# AIR-591 fourth slice: natural recovery, night cohort and manifest-less starts (28-29 Nov 2026)

Scope: the fourth L0 slice of [AIR-591](https://trello.com/c/4QzVYakE), after the [third slice](air-591-journal-classification-and-digests-2026-11-29.md). Sources: `SELECT`-only statements on D1 `iptv`, read-only R2 object GETs of 65 prediction bodies, the audited `GET /api/events` through the owner's existing Access session, and Worker telemetry (`dry: true`). No Task, run, flag, lease, R2 or D1 write, no manual start; no credential was created. Film ids, bodies and tokens are not recorded.

Pins: D1 readbacks at 2026-11-29T09:01Z and later (T5 = 2026-11-29T09:01:10Z for runs, stage and outbox); journal read at about 09:15Z (60 items back to 2026-11-28T21:00Z); telemetry windows 2026-11-28T23:47:37Z to 2026-11-29T09:05Z in three bounded queries (167, 54 and 72 `prediction_step_timing` lines, none capped). Cohort definition: `prediction_run` with `$.protocol = 'batch_v2'` and `$.createdAt >= '2026-11-28T23:47:00Z'` (14 runs); pointer cohort `prediction_pointer.updated_at >= '2026-11-28T23:47:37Z'` (65 rows).

## Natural recovery and stage drain

- Marker `d1`, generation 2, `activated_at` 2026-11-24T08:22:18.521Z, unchanged.
- Run `6bb6a77d` is `interrupted` with stop reason `lease_expired`, `completedAt` 2026-11-28T23:48:01Z and `recoveredByRunId` `871b33c3`; the successor's `startResult` is `recovered_stale_lease` (lease acquired 23:47:50Z, run created 23:48:07Z). `prediction_batch_stage` went from 1 row to 0. The predecessor has no `stop` outbox row, which is the recovery contract (the recovered run emits no terminal Event; asserted in `tests/prediction-aux-worker.mjs`).
- The four results that run committed before it stopped (committed 21:50-21:53Z) are intact in the run document; its source and manifest bindings still verify.
- Outbox at T5: 949 rows, all `delivered` (207 `start`, 584 `stop`, 158 `skipped`), 0 pending, 0 quarantined, no duplicate `journal_key`, 0 attempts above 0 in the rows since 21:00Z. Since 23:47:37Z: 13 `stop` and 1 `skipped` rows. Every `prediction_run` terminal run since 20:00Z (19 of 20) has exactly one `stop` row; the 20th is `6bb6a77d` (0, expected), and `7ca1d37a` is still `running`.
- Journal parity: the 17 outbox rows since 21:00Z are all in the journal with equal `at` (0 missing, 0 `at` mismatches), and no `enrichment*` or `prediction*` journal item since 21:00Z is absent from the outbox.

## Night cohort

| Item | Result |
| --- | --- |
| Runs | 14: 12 `complete` (`manifest_spent`), 1 `partial` (`api_error`, `871b33c3`), 1 `running` (`7ca1d37a`) |
| Document counts of the 12 complete | 37 created, 23 recalculated, 1 failed (`validation_failure`) |
| Committed results in the cohort | 65 (60 successful in complete runs, 5 in the running run) |
| Pointers updated since 23:47:37Z | 65; each read from R2 |
| Canonical-object digest equals `content_sha256`; `filmId` equals pointer; `predictedRating` equals pointer | 65 of 65, 65 of 65, 65 of 65 (0 errors) |
| Source: pieces contiguous, bytes, canonical hash equal to revision, head and run document, revision equal to `sourceRevision` | 14 of 14 |
| Manifest present; whole-payload digest, bytes, pieces, segments, `selected_ids` and `manifest_hash` recomputed with the repository algorithms | 13 of 13 present; 13 of 13 pass |
| Manifest absent | 1 (`871b33c3`) |

Digest contract and its limits are those of the third slice: parsed-object digests, not raw bytes, and not equality with the payload a Task submitted.

## Runs left without a manifest

Seven `batch_v2` `partial` runs in D1 have no `prediction_run_manifest` row: five from 16 Nov (`external_termination`) and two from 28 Nov (`d240a875`, `871b33c3`, both `api_error`); 22 `external_termination` and 3 `api_error`/3 `storage_error` partial runs do have one. The two recent ones, plus a third start that left no run row at all, share one signature in telemetry:

| Start | Run row | Initial start invocation | Afterwards |
| --- | --- | --- | --- |
| 2026-11-28 20:36:05Z | `d240a875`, source revision 1, no manifest | log line `Worker exceeded memory limit.` (error, on `POST /mcp`) at 20:36:11Z | second `batch_start` 200 at 20:36:34Z (0 rows written); 35 `batch_manifest` 409 from 20:36:40Z to 20:40:25Z; `batch_complete` 200 at 20:41:02Z; run `partial`/`api_error` |
| 2026-11-28 23:47:35Z | `871b33c3` (recovered `6bb6a77d`), source revisions 1 and 2, no manifest | same error log at 23:48:54Z, after run creation at 23:48:07Z and the source revision 2 at 23:48:49.950Z | `batch_start` 200 at 23:49:16Z (0 rows written); 18 `batch_manifest` 409 to 23:52:58Z; `batch_complete` 200 at 23:54:05Z; `partial`/`api_error` |
| 2026-11-29 about 01:36-01:37Z | none in `prediction_run`, source head, manifest or outbox (run id `f5c3f5da`) | same error log at 01:37:05Z | `batch_start` 200 at 01:37:27Z (0 rows written); 34 `batch_manifest` 409 to 01:41:45Z; `batch_complete` **404** at 01:41:54Z |

Reading: the initial start invocation was terminated by the memory-limit error after (or, for `f5c3f5da`, before) the run row was written and before the `manifest_ready` commit (the manifest rows are written there, after the run save, the stage drain and the source write; see `src/enrichment.js` around the `manifest_ready` stage). The Task then polled the manifest until it gave up and reported `api_error`; the 52 `batch_manifest` 409 lines in the night window are exactly the 18 and 34 polls of the last two starts, so the 409 reason split (`manifest_pending` against `manifest_unavailable`) is not recorded in the lines but their run attribution is complete. The 404 of `f5c3f5da` is a `batch_complete` for a run id that was never persisted. This is a correlation of timestamps in three cases, not a stack trace: the error log line carries no run id, and an exhaustive count of the error across the night is not available (a needle search for the message returned only three hits for 24-29 Nov, so it under-counts the lines seen in direct listings). A start that ran in the same period without this error (for example `4c6334b4`) completed normally. Which allocation exceeds memory is OPEN; this slice does not change it. Whether the absent first-start step lines (no `batch_start` line near 23:47:35Z, 00:03:37Z or 01:36Z) mean the same condition for the 4c6334b4 start is not established, because that run has a manifest.

## Telemetry attribution of the created count

`4c6334b4` has document counts 4 created, 2 recalculated and 6 submitted entries for a 5-film manifest, while its `batch_submit` lines carry 3 created and 2 recalculated (2 successful submits). The sixth entry was committed at 00:04:19Z, 29 s after the run was created and about five minutes before its first submit-driven commit (00:09:21Z), which fits a stage-drain commit during the start (the stage went from 1 to 0 rows), a path outside `batch_submit`. The start step line that would carry `drainedCommitted` is not present, so this is consistent but not directly observed. Everything else matches: for the other 10 complete runs the submit lines sum to 3 created and 2 recalculated (3, 1 and 1 failure for `5e700e17`) as in the documents; the earlier 39/25 against 40/25 comparison is this one entry. Nothing is lost.

## Step timing (descriptive)

HTTP 200 steps, wall ms, percentile at sorted index `floor(p*n)`, same lines as the coordinator readback and reproduced from the raw export:

| Step | n | p50 | p95 |
| --- | --- | --- | --- |
| `batch_start` | 16 | 38,669 | 88,792 |
| `batch_manifest` | 91 | 783 | 1,519 |
| `batch_hold` | 27 | 3,749 | 9,302 |
| `batch_heartbeat` | 66 | 9,781 | 19,465 |
| `batch_submit` | 27 | 36,183 | 57,483 |
| `batch_complete` | 13 | 30,906 | 62,935 |

Starts with 0 rows written (00:04:50Z, 01:37:27Z, 23:49:16Z, 20:36:34Z) are the second, receipt-returning call and are mixed into the start percentile. Caller-side and idle windows are not separable from these lines, the cohort remains confounded with the earlier R2 baseline, and no billing figure was computed: performance, quality, billing and actual lease headroom stay OPEN with no verdict.

## Criteria after this slice

| Criterion | Status |
| --- | --- |
| Natural recovery of `6bb6a77d` and stage drain | Observed: `interrupted`/`lease_expired`, `recoveredByRunId` set, stage 1 to 0, predecessor without stop row |
| Outbox, journal parity and one stop row per terminal run | PASS for the cohort since 21:00Z |
| Pointer, body, source and manifest digests for the 65 results and 14 runs | PASS (parsed-object semantics) |
| Missing manifest of the `partial` runs | Correlated with `Worker exceeded memory limit.` on the first start; exact allocation and the 5 older runs not examined; OPEN as a defect |
| Telemetry attribution gap | Explained by one start-time commit; not directly observed |
| Raw bytes, submitted-payload equality, the 142 historical identities | OPEN, unchanged (no frozen inventory available, no credential created) |
| Performance, quality, billing, headroom; owner acceptance; retirement | OPEN, owner-gated |

No acceptance is implied and no production data was changed.
