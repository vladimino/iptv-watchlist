# AIR-591 fourth slice: natural recovery, night cohort, lineage and start failures (28-29 Nov 2026)

Scope: the fourth L0 slice of [AIR-591](https://trello.com/c/4QzVYakE), after the [third slice](air-591-journal-classification-and-digests-2026-11-29.md). Sources: `SELECT`-only statements on D1 `iptv`, read-only R2 object GETs of 126 prediction bodies (65 night and 36 evening current bodies, 25 replaced bodies), the audited `GET /api/events` through the owner's existing Access session, and Worker telemetry (`dry: true`). No Task, run, flag, lease, R2 or D1 write, no manual start; no credential was created. Film ids, bodies and tokens are not recorded.

Pins: D1 readbacks at 2026-11-29T09:01Z and later (T5 = 2026-11-29T09:01:10Z for runs, stage and outbox); journal read at about 09:15Z (60 items back to 2026-11-28T21:00Z); telemetry windows 2026-11-28T23:47:37Z to 2026-11-29T09:05Z in three bounded queries (167, 54 and 72 `prediction_step_timing` lines, none capped). Cohort definition: `prediction_run` with `$.protocol = 'batch_v2'` and `$.createdAt >= '2026-11-28T23:47:00Z'` (14 runs); pointer cohort `prediction_pointer.updated_at >= '2026-11-28T23:47:37Z'` (65 rows).

## Natural recovery and stage drain

- Marker `d1`, generation 2, `activated_at` 2026-11-24T08:22:18.521Z, unchanged.
- Run `6bb6a77d` is `interrupted` with stop reason `lease_expired`, `completedAt` 2026-11-28T23:48:01Z and `recoveredByRunId` `871b33c3`; the successor's `startResult` is `recovered_stale_lease`. The predecessor has no `stop` outbox row, which is the recovery contract (`tests/prediction-aux-worker.mjs`: recovery of an expired lease emits no terminal Event for the predecessor). The four results it committed (21:50-21:53Z) are intact.
- Outbox at T5: 949 rows, all `delivered` (207 `start`, 584 `stop`, 158 `skipped`), 0 pending, 0 quarantined, no duplicate `journal_key`. Since 23:47:37Z: 13 `stop` and 1 `skipped` rows. Each of the 19 terminal runs created since 20:00Z has exactly one `stop` row; the 20th run is `6bb6a77d` (0, expected) and `7ca1d37a` is raw `running` (lease expired, effectively interrupted, no terminal Event yet).
- Journal parity: the 17 outbox rows since 21:00Z are all in the journal with equal `at`; no `enrichment*` or `prediction*` journal item since 21:00Z is missing from the outbox.

### Stage-drain and recovery provenance of the sixth result

The persisted manifest of `4c6334b4` has `drained_json` = `{committed: 1, dropped: 0, committedIds: [film A], droppedIds: [], droppedReasons: []}`. Joined with the rest of the chain:

| Step | Evidence |
| --- | --- |
| Origin | `6bb6a77d` selected 5 films including `film A` (manifest `selected_ids` and run `selectedIds`, source revision 1 with 5 sources); it submitted 4 results, the fifth film stayed staged |
| Recovery attempt | `871b33c3` (created 23:48:07Z) took the film: source revision 2 at 23:48:49Z has 6 sources including it, run `selectedIds` has 6; it stopped `partial`/`api_error` with 0 results and no manifest |
| Commit | `4c6334b4` (created 00:03:50Z, source revision 1 with 5 sources) added the film in source revision 2 at 00:04:13Z; `drained_json` lists it as committed; its result `created` is committed at 00:04:19.772Z and equals the pointer `updated_at` of that film |
| Result and pointer | the film is in `4c6334b4`'s `submitted` with outcome `created`; the current pointer and body belong to that run (see below) |

So the sixth entry of `4c6334b4` (6 results for a 5-film manifest) is a drained stage item: 1 committed, 0 dropped, no held item discarded. The empty stage is therefore supported by `drained_json`, not inferred from the stage count. Origin run id is provenance, not ownership, as the stage is transferable.

## Night cohort

Predicates are listed at the end. The cohort is 14 `batch_v2` runs created from 23:47:00Z: 12 `complete`, 1 `partial` (`871b33c3`) and 1 raw `running` / effectively interrupted (`7ca1d37a`).

| Item | Result |
| --- | --- |
| Document counts, 12 complete runs | 37 created, 23 recalculated, 1 failed (`validation_failure`) |
| All committed result records in the cohort | 66 records: 65 committed successes (40 created, 25 recalculated; `7ca1d37a` contributes 3 created and 2 recalculated) plus 1 `validation_failure` record |
| Pointers updated since 23:47:37Z | 65, each read from R2 |
| Canonical-object digest equals `content_sha256`; `filmId` and `predictedRating` equal the pointer | 65 of 65 each, 0 errors |
| Body `runId` equals the run of the latest `written` result of that film and the result `committedAt` equals the pointer `updated_at` | 65 of 65 (0 without result, 0 mismatches) |
| Source: pieces contiguous, bytes, canonical hash equal to revision, head and run document, revision equal to `sourceRevision` | 14 of 14 |
| Manifest present; whole-payload digest, bytes, pieces, segments, `selected_ids` and `manifest_hash` recomputed with the repository algorithms | 13 of 13 pass |
| Manifest absent | 1 (`871b33c3`) |

### Replaced versions (lineage) of the 25 recalculations

For each of the 25 `recalculated` results the `prediction_lineage` rows of that film were selected and the one whose `replaced_at` lies within 120 s of the result `committedAt` was taken: exactly one such row for 25 of 25 (0 ambiguous); a 60 s window gives the same unique row for 25 of 25. For each, the lineage `r2_key` and `content_sha256` differ from the current pointer's (25 of 25), the pointer `updated_at` is not before `replaced_at` (25 of 25), the replaced body is still readable in R2 (25 of 25), its canonical digest equals the lineage `content_sha256` (25 of 25) and its `filmId` equals the film (25 of 25). The current pointer and the replaced body are thus distinct immutable objects. The lineage `predicted_rating` equals the replaced body's `predictedRating` for 25 of 25. Against the current pointer 21 ratings changed and 4 did not; the current minus prior rating is -1.5 (3), -1 (1), -0.5 (6), 0 (4), +0.5 (6), +1 (2), +1.5 (2) and +2 (1), mean +0.06 and mean absolute change 0.74. This describes the size of revisions, not accuracy (no ratings were joined). The `display_json` of the lineage rows was not compared field by field, and the proximity join is a time join, not a stored foreign key (the table has none). Bodies are not recorded here.

Digest semantics are those of the third slice: parsed-object digests, not raw bytes, and not equality with the payload a Task submitted.

## Start invocations and the memory-limit error

Telemetry facts, all from `prediction_step_timing` and error-level Worker lines (`$metadata.level = error`, 20:00Z to 09:05Z):

- The error line `Worker exceeded memory limit.` occurs five times, each on `POST /mcp` with its own request id and trace id and no tool name or run id: 2026-11-28T20:36:11Z, 23:48:54Z, 2026-11-29T00:04:30Z, 01:09:29Z and 01:37:05Z. None of the five request ids appears on a `prediction_step_timing` line, so those invocations produced no step line. A needle search for the message over 24-29 Nov returned only three hits (one each at 27 Nov 17:xx, 28 Nov 16:xx and 29 Nov 01:xx), so the unfiltered level query above, not that search, is the count for the window; 24-27 Nov was not enumerated.
- The 16 `batch_start` lines of the night windows (plus one at 20:36:34Z outside the cohort) carry timing notes that classify the call: 12 are owned initial starts (`keyed`, `claimChecks`, `preflights` 2, `manifestFilms` 5, 60 or 57 rows written); 2 are `joined` with `startPending` (23:49:16Z, 01:37:27Z; 0 rows written; a repeat of the same Task label that joined an unfinished start and returned `start_pending`); 1 is `joined` with `envelopeAnswer` (00:04:50Z; the stored ready envelope); 1 is `leaseRefused` (01:44:55Z, 13 rows written). Zero rows written alone does not give the shape; the notes do. The 20:36:34Z line is `joined` with `startPending` and belongs to the earlier cohort.
- The runs whose initial owned start has no step line are `d240a875` (run created 20:36:05.859Z), `871b33c3` (23:48:07.572Z), `4c6334b4` (00:03:50.505Z) and the run id `f5c3f5da` (no run row). Each of the first, second, third and fourth is followed within about 5, 46, 40 and an unknown number of seconds by an error line (20:36:11Z, 23:48:54Z, 00:04:30Z, 01:37:05Z). The pairing is by time only: the error lines carry no run id.

| Run | Run row | Manifest | After the error line | Outcome |
| --- | --- | --- | --- | --- |
| `d240a875` (outside the night cohort) | yes, source revision 1 | none | `joined`/`startPending` 20:36:34Z; 35 `batch_manifest` 409 to 20:40:25Z | `batch_complete` 200 20:41:02Z, `partial`/`api_error` |
| `871b33c3` | yes, source revisions 1 and 2 | none | `joined`/`startPending` 23:49:16Z; 18 `batch_manifest` 409 to 23:52:58Z | `batch_complete` 200 23:54:05Z, `partial`/`api_error`, 0 results |
| `4c6334b4` (control) | yes, source revisions 1 and 2 | present, ready by 00:05:00Z | `joined`/`envelopeAnswer` 00:04:50Z; `batch_manifest` 200 from 00:05:00Z | `complete`, 6 results |
| `f5c3f5da` | none in `prediction_run`, source head, manifest or outbox | none | `joined`/`startPending` 01:37:27Z; 34 `batch_manifest` 409 to 01:41:45Z | `batch_complete` 404 at 01:41:54Z; then `leaseRefused` start at 01:44:55Z |
| `33278242` (control for the fifth error) | yes | present | error at 01:09:29Z with no step line; no tool known | `complete` 01:09:58Z; document counts equal its three `batch_submit` lines |

Established: three runs ended without a manifest after an initial start that has no step line and a nearby memory-limit error, the manifest rows are written at the `manifest_ready` stage after the run save (see `src/enrichment.js`), and the Task then polled manifest 409s until it reported `api_error` (or a 404 for a run id that was never persisted). The 52 `batch_manifest` 409 lines of the night cohort are the 18 plus 34 polls of `871b33c3` and `f5c3f5da`, so their run attribution is complete; their reason code (`manifest_pending` against `manifest_unavailable`) is not in the lines and stays unknown. Not established: that the error terminated each of these invocations at that phase (the lines carry no run id; the fifth error hit a run that completed normally and `4c6334b4` completed after an error 11 s after its drain commit), which allocation exceeds memory, the Task prompt and label (not available to this pass; only the `taskRepeat`, `joined`, `startPending`, `envelopeAnswer`, `leaseRefused` notes were read), and whether the five older 16 Nov manifest-less runs share the cause. This is a correlation and hypothesis, not a proven causal phase. The memory-limit incident, its RCA and any fix are tracked in [AIR-630](https://trello.com/c/8r7iOhtj) per the owner's decision; this evidence report does not wait for it, does not implement it and does not reopen unrelated completed work.

## Throughput, performance, quality and operation counts

Owner-reported context: the silence after 07:20 Madrid (the last step line is 06:20:23Z) is the owner's Codex quota exhaustion, an external constraint, not a Worker failure and not evidence of healthy execution. A second interval, 01:44:55Z to 04:48:21Z, has no starts and no recorded reason in the data read; the Task registry was not read.

Denominators, 23:47:37Z to 06:20:23Z:

| Quantity | Value |
| --- | --- |
| Wall-clock between first and last night step | 6 h 33 min |
| Active cohort time (sum of created-to-completed of the 12 complete runs) | 91 min (5,460 s) |
| Start attempts | 15 initial owned starts (14 run rows plus the run id `f5c3f5da`, which has no run row and is reconstructed from its poll and complete lines) plus 1 distinct `leaseRefused` start at 01:44:55Z, so 16 attempts excluding the 3 same-label joins (`joined` repeats); the refusal's relation to the `f5c3f5da` lease is not established. Of the 15: 12 `complete`, 1 raw `running` (effectively interrupted, lease expired), 2 with no manifest (1 `partial`, 1 no run row) |
| Skipped Events / lease-refused starts in the window | 1 skipped outbox row; 1 `leaseRefused` start |
| Successful results | 65 (60 in complete runs); created 40, recalculated 25, failed 1 |
| Results per wall-clock hour / per active hour (complete runs only) | 9.9 / 39.6 |

Step timing, HTTP 200 only, wall ms at sorted index `floor(p*n)`, medians of calls and rows per line (R2 calls n, D1 queries n, D1 rows read and written), 2 Worker versions (`043813eb` on 238 lines, `dd1cde3d` on 55):

| Step | n | wall p50 / p95 | R2 calls p50 | D1 queries p50 | D1 rows read p50 | D1 rows written p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- |
| `batch_start` owned initial | 12 | 45,992 / 88,792 (maximum of 12) | 46 | 204 | 243,175 | 60 / 60 |
| `batch_start` joined, `start_pending` | 2 | 11,750 | 0 | 24 | 2,542 | 0 |
| `batch_start` joined, ready envelope | 1 | 1,317 | 0 | 8 | 2,545 | 0 |
| `batch_start` lease refused | 1 | 3,694 | 3 | 12 | 2,588 | 13 |
| `batch_manifest` | 91 | 783 / 1,519 | 0 | 5 | 1,287 | 0 |
| `batch_hold` | 27 | 3,749 / 9,302 | 3 | 19 | 2,267 | 3 / 22 |
| `batch_heartbeat` | 66 | 9,781 / 19,465 | 15 | 21 | 3,872 | 17 / 17 |
| `batch_submit` | 27 | 36,183 / 57,483 | 58 | 64 | 51,003 | 117 / 178 |
| `batch_complete` | 13 | 30,906 / 62,935 | 74 | 131 | 116,982 | 77 / 80 |

Owned initial starts take 17.0 to 88.8 s with identical operation counts (46 R2 calls, 202 or 204 D1 queries, 57 or 60 rows written), the two slowest being 87.2 s and 88.8 s; operation counts therefore do not explain the 88.8 s p95, which is a single observation, and no cause (time of day, request ordering, concurrent steps) was established. Comparison with the earlier R2-S5 baseline in the [second slice](air-591-functional-performance-readback-2026-11-28.md) (start p50 45,589 ms and 62 R2 calls; 23 Nov submit 41,746 / 59,684 and complete 49,020 ms on an older prompt) is descriptive: the cohorts differ in Worker version, mode, TTL and time of day, the prompt, fingerprint and taste-profile versions of the stored bodies are identical across the evening and the night cohort, and no causal claim is made.

Measured operations across all 293 night step lines (HTTP 200 and not), per successful result (65): 65 R2 calls, 129 D1 queries, 244 D1 statements, about 94,000 D1 rows read, 98 D1 rows written and about 1.07 MB read from and 0.06 MB written to R2. These are counts and byte volumes from the lines, not billing. The lines do carry R2 classes and verbs (293 lines, 16 flagged truncated, class operation sum 4,234 equal to the line `r2.n` sum): `get` 1,197 (diagnostics 496, `film_other` 588, `profile_version` 113), `put` 1,840 (`lease` 529, `diagnostics` 367, `run` 339, `film_other` 256, `run_latest` 169, `film_state` 128, `queue` 39, `events` 13), `list` 13, plus 1,184 `body` consumptions that count as calls in `r2.n` but are not storage API operations; no `head` or `delete`. Excluding body consumption that is 3,050 storage operations over 65 results, about 18.4 gets, 28.3 puts and 0.2 lists per result; by R2's published operation classes puts and lists fall in class A (1,853) and gets in class B (1,197). D1 `rowsRead` and `rowsWritten` are per-line sums from the same lines. Billed units, free allowances and the account's current usage are not in the lines, so no charge is estimated and billing stays OPEN.

Scope note (owner, 29 Nov): AIR-591 accepts the auxiliary-state migration, not research, prompt or model quality, which another coordinator owns. The quality observations below are descriptive, non-causal and non-gating; they are not a migration acceptance criterion and are not to be expanded here.

Quality (stored `confidenceAssessment`, the contract of `docs/reference/domain/prediction-confidence.md`; all assessments have status `evidenced`):

| Cohort | n | high | medium | low |
| --- | --- | --- | --- | --- |
| Evening pointers (18:58Z to 23:47Z) | 36 | 3 | 13 | 20 |
| Night pointers (from 23:47:37Z) | 65 | 9 | 29 | 27 |

Reported research access, from the audited Events packets (`details.success[].source.accesses`, the projection of the stored assessment as in the [AIR-560 S10 trial](air-560-s10-two-hour-trial-2026-11-21.md); caller-reported, not an independent proof that an article was read). Terminal packets of finished (`manifest_spent`) runs only; the 5 results of the raw-running `7ca1d37a` have no packet yet and are excluded, so their access is OPEN:

| Best reported access per committed prediction | Evening, 8 complete runs (32) | Night, 12 complete runs (60) |
| --- | --- | --- |
| any `full_text` | 30 (93.8%) | 60 (100%) |
| partial text without full text | 0 | 0 |
| search snippet only | 1 (3.1%) | 0 |
| no web source (metadata or model only) | 1 (3.1%) | 0 |
| missing projection | 0 | 0 |

Every night row has a source projection, so no comparison is left open for absent fields. For reference, the AIR-560 report records 14 of 33 (42.4%) full text for its R2 S5 baseline and 7 of 53 (13.2%) for S10 under another prompt and mode, so the current Work prompt cohort is confounded with those by prompt, mode, version and time; it is not an accuracy comparison and confidence is not accuracy. Stored `confidenceAssessment.coverage`, summed over the current bodies (36 evening, 65 night; all have it):

| Coverage count (sum) | Evening (36) | Night (65) |
| --- | --- | --- |
| mechanics asserted / supported | 66 / 66 | 140 / 140 |
| key applicable | 443 | 805 |
| key concrete / supported | 220 / 220 | 485 / 485 |
| key unknown | 223 | 320 |
| genre present / supported | 19 / 19 | 65 / 65 |

Concrete key dimensions are 49.7% of applicable ones in the evening and 60.2% at night, unknown 50.3% and 39.8%; genre is present on 19 of 36 and 65 of 65 bodies. This is the stored evidence structure of the confidence contract, separate from the access projection above, and shows no accuracy. Body size medians are 1,242 and 1,214 characters. The `predictionPromptVersion`, `fingerprintPromptVersion`, `fingerprintSchemaVersion` and `tasteProfileVersion` are 1, 1, 1 and 2 for all 101 bodies, and the trigger is `scheduled`. No mean absolute error against the owner's ratings was computed, since no ratings join was read. Actual lease headroom needs matching observed expiry and stage timings for a run; only `7ca1d37a` (lease expired by the owner-reported stop) and `6bb6a77d` (expired, recovered 23:47:50Z) have an expiry, and the observed lease-to-stop timings were not matched to the 12 minute lease in this pass, so headroom stays OPEN.

## Criteria after this slice

| Criterion | Status |
| --- | --- |
| Natural recovery of `6bb6a77d` and stage drain | Observed; the staged item is accounted for by `drained_json` (1 committed, 0 dropped) |
| Outbox, journal parity and one stop row per terminal run | PASS for the cohort since 21:00Z |
| Pointer, body, source and manifest digests; body run id and `committedAt` joined to the result | PASS (65 of 65; 14 of 14; 13 of 13) |
| Lineage of the 25 recalculations | PASS for the time-joined replaced versions listed; display fields not compared |
| Runs left without a manifest | Correlated with the memory-limit error at the initial start; causal phase, allocation and older runs OPEN; tracked in AIR-630 |
| Raw bytes, submitted-payload equality, the 142 historical identities | OPEN, unchanged (no frozen inventory available, no credential created) |
| Descriptive quality observations (access projection, coverage) | Retained as non-causal and non-gating; outside AIR-591 acceptance, owned by another coordinator |
| Billing, lease headroom, accuracy against ratings; owner acceptance; retirement | OPEN, owner-gated |

No acceptance is implied and no production data was changed.

## Reproducibility

- Cohort runs: `prediction_run` where `json_extract(document_json,'$.protocol') = 'batch_v2'` and `$.createdAt >= '2026-11-28T23:47:00Z'` (14 rows; upper bound is the T5 read at 2026-11-29T09:01:10Z, the latest run created 06:12:59Z). Recovery chain: runs created from 2026-11-28T21:40:00Z.
- Pointers: `prediction_pointer` where `updated_at >= '2026-11-28T23:47:37Z'` (65; the evening group is `updated_at >= '2026-11-28T18:58:00Z'` and before 23:47:37Z, 36). Results come from `$.submitted` of the run documents; the join of a pointer to its result is film id plus equality of `committedAt` and `updated_at`.
- Outbox since 21:00Z: `prediction_event_outbox` where `at >= '2026-11-28T21:00:00Z'` (17 rows); journal: three pages of `GET /api/events` (cursor paging, newest first) until the oldest item is before 2026-11-28T21:00:00Z, 60 items.
- Lineage join: `prediction_lineage` rows of the film with `replaced_at` within 120 s of the result `committedAt`.
- Telemetry: three bounded windows (23:47:37Z-02:00Z, 02:00Z-05:30Z, 05:30Z-09:05Z, `dry: true`, needle `prediction_step_timing`, 167, 54 and 72 lines, none capped); errors by `$metadata.level = error` over 20:00Z-09:05Z in three windows.
- Digest function: SHA-256 of the UTF-8 `JSON.stringify` of the key-sorted object (`src/prediction-d1.js`, `src/prediction-aux-d1.js`); mismatch counts are 0 for every check above.
