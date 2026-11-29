# AIR-591 reader parity and the cleanup plan (29 Nov 2026)

Scope: the handoff after the owner decision on [AIR-591](https://trello.com/c/4QzVYakE) to delete the frozen auxiliary image and the private AIR-554/AIR-591 artifacts, with no rollback copy. This record is the reader check and the plan. It does not delete, list the bucket, or revoke a credential.

Read at 2026-11-29T20:11-20:12Z. `GET /api/events` (first page, HTTP 200) and `GET /api/enrichment/view` (HTTP 200) through the owner's Access session. A `SELECT` re-read of the thirty current pointers in the same window. No new prediction run, no write.

## Reader parity

The three terminal events are on the first events page. Each `id`, `at`, `created`, `recalculated`, `failed`, `added` and `updated` equals the stored run and the stop outbox from the [post-retirement readback](air-591-post-retirement-natural-readback-2026-11-29.md). `stopReason` is `manifest_spent`. `details.success` has 10 films and `details.failure` is empty.

| Run | `at` | created / recalculated / failed | `details.success` | In the view, rating equals the event |
| --- | --- | --- | --- | --- |
| `6c4ffc00` | 16:45:09.328Z | 6 / 4 / 0 | 10 | 10 of 10 |
| `03afc1ad` | 17:04:53.433Z | 6 / 4 / 0 | 10 | 10 of 10 |
| `48c65b1d` | 17:40:51.559Z | 6 / 4 / 0 | 10 | 10 of 10 |

For all 30, `details.success` carries the same `filmId`, `rating` and `status` as `eventFilms.success` on the run. The same `SELECT` still has `prediction_pointer.updated_at` equal to `submitted.committedAt` and `predicted_rating` equal to that rating, so none of the thirty has been replaced since the committed version was identified. The view has no `runId`, `generatedAt` or content hash, so it cannot name the version by itself. The rating match plus the unchanged pointer is the version binding. A film the view does not carry, or whose rating had moved, would have been counted apart. There were none.

The original submit request is still not available. Body digests (30 of 30 at 18:28Z) and sidecar reads (30 of 30 at about 19:30Z) stay the earlier observations. They were not repeated in this pass.

## Cleanup plan (not executed)

Owner result: delete the obsolete frozen auxiliary image and the private AIR-554/AIR-591 artifacts. Do not keep another rollback copy. Revoke the temporary migration credential only after no live consumer remains. One GO covers the holdpoints below. This handoff is not that GO.

**In scope for a later delete, only after a fresh inventory.** Bucket `iptv`. Scope version 1 from `scripts/prediction-aux-scope.mjs`: singletons `enrichment/batch-stage.json` and `enrichment/event-outbox.json`, prefixes `enrichment/sources/`, `enrichment/batch-manifest/`, `enrichment/stop-events/`, `enrichment/start-events/`. The historical baseline is capture 1 and capture 2 of [AIR-554](air-554-cutover-2026-11-24.md): 2,286 objects, 41,322,440 bytes, identity aggregate `bf49c8d0ec7c31b9970ff72258882eff408c63ae57d6e8de01875e9e7d25206f`. That baseline is not a delete list. The import-plan digest `58be1dd7bd88b4c930f1fb5d9c3dec563970d02df07933a1df12cebc1570ad45` is not the identity aggregate.

**Read GO still required before any list.** This session has no `R2_SNAPSHOT_*` loaded. The bounded request, not run here: `node scripts/r2-snapshot-export.mjs --plan --output <private empty dir> --scope prediction-aux`, then the export and `--verify --scope prediction-aux` from the [snapshot runbook](../../runbooks/r2-snapshot-export.md), with the existing Object Read credential. Record count, bytes and the identity aggregate. Stop if the scope kind is not `prediction_aux` or the digest is not the current scope definition.

**Delete, only after that verify and the GO.** Delete exactly the keys on the fresh allowlist. No other key. There is no delete command in the auxiliary scripts, and this plan does not add one. The GO has to name the delete client. A mismatch, a key outside the four families, or an answer that is not a confirmed delete stops the run with nothing further removed. After the deletes, list the same scope and require zero keys. Read `prediction_aux_authority` before and after: it stays `d1`, generation 2. Do not touch runner or writer lease keys, prediction bodies, assessment sidecars, `events/items`, deferred-start receipts, diagnostics, D1 rows, other domains, shared tooling, Tasks, flags, schema or Access.

**Private paths.** `win-before`, `win-now`, `cold-1`, `aux-snapshot` and the converted trees are not on this machine. The owner deletes those AIR-554/AIR-591 trees on the machine that holds them, each named directory only, not the parent and not another capture. This pass cannot see them, so it cannot certify that they are gone.

**Credential.** The temporary Object Read credential is the token loaded as `R2_SNAPSHOT_*` by `readCredentials` in `scripts/r2-snapshot-export.mjs`. The same variable names do not prove it is the token AIR-554 used, or the token [AIR-622](https://trello.com/c/cOVFfEYd) still needs. AIR-622 is open and its dry run lists a different prefix with that interface. Revoke only after the AIR-622 coordinator says that read is finished or has a replacement token. Do not revoke a credential another job still uses. No new backup is taken for rollback.
