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

The plan's delete credential is a new short-lived bucket token, not `R2_SNAPSHOT_*` and not the install writer. Creating that temporary S3 credential through the D1 API token returned HTTP 401. The same token also returned HTTP 401 for a D1 query. The install writer was not used for a delete, and the account REST delete was not called. No key was removed. The temporary credential was not created, so there was nothing to revoke.

A separate read at 2026-11-29T20:45:01Z still has `prediction_aux_authority` at `d1`, generation 2, `activated_at` 2026-11-24T08:22:18.521Z, and `prediction_domain_authority.mode` at `d1`. The newest Worker deployment at that moment was `2285652b-cff8-4b49-80df-d46485f0ca7d`, created 2026-11-29T20:44:41Z, source wrangler, message for PR #1160. It was not used as a delete pin, because no delete started.

Private AIR-554/AIR-591 trees were not on this machine and were not deleted. `R2_SNAPSHOT_*` was not revoked. [AIR-622](https://trello.com/c/cOVFfEYd) is still the open consumer of that read interface.
