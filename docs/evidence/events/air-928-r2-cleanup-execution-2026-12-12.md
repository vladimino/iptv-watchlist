# AIR-928: R2 cleanup of the unlinked Catalog Enrichment per-tick Events, execution and feed readback

12 December 2026 (UTC). Execution evidence of the first stage of the owner decision on [AIR-928](https://trello.com/c/hrNpgTQ9) (variant B: physically clean R2 and the already imported D1 archive cohort; no read filter, tombstone or new table). This stage removed the **unlinked** per-tick R2 objects only. The 44 linked objects (R2 plus the D1 archive batch) are not part of it and remain. Aggregates only: no key, id, ETag, digest of an object, body or credential appears here; the exact identities stay in private local artifacts outside the repository.

## Cutoff and inputs

- **Cutoff: 2026-12-12T13:04:00Z.** Accepted on the card after [AIR-927](https://trello.com/c/E0KJgZg5) was Done (native prerequisite 1/1); the last R2 upload of a per-tick object was 10:55:12.081Z, and the strict inventory taken at the cutoff listed 5,051 objects: 2,830 per-tick, 2,221 other-type, 0 ambiguous, 0 unreadable, 0 episode reports, `events/pub/` empty. See the [read-only inventory](air-928-per-tick-cohort-inventory-2026-12-12.md) for the method and the comparison with the 08:41Z baseline (90 added, 0 gone, 0 changed).
- **Split:** 2,786 unlinked per-tick (no D1 archive row, manifest row or legacy key) = the deletion set; 44 linked per-tick (the oldest, 28-30 November) = a D1 `catalog_enrichment` archive row, manifest row and legacy key each, matched one by one on id, key, ETag, size, digest and time (44 of 44 exact, 0 children); 2,221 other-type retained. The remaining 2,265 objects (2,221 + 44) are the pinned retained set.
- **Tool:** `scripts/events-per-tick-r2-cleanup.mjs` (`events-per-tick-r2-cleanup/2`, [PR delivered inert](https://github.com/vladimino/iptv-watchlist/pull/1466)), reviewed PASS at its exact head before use; the [runbook](../../runbooks/events-history-import.md) records its bounds. Account SHA-256 pin, bucket `iptv`, no endpoint override, no retries, one process.
- **Backup:** all 2,786 object bodies were read with `If-Match`, checked on length and SHA-256 against the inventory, archived privately and handed to the owner outside the executor container; the archive was extracted and all 2,786 hashes re-verified before the first DELETE.

## Approval provenance

- First run: the owner's GO recorded on the card by the Controller in the [comment of 12 December 2026 16:00Z](https://trello.com/c/hrNpgTQ9#comment-6b1d6f996b4020e715b1e8af) (the owner's «да» in the Controller chat after PR #1466 was accepted and delivered).
- Second run (the remaining 270): the owner's «Продолжай» in the executor chat, answering the executor's request for a GO on the remainder, reported on the card in the [comment of 12 December 2026 18:42Z](https://trello.com/c/hrNpgTQ9#comment-6b1d959ca1fc2637ba3de7cb). The Controller did not see that private chat; the provenance is stated here, not reconstructed.

## Execution

| Run | Manifest | Result |
|---|---|---|
| 1 (apply, about 16:03-16:33Z; all times in this record are UTC) | 2,786 unlinked, 8,558 request ceiling, 30 minute external cap | Stopped by the external cap (exit 124) after 2,516 deletions at about 80 per minute: a correct STOP, not a failure of the tool. A private receipt was written; no DELETE was repeated. A read-only reconcile found `partial`: 2,516 absent, 270 present with the exact original ETag and size, 0 changed, retained 2,265 exact, 5 legitimate additions (all other-type). The time estimate of the envelope was wrong (three sequential requests per key made the run about 35 minutes), not the request budget |
| 2 (apply, remaining 270) | Subset of the original manifest, 270 keys, 1,100 request ceiling, 15 minute internal and external caps | Preflight ok, 270 deleted, 818 requests, readback ok |

Final read-only reconcile against the **original** manifest: `complete`. 2,786 of 2,786 absent, 0 changed, retained 2,265 of 2,265 exact (0 missing, 0 changed), `events/pub/` 0, 5 legitimate additions since the cutoff, all classified `other_type` by the strict classifier and left untouched. The 44 linked objects were not touched.

## D1 before and after (read only)

Production `iptv` identity verified before each read. Before the first DELETE, after run 1 and after run 2 identically: Events authority `r2` generation 0; `event_record` 2,178 rows, all `archive`, of which 44 `catalog_enrichment` (28-30 November); `event_import_manifest` 2,178 `imported` plus 3 `evidence`; `event_publication` 0 for the type; the importer was not run. No D1 write, DDL, flag, Scheduled Task or lease operation was made.

## Feed readback (real `GET /api/events`, no synthetic events)

After run 2, with the owner's Cloudflare Access sign-in (read-only route, [read side effects](../../reference/api/read-side-effects.md)): the whole feed was paged by cursor, 114 pages of 20, **2,273 events**, 0 HTTP errors, no cursor cycle, 3 repeated ids (the same 3 ids that the inventory showed duplicated among other-type objects, not per-tick). By type: enrichment 1,197; discovery 626; watchlist 133; ratings 98; started 73; epg 72; canonical_producer 24; **catalog_enrichment 44 (exactly the linked 44)**; catalog_posters 4; unstarted 2. By type, no other per-tick Event remains in the feed. The feed observation (2,273 entries, taken after run 2 as a moving paged read) and the strict reconcile snapshot (2,265 pinned retained objects plus 5 additions, a listing of R2 objects) are different snapshots of different views; no exact identity equality between them is inferred.

Server response time per page, measured from the executor container: first page about 3.2 s, p50 about 6.1 s, p95 about 8.5 s, max about 8.8 s. This is a measurement: there is no comparable measurement taken before the cleanup, so no speed-up is claimed. The latency is a separate problem (the page is assembled from R2 reads) and is not closed by this cleanup.

## Not done

The linked 44 (R2 objects and the D1 archive rows) are retired later under a separate reviewed envelope; the importer stays blocked until then ([runbook](../../runbooks/events-history-import.md)). Documentation: [deployment runbook](../../runbooks/deployment.md) step 4 now states that an old pinned writer may finish publication after the initial deploy and that the check after the proven drain stays mandatory.
