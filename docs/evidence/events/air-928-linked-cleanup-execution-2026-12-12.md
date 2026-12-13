# AIR-928: linked per-tick Events retired (D1 and R2), execution, reconcile and feed readback

12 December 2026 (UTC; the owner's GO was recorded 22:48Z / 23:48 Madrid). Execution evidence of the second stage of the owner decision on [AIR-928](https://trello.com/c/hrNpgTQ9) (variant B). The first stage ([R2 cleanup of the unlinked objects](air-928-r2-cleanup-execution-2026-12-12.md)) removed 2,786 unlinked per-tick objects; this stage retired the **44 linked** ones: the D1 archive rows and the R2 objects, in one pass. Exact identities, backups and receipts stay in private files outside the repository and are not recorded here.

## Approval provenance and inputs

- Owner GO: the Controller's [comment of 12 December 2026 22:48Z](https://trello.com/c/hrNpgTQ9#comment-6b1dcf4649b565b587ebeafe) (the owner's «разрешаю» in the Controller chat), one complete pass: premises check, one D1 apply, then only after a proven `applied` one R2 apply, final reconcile of both systems and a feed readback. The exhausted GO was used once.
- Delivered tools: the D1 operator `scripts/events-per-tick-d1-retire.mjs` ([PR #1477](https://github.com/vladimino/iptv-watchlist/pull/1477), review PASS at its exact head, merge `e6731561`, post-merge CI/CD 4/4) and the R2 tool `scripts/events-per-tick-r2-cleanup.mjs` v2 ([PR #1466](https://github.com/vladimino/iptv-watchlist/pull/1466)). The checkout was the delivered `main` commit.
- Cohort: 44 per-tick `catalog_enrichment` archive Events (a D1 `event_record`, `event_legacy_key` and `event_import_manifest` row each, no children), pinned by a cohort digest. The 44 R2 bodies were backed up privately and their SHA-256 matched the cohort before any write.
- R2 manifest: the 44 deletion rows and a retained set of **2,221** = the earlier pinned retained 2,265 minus these 44 (the tool refuses a manifest whose retained set overlaps the deletion set).

## Premises (read only, before the first write)

Production `iptv` identity verified. Events authority `r2`/generation 0, schema 73; `event_record` 2,178 / legacy keys 2,178 / manifest rows 2,181; cohort 44/44/44, no references, sources, publications, exceptions or dispositions; 965 objects. R2 dry-run: preflight ok, 2,277 listed = 44 + 2,221 retained + 12 additions since the earlier reconcile, all 12 of other types (watchlist/ratings sync, discovery, canonical producer, EPG), none per-tick shaped, so no competing writer of the retired type exists. No importer ran.

## Execution

| Step | Result |
|---|---|
| D1 apply (400 request and 15 minute bounds, fresh private receipt and before-image, Time Travel bookmark read first) | One dispatch of one `{sql}` request (36 statements), 183 requests, read-back `applied`, no send error, no diffs, exit 0. |
| R2 apply (only after `applied`) | 44 deleted, 140 requests, `complete`: 44 absent, 0 changed, retained 2,221 of 2,221 exact, `events/pub/` 0, 12 additions untouched. |
| Final read-only reconcile, both systems | D1 `applied` (no diffs); R2 `complete`. |

No retry, no STOP condition, no cohort extension. Flags, Scheduled Tasks, leases, Access, schema and the importer were not touched.

## D1 before and after

| Measure | Before | After |
|---|---|---|
| `event_record` / legacy keys | 2,178 / 2,178 | 2,134 / 2,134 |
| `event_import_manifest` rows | 2,181 | 2,137 |
| `catalog_enrichment` archive rows | 44 | 0 |
| max seq | 2,178 | 2,178 (counter unchanged) |
| authority | `r2` generation 0 | `r2` generation 0 |
| schema objects (guard restored byte for byte) | 965 | 965 |

## Feed readback (real `GET /api/events`, read-only route)

Paged by cursor, 112 pages of 20, **2,233 events** (equal to the number of R2 objects), 0 HTTP errors, no `catalog_enrichment` event in the feed. Server response time per page from the executor container, two full passes: first page 2.6-3.1 s, p50 about 6.4 s, p95 8.3-8.5 s, max 9.7-10.8 s. There is no measurement from before this stage, so no speed-up is claimed; page latency remains the separate C2 concern. Two earlier passes of this readback showed one HTTP 400 `Invalid cursor` after the last page: that was a defect of the reading script (an empty last cursor shifted its parsing), not of the feed; a pass with the corrected parser ended on a 13-event page without a cursor.

## Residual

Code rollback does not revert D1 or R2 data; recovery would use the private before-image and Time Travel bookmark under a separate procedure. The Events importer must still exclude the per-tick type (stage one of AIR-928); the cleanup of its history is now complete in R2 and D1.
