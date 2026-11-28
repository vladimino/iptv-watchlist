# AIR-591 third slice: older journal-only identities, body and source digests, stage (28-29 Nov 2026)

Scope: the third L0 slice of [AIR-591](https://trello.com/c/4QzVYakE), after the [second slice](air-591-functional-performance-readback-2026-11-28.md). Sources: audited `GET /api/events` (owner's Access session, paged newest first), `SELECT`-only statements on D1 `iptv`, read-only GETs of immutable prediction bodies in R2 bucket `iptv` through the Cloudflare API connector, and Worker telemetry (`dry: true`). No Task, run, flag, lease, R2 or D1 write, no manual start. Film ids, bodies, run ids in full and tokens are not recorded.

Pins: journal paged at about 23:07 UTC on 28 Nov (88 pages, 1,757 distinct ids after de-duplication, oldest `at` 2026-10-09T18:04Z); D1 identities read at 23:09-23:16Z; stage, outbox and runs re-pinned at T4 = 2026-11-28T23:18:45Z.

## Older journal-only identities (classification)

Definition. Journal items of type `enrichment` older than the activation whose id is not an `event_id` of the 935 outbox rows: 196 items (the count of the second slice). They reference 160 distinct run ids (plain, `-progress-N` and similar forms) and 15 `enrichment-blocked-scheduled-<n>` ids that carry no run id. A per-form item breakdown was not re-derived in this pass.

- All 160 run ids that appear in these ids have a `prediction_run` document (160 of 160): 147 without `protocol` (pipeline versions 2 to 5 and earlier; statuses `complete`, `partial`, `interrupted`), 13 `batch_v2` and `complete`, created 2026-11-14T00:01Z to 2026-11-15T18:04Z. The last journal-only item is at 2026-11-15T18:08:12Z; none belongs to a run created after that, and none to the post-cutover cohort.
- The 13 `batch_v2` runs are the batch-v2 runs created before [ADR 0146](../../adr/0146-batch-v2-single-terminal-prediction-event.md) took effect, which, per that ADR, wrote `prediction-start-<runId>` and `enrichment-<runId>-progress-...` and kept previous Events unrewritten; their terminal card and start are historical Events.
- Classification: the items belong to runs of the pre-v2 and early batch-v2 formats (see [ADR 0167](../../adr/0167-retire-prediction-runner-v5.md), which keeps stored v5 runs and Events readable) or to the run-less blocked-scheduled notices, all older than the activation. They are not auxiliary-state faults; no outbox row is inferred from them. Which delivery records existed at the cutover was not read (R2 delivery records were not taken), so the reason why these identities have no outbox row stays an inference from run protocol and age.

## Immutable prediction bodies

For the 36 `prediction_pointer` rows with `updated_at >= 2026-11-28T18:58:00Z`, each `r2_key` was read with a GET of the R2 object (read-only). The connector returns the parsed JSON, so the SHA-256 was computed over the re-serialised body (`JSON.stringify`, UTF-8) and compared with `content_sha256`.

| Check | Result |
| --- | --- |
| Object readable | 36 of 36 |
| Body parses as JSON | 36 of 36 |
| SHA-256 of the body equals the pointer digest | 36 of 36 (0 mismatches) |
| The film id of the pointer occurs in its body | 36 of 36 |

This shows that each pointer's digest is the digest of the body it names, for the 32 results of the terminal runs and the 4 of the run that was open. It does not prove that the body is what the Task submitted (the submitted payload is not stored elsewhere), and the digest was reproduced from the parsed and re-serialised body, not from the stored bytes.

## Source and manifest

For the nine terminal runs of the 28 Nov cohort (8 `complete`, 1 `partial`), `SELECT`-only recomputation:

| Check | Result |
| --- | --- |
| `prediction_run_manifest` row present | 8 of 9 (the `partial`/`api_error` run has none) |
| `manifest_hash` equals the run document's `manifestHash` | 8 of 8 |
| `piece_count` equals the stored pieces | 8 of 8 |
| each `piece_digest` equals SHA-256 of its `text` | 8 of 8 |
| `selected_ids` equals the run document's `selectedIds` | 8 of 8 |
| source head: `current_revision` and `source_hash` equal the run document's `sourceRevision` and `sourceHash` | 9 of 9 |
| source revision: stored `bytes` equal the UTF-8 length of the concatenated pieces, `piece_count` equal | 9 of 9, 9 of 9 |

Not recomputed, with the reason: the manifest `payload_digest` is the SHA-256 of the serialised answer that `readManifest` reassembles from segments and sentinels, and the source `source_hash` is `sha256(value)` of the parsed object, not of the stored text (a plain hash of the concatenated pieces differs by construction; that is not a mismatch). Both are verified by the Worker on each read (`prediction_aux_corrupt` otherwise) and by `tests/prediction-aux-d1.mjs` and `tests/prediction-aux-worker.mjs`; there is no `prediction_aux*` log event from 24 Nov 09:08 UTC to 28 Nov 22:22 UTC (second slice), and `batch_manifest` read 200 in the cohort. An independent recomputation outside the Worker is OPEN.

## Stage, recovery and natural runs (T4)

- `prediction_batch_stage`: 1 row, unchanged since the second slice; outbox 935 `delivered`, 0 `pending`, 0 `quarantined`; pointer rows since 18:58Z: 36.
- Run `6bb6a77d` is still `running` in D1; no run document was created after 21:43:36Z. Telemetry from 22:22Z to 23:18Z carries one `prediction_ordering_reconcile` line and no `prediction_step_timing` or `prediction_aux` line. No natural start occurred in about 1.5 hours; the Task registry was not read, so the reason (schedule, owner action, quiet window) is not known.
- Therefore natural recovery of that run, the drain of the stage row and the first start after the cohort are **OPEN**; their trigger is the next natural start. They are not simulated and nothing was reset. A `running` document with a lapsed lease and its route projection `interrupted` are not themselves a recovery failure.

## Criteria after this slice

| Criterion | Status |
| --- | --- |
| Older journal-only identities | Classified (196 items; historical, outside the outbox contract); the delivery-record inference stays OPEN |
| Pointer digest equals body digest | PASS, 36 of 36 |
| Body equals the submitted content | OPEN (not provable from stored data) |
| Source head and manifest bindings, piece digests | PASS for the cohort as listed; independent recomputation of `payload_digest` and `source_hash` OPEN |
| Natural recovery and stage drain | OPEN (no natural start since 21:54Z) |
| Performance, quality, billing, actual lease headroom | OPEN, unchanged; the TTL ratios of the second slice are descriptive only |
| Retirement, frozen data, credential, private captures | Not started, owner-gated |

No acceptance is implied and no production data was changed.
