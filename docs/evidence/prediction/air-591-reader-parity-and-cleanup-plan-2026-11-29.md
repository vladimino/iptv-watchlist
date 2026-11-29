# AIR-591 reader parity and the cleanup plan (29 Nov 2026)

Scope: the handoff after the [owner decision](https://trello.com/c/4QzVYakE#comment-6b0c8546e910f1689b8ebf90) on [AIR-591](https://trello.com/c/4QzVYakE) to delete the frozen auxiliary image and the private AIR-554/AIR-591 artifacts, with no rollback copy. This record is the reader check and the plan for one later GO. It does not delete, list the bucket, or revoke a credential.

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

The owner decision is to remove the frozen image and the private migration artifacts, and not to keep a rollback copy. Predictions keep running. The runner and writer leases are not frozen and are not deleted. This document is the package for one GO with two stages. It does not perform either stage.

Live read at 2026-11-29T20:18:42Z: `prediction_aux_authority` is `d1`, generation 2, `activated_at` 2026-11-24T08:22:18.521Z. `prediction_domain_authority.mode` is `d1`. The retirement code is the deployed `main` after [PR #1126](https://github.com/vladimino/iptv-watchlist/pull/1126).

**Scope.** Bucket `iptv` only. Version 1 from `scripts/prediction-aux-scope.mjs`: singletons `enrichment/batch-stage.json` and `enrichment/event-outbox.json`, prefixes `enrichment/sources/`, `enrichment/batch-manifest/`, `enrichment/stop-events/` and `enrichment/start-events/`. A key is in scope only when `inAuxScope` is true. Lease keys are not in that function and are not listed. The historical content aggregate, from capture 1 and capture 2 of [AIR-554](air-554-cutover-2026-11-24.md), is 2,286 objects, 41,322,440 bytes, `bf49c8d0ec7c31b9970ff72258882eff408c63ae57d6e8de01875e9e7d25206f`. That is a content hash of the objects. It is not a delete list, and it is not the same kind of value as a digest of keys and ETags. The import-plan digest `58be1dd7bd88b4c930f1fb5d9c3dec563970d02df07933a1df12cebc1570ad45` is a third value and is not used here.

**Stage A, inventory only.** Use the existing read-only client in `scripts/r2-snapshot-export.mjs` (`list` and `head` only). Do not run `--output`, `--verify` or `fenceAgainst`: that path downloads a private copy and compares the runner and writer lease ETags, and a live lease change would fail the cut even when no retired key moved. For each of the four prefixes, follow `continuation-token` until the page has no next cursor. HEAD the two singleton keys. Drop any key for which `inAuxScope` is false. Sort the survivors by key. The allowlist row is `key`, `etag`, `size`. The metadata digest is the SHA-256 of the canonical JSON of that sorted array. It is not the historical content aggregate. Count and bytes are the sums of that array. If the count is not 2,286 or the bytes are not 41,322,440, stop and publish the difference. Do not delete. Do not GET object bodies unless the owner, in that same GO, asks for a content comparison, and then stream the hash and discard the bytes. No second private tree.

The read credential is the Object Read token loaded as `R2_SNAPSHOT_*` by `readCredentials` in that script. This session does not have it loaded, so stage A waits on the GO that says to load it. That token is not proven to be the one AIR-554 used.

**Stage B, delete, only if stage A matched or the owner accepted the printed difference in the GO.** There is no delete in the repository scripts, and this PR does not add one. The operation is the account API `DELETE /accounts/{account}/r2/buckets/iptv/objects/{key}`, one key at a time, which is what `wrangler r2 object delete` calls. The credential is a new short-lived token with object read and write on the bucket `iptv` only, created for this stage and revoked when the readback below passes. It is not `R2_SNAPSHOT_*` and not the install writer. Before each delete, HEAD the key again. Delete only when the ETag and size still equal the allowlist row. Any other answer, including a missing key or an ETag that moved, stops the run. A response that is not a confirmed delete is reconciled by HEADing that same key: absent means the delete happened, still present with the same ETag means it did not and the run stops, a different ETag means it moved and the run stops. There is no prefix delete. After the last key, list the four prefixes and HEAD the two singletons again and require zero keys for which `inAuxScope` is true. Then read `prediction_aux_authority` again and require `d1` generation 2. Retained-contract smoke, reads only: `GET /api/events` still returns the three terminal events from the section above, and one prediction version object that was not on the allowlist still answers. No Task, flag, lease or prediction run changes.

**Private artifacts.** The names from the handoff are `win-before`, `win-now`, `cold-1`, `aux-snapshot` and the converted trees. This session cannot see them, so their presence and their machine are not verified. The owner deletes each named directory on the machine that holds it, and does not delete the parent directory or any other capture. No new copy is made.

**The temporary token.** It is the Object Read token behind the names `R2_SNAPSHOT_*`. The same names do not prove it is the AIR-554 token or the token [AIR-622](https://trello.com/c/cOVFfEYd) still uses. AIR-622 is open. Its dry run lists `admin/actions/discovery_identity_correct/v1/`, which is outside this scope, through the same `readCredentials`. Do not revoke `R2_SNAPSHOT_*` in the delete stage. Revoke it only after the AIR-622 coordinator says that read is finished or has its own token. The stage B token is revoked at the end of stage B and is not a substitute for that decision.
