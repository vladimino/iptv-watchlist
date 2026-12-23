# AIR-1038: deletion of the two frozen Stage C copies in R2, 23 Dec 2026

**Verdict:** executed and read back.

**Used by:** [AIR-1038](https://trello.com/c/c1yCGzQT). Follows the [slice 2 deletion](air-996-personal-fact-records-deletion-2026-12-23.md) of AIR-996.

## Scope and authorization

Exactly `letterboxd/ratings/migration.json` (120 bytes, ETag `36cdfefb…`) and `letterboxd/ratings/run.json` (3495 bytes, ETag `59a0326a…`) in bucket `iptv`. The Product Owner answered `да` in the working chat on 23 December 2026 to the question naming these two objects.

## Readers

The Worker reads these keys from R2 only when the Ratings domain is not authoritative in D1. Production read after the deletion: Ratings `d1`/`open`, Stage C `open`. The operator script `ratings-domain-production` reads the R2 `run.json` only when the Ratings marker is not `d1`; it now finds nothing there.

## Execution and readback

- Before-image of both objects delivered to the owner in chat; not stored in the repository.
- Each object deleted by exact key after an ETag check, at 14:11:09 and 14:11:10 UTC.
- Readback by the same session: the `letterboxd/` prefix lists only `admissions/verified-films.json` and `display-exclusion.json`, neither in scope.

## Limits

A separate agent repeated the readback with list and head only: both keys absent, the same two objects left under the prefix. No HTTP sample or Worker log read was made. The throwaway script is not committed.
