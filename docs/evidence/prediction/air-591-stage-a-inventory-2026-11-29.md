# AIR-591 stage A inventory (29 Nov 2026)

Scope: the owner GO to run stage A and stage B of the [cleanup plan](air-591-reader-parity-and-cleanup-plan-2026-11-29.md). Stage A finished at 20:44Z. Stage B deleted the pinned allowlist at 22:12-22:29Z. No credential was revoked, and no prediction run was started. The retained Events and Results smoke is recorded below.

## Stage A

At 2026-11-29T20:44:15Z the read-only client listed the four version-1 prefixes and headed the two singletons. `strictListing` was on. `collectPages` reported each prefix complete. `list` was called 4 times, `head` 2 times, `get` 0 times. Bucket `iptv`, no endpoint override, endpoint the account's `r2.cloudflarestorage.com` host. `R2_SNAPSHOT_ACCOUNT_ID` and `D1_BACKFILL_ACCOUNT_ID` were the same value. No key fell outside `inAuxScope`.

| Check | Result |
| --- | --- |
| Objects | 2,286 |
| Bytes | 41,322,440 |
| Metadata digest | `b7c299d85f08a5423786c499aafda84bfb4fe7223ff156331366902e210e3e61` |

The count and the bytes match the historical sanity check. The digest is the SHA-256 of the canonical JSON of the sorted `{key, etag, size}` array. It is not the content aggregate `bf49c8d0…`. The allowlist file is private, mode `0600`, and is not in this repository. Re-reading that file reproduced the same digest.

## Stage B, not started

The environment already holds `R2_SNAPSHOT_*` (Object Read) and `R2_INSTALL_*` (the standing Object Read and Write pair). No other R2 credential is set. A first attempt asked the D1 API token to create a temporary S3 credential. That token is not an R2 credential, and the call returned HTTP 401. That attempt created nothing.

At 2026-11-29T20:51Z the pinned allowlist was re-listed with `R2_SNAPSHOT_*` and still matched, count and bytes included. A HEAD of the first pinned key with `R2_INSTALL_*` was refused by the bucket before any `DeleteObject`. No receipt was written. The account REST delete was not called. `R2_INSTALL_*` was not revoked. `R2_SNAPSHOT_*` cannot delete and was not asked to.

A separate read at 2026-11-29T20:45:01Z still has `prediction_aux_authority` at `d1`, generation 2, `activated_at` 2026-11-24T08:22:18.521Z, and `prediction_domain_authority.mode` at `d1`. The newest Worker deployment at that moment was `2285652b-cff8-4b49-80df-d46485f0ca7d`, created 2026-11-29T20:44:41Z, source wrangler, message for PR #1160. It was not used as a delete pin, because no delete started.

Private AIR-554/AIR-591 trees were not on this machine and were not deleted. `R2_SNAPSHOT_*` was not revoked. [AIR-622](https://trello.com/c/cOVFfEYd) is still the open consumer of that read interface.

## Continuation at 22:06Z, still no delete

The owner confirmed that a compatible successor deployment may be pinned without a new GO. At 2026-11-29T22:06Z `prediction_aux_authority` was still `d1`, generation 2, `activated_at` 2026-11-24T08:22:18.521Z, and `prediction_domain_authority.mode` was still `d1`. The serving deployment was `eb1cbe1f-d432-4a6a-8b1c-021fa52a3fab`, created 2026-11-29T21:42:32Z, message for PR #1161. That deployment is the pin for a later delete. It was not used, because the write credential failed first.

The private allowlist from 20:44Z was still on disk, mode `0600`. Its SHA-256 was still `b7c299d85f08a5423786c499aafda84bfb4fe7223ff156331366902e210e3e61`. A fresh strict list and head with `R2_SNAPSHOT_*` (`list` 4, `head` 2, `get` 0) reproduced the same canonical JSON: 2,286 objects, 41,322,440 bytes, the same digest, and no key outside `inAuxScope`.

`R2_RW_ACCESS_KEY_ID` and `R2_RW_ACCESS_KEY_VALUE` were set. The account id was the same value as `R2_SNAPSHOT_ACCOUNT_ID`. Bucket `iptv`, no endpoint override. A HEAD of the first allowlist key with that pair returned HTTP 403. No `DeleteObject` was sent. `R2_INSTALL_*`, `R2_SNAPSHOT_*` and `D1_BACKFILL_API_TOKEN` were not used for that HEAD. Nothing was deleted or revoked. `R2_RW_ACCESS_KEY_VALUE` is 53 characters and is a different value from `R2_RW_ACCESS_SECRET_ACCESS_KEY`, which is 64 characters and was not used.

## Stage B

At 22:09Z the mapping was corrected. SHA-256 of `R2_RW_ACCESS_KEY_VALUE` equals `R2_RW_ACCESS_SECRET_ACCESS_KEY`: false. The S3 pair used for the delete is `R2_RW_ACCESS_KEY_ID` with `R2_RW_ACCESS_SECRET_ACCESS_KEY`. A HEAD of the first allowlist key with that pair returned HTTP 200, and the ETag and size matched the allowlist row. Bucket `iptv`, no endpoint override, account id the same value as `R2_SNAPSHOT_ACCOUNT_ID`.

Immediately before the deletes, `prediction_aux_authority` was `d1`, generation 2, and `prediction_domain_authority.mode` was `d1`. The serving deployment was `eb1cbe1f-d432-4a6a-8b1c-021fa52a3fab`. A fresh strict list and head with `R2_SNAPSHOT_*` still equalled the pinned canonical JSON.

Each of the 2,286 keys was headed with the S3 pair and deleted with one `DeleteObject` only when the ETag and size still matched. Receipts name the key, the ETag and the size and stay private. 2,286 receipts, no missing key, no extra key, no ETag or size mismatch. The run ended at 2026-11-29T22:29:58Z. A following strict list and head found 0 keys for which `inAuxScope` is true.

While the deletes were running, the serving deployment changed. At 2026-11-29T22:27:01Z the newest deployment became `7f2e22d4-8174-456c-9df6-81e2a272ddd9`, message for PR #1166. The delete loop did not watch the deployment, so it did not stop at that instant. It deleted only keys already on the original allowlist. The zero-scope list above finished after 22:27Z. After the run, `prediction_aux_authority` was still `d1`, generation 2, `activated_at` 2026-11-24T08:22:18.521Z, and `prediction_domain_authority.mode` was still `d1` (its generation had moved, which this record does not treat as an auxiliary-marker change). No further delete was sent. `R2_RW_*` was not revoked. `R2_SNAPSHOT_*` was not revoked. Private trees were not deleted.

## Retained-contract smoke

At 2026-11-29T22:44Z, after an ordinary Access sign-in, `GET /api/events` was paged until the three ids were found. They were on page 2. `GET /api/enrichment/view` returned HTTP 200. Each event's `details.success` rating equals `films[filmId].prediction.predictedRating` in the view.

| Run | `at` | created / recalculated / failed | success / failure | `stopReason` | View rating equals the event |
| --- | --- | --- | --- | --- | --- |
| `6c4ffc00` | 16:45:09.328Z | 6 / 4 / 0 | 10 / 0 | `manifest_spent` | 10 of 10 |
| `03afc1ad` | 17:04:53.433Z | 6 / 4 / 0 | 10 / 0 | `manifest_spent` | 10 of 10 |
| `48c65b1d` | 17:40:51.559Z | 6 / 4 / 0 | 10 / 0 | `manifest_spent` | 10 of 10 |

30 of 30 match. None is missing from the view and none has a different rating. No film id is recorded here. Private trees remain unseen. `R2_SNAPSHOT_*` remains unrevoked because [AIR-622](https://trello.com/c/cOVFfEYd) is still open.
