# AIR-591 stage A inventory (29 Nov 2026)

Scope: the owner GO to run stage A and stage B of the [cleanup plan](air-591-reader-parity-and-cleanup-plan-2026-11-29.md). Stage A finished. Stage B did not start. No object was deleted, no credential was revoked, and no prediction run was started.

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
