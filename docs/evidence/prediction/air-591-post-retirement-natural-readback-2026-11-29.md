# AIR-591 post-retirement natural readback and disposition recommendation (29 Nov 2026)

Scope: the scoped post-retirement verification requested on [AIR-591](https://trello.com/c/4QzVYakE) after the retirement deploy, plus an offline disposition recommendation. This is not a repeat of the migration or performance acceptance, not an RCA of [AIR-630](https://trello.com/c/8r7iOhtj), and not a model or prompt assessment. No Task, flag, lease, manual run, D1 write, R2 write, R2 DELETE or credential change.

## Readback

Sources, all read-only: `SELECT` on D1 `iptv`; GET of immutable prediction bodies and of three retained journal objects in R2 bucket `iptv` through the Cloudflare API connector; Worker telemetry with `dry: true`. No object of a retired family was listed or read. Film ids are not recorded.

Pins: retirement deploy 2026-11-29T12:15:00.921Z (coordinator). This read: marker, counts, the three runs, the six interrupted runs and the runner lease at 2026-11-29T18:28:43Z; body and journal GETs and the telemetry window closed at 2026-11-29T18:28:09Z (telemetry `to` equals that instant, `from` equals the deploy).

| Check | Result |
| --- | --- |
| Marker `prediction_aux_authority` | `d1`, generation 2 |
| Stage head | 0 items, 0 bytes, revision 108; `prediction_batch_stage` has 0 rows |
| Outbox | 960 `delivered`, 0 `pending`, 0 `quarantined`, 0 `superseded` |
| Source heads / manifests / pointers | 1136 / 863 / 5927 |

The three scheduled runs that completed `manifest_spent` after the deploy (`6c4ffc00`, `03afc1ad`, `48c65b1d`; tasks `task30`, `task45`, `task15`):

| Check | `6c4ffc00` | `03afc1ad` | `48c65b1d` |
| --- | --- | --- | --- |
| Completed (UTC) | 16:45:09.328Z | 17:04:53.433Z | 17:40:51.559Z |
| Counts created / recalculated / failed | 6 / 4 / 0 | 6 / 4 / 0 | 6 / 4 / 0 |
| Result entries | 10 | 10 | 10 |
| Source recomputed (`readSource`): ordered pieces parse, canonical SHA-256 equals the head, the revision byte length and the run's `sourceHash` / `sourceRevision` | yes | yes | yes |
| Manifest recomputed (`readManifest`): one piece, its length equals `part_index.pieces`, its digest equals SHA-256 of its text, segments rebuild the answer, `payload_digest` and `bytes` match that `JSON.stringify`, `manifestHash` equals the envelope and the run, `selected_ids` equals the film ids in order | yes | yes | yes |
| `created`: `submitted.committedAt` equals `prediction_pointer.updated_at`; body digest equals the pointer; `filmId`, `predictedRating` and `generatedAt` equal the pointer, the result and `committedAt`; body `runId` is this run | 6 of 6 | 6 of 6 | 6 of 6 |
| `recalculated`: exactly one `prediction_lineage` row within 120 s of `committedAt`; that version's body digest, `filmId` and `predictedRating` match the lineage row; body `runId` is not this run | 4 of 4 | 4 of 4 | 4 of 4 |
| Stop outbox row `delivered`, `event.at` equals `completedAt`, event id and `at` equal `document.event` | yes | yes | yes |
| Journal object id, `at`, created, recalculated and failed equal the outbox and the run; SHA-256 of the canonical stored `event_json` equals `payload_digest` | yes | yes | yes |

`prediction_current` has no row for these result films. A `created` result is bound to the current pointer by film id and `committedAt = updated_at`. A `recalculated` result is bound to the retained lineage version whose `replaced_at` is within 120 s of `committedAt` (one row each, 0 ambiguous). The current pointer of a recalculated film is a later object and was not used as that result's body.

`submitted.assessment` is a string on all 30 results. The body has no field of that name. `confidenceAssessment` on the body is a different string for 30 of 30, so this pass does not show that the submitted assessment text was preserved.

The Events reader (`GET` listing `events/items/`, `src/enrichment.js`) was not called. This session has no Cloudflare Access token, and that GET is not on the proven-none side-effect list, so the live reader projection is unread. Equality of the raw journal object with the outbox and the run document is not that projection.

Telemetry `prediction_aux_` on service `iptv` over the window above: 0 events. That is the available sign of no auxiliary refusal. It is not a trace of R2 calls, so absence of legacy-family access is not proven from logs. No retired key was read by this pass.

### Interrupted, recorded separately

Six runs updated after the deploy are `interrupted` with `lease_expired` (`59cb7b2c`, `e8269f3f`, `fe58a75e`, `e581443a`, `ca54095d`, `9cbbe569`). Each has a manifest row, no outbox row and no held stage item. Not investigated further.

`b91ca04e` is `running`, with a manifest and a source head, no outbox row and no held stage item. The runner lease document names that prefix and `expires_at` is 2026-11-29T18:03:24.783Z, before this read, so the lease was not live at 18:28:43Z. The writer lease is released (`expires_at` 0) and does not name the prefix.

## Disposition recommendation (no action taken)

Three separate owner choices. Nothing here deletes, lists or revokes, and no new credential is requested.

Frozen scope, from `scripts/prediction-aux-scope.mjs` (`prediction_aux` version 1), the four families only: singletons `enrichment/batch-stage.json` and `enrichment/event-outbox.json`, prefixes `enrichment/sources/`, `enrichment/batch-manifest/`, `enrichment/stop-events/`, `enrichment/start-events/`. The fence keys `enrichment/runner-lease.json` and `enrichment/writer-lease.json` are outside that set.

**Inventory identity, not the import plan.** [AIR-554 cutover](air-554-cutover-2026-11-24.md), capture 1 at 08:00:54-08:02:39 UTC on 24 Nov 2026: `consistent_fenced`, 2,286 objects, 41,322,440 bytes, aggregate SHA-256 `bf49c8d0ec7c31b9970ff72258882eff408c63ae57d6e8de01875e9e7d25206f`. Capture 2 (08:10:56-08:12:55 UTC) recorded the same aggregate and the same byte count. That aggregate is the identity of the scoped object listing. The import-plan digest is a different value, `58be1dd7bd88b4c930f1fb5d9c3dec563970d02df07933a1df12cebc1570ad45`, from `status --converted` at 08:02:50 UTC. This pass did not list the bucket, so it does not re-verify either digest.

A fresh listing is two blockers, not one. This session has no `R2_SNAPSHOT_*` loaded (an access blocker). A listing also needs an owner Read GO (an authorization blocker). No new credential is requested.

**Private copies.** The trees named by the handoff (`win-before`, `win-now`, `cold-1`, `aux-snapshot`, and the converted trees) were not on this machine. Presence and integrity were not checked, so none of them is certified and none is proposed for deletion. A converted tree is a verifiable backup only together with the capture `identity.json` (key, ETag, size, SHA-256 per object) and a re-hash of `tree/` against that file, which is the check `scripts/prediction-aux-cutover-production.mjs` names `tree_not_from_capture`. The tree alone, and a totals-only report beside it, are not that check. This pass did not run it.

**Roll-forward.** Serving state is D1 (`d1`, generation 2). There is no runtime R2 fallback and no re-import in this recommendation. Recovery of a lost D1 row would be a new owner-gated import from a verified private tree, not a read of the frozen bucket by the Worker.

**Credential.** The open [AIR-622](https://trello.com/c/cOVFfEYd) dry-run operator (`scripts/identity-evidence-family-b-dry-run.mjs`) loads the Object Read credential through `readCredentials` in `scripts/r2-snapshot-export.mjs` (the `R2_SNAPSHOT_*` names) and lists `admin/actions/discovery_identity_correct/v1/`, which is outside the auxiliary scope. [AIR-621](https://trello.com/c/xTwNtXbc) is Done and is not an open consumer. Revoking the credential would block a later AIR-622 read. It would not, by itself, remove the frozen image.

Owner choices, each independent:

1. Frozen image in the bucket: keep it, or delete the four families under a later GO that names the aggregate above. Keeping it leaves a readable pre-cutover copy. Deleting it removes that copy from the bucket only.
2. Private captures: keep all of them until a machine that holds them re-hashes a tree against its `identity.json`. Unseen trees are not certified and not deleted.
3. Object Read credential: keep it while AIR-622 may run another read, or revoke it under a separate GO once that card no longer needs it. The missing credential in this session is not that GO.
