# AIR-968: repeated schema probes, one catalog scan and operation-scoped reuse

19 Dec 2026. Read-only Analytics already recorded for production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`), window 18 Dec 2026 00:00–24:00 UTC, plus offline caller mapping and `EXPLAIN QUERY PLAN` on a scratch database built from `migrations/` through the current chain. No production SQL, write, sync, model, TMDB, Discovery, retry, lease, flag, Task, Access, migration or cutover. Billing was not called. Figures are sampled Analytics estimates, not billed totals.

Related: [AIR-968](https://trello.com/c/yKAZjbPV), [AIR-946](https://trello.com/c/HMHo39uc). Code baseline `origin/main` `53cc44d2` (includes AIR-965 #1702). Receipt-specific probes stay with AIR-965. `IDENTITY_SNAPSHOT_SQL` stays with AIR-967. Person domain writes stay with AIR-964. AIR-814 remains independent.

## 18 Dec sampled families in OPT-5 scope

The earlier scratch catalog had 1,012 `sqlite_master` rows. Sampled rows read divided by executions match one or two catalog scans of that size.

| Family | Executions | Rows read | Current owner path | Disposition |
|---|---:|---:|---|---|
| Discovery table inventory | 20,032 | 40.58M | `src/discovery-authority.js` `readAuthority`; previous SQL was two `SCAN sqlite_master` | One scan. A Discovery read that opens and closes the authority reuses the positive inventory on a local scope. Write-path repeats stay one scan each: attaching `gateReuse` to the Discovery operation env would also reuse the Film/Person writer gate through `admitDiscoveryFilms` |
| Eight-name acknowledgement catalogue | 20,059 | 20.32M | `src/watchlist-discovery-ack.js` `readAckSchema` | Positive complete catalogue reused inside an existing scope, and inside one `recordPendingReceipts` / `settleReadyReceipts` operation. Wake mode, generation and watermark stay fresh |
| Watchlist wake catalogue | 17,951 | 18.18M | `src/watchlist-d1.js` `readDiscoveryWake` and the wake check inside `readAckSchema` | Positive exact objects reused when a scope is already present. `publishSnapshot` reads the catalogue once per promotion. Mode and generation stay fresh |
| Random admission pick | 538 | 16.08M | `ORDER BY random()` in `src/canonical-discovery-admission-producer.js` and `src/discovery-unified-admission.js` | Retain. Plan uses the admission identity index plus a temp B-tree for `random()`. Changing the sample would change fairness |
| Enrichment capability | 13,131 | 13.39M | `src/catalog-enrichment-store.js` `CAPABILITY_SQL` | Retain remaining. Positive reuse already exists inside drain `gateReuse`; the control row stays fresh |
| Film/Person table inventory | 12,685 | 12.85M | `src/film-person-authority.js` | Retain remaining. Positive reuse already exists; marker, fence and baseline stay fresh |
| Enrichment state INSERT/UPDATE | 10,859 + 8,425 | 12.60M + 11.60M | Catalog Enrichment state checks | Retain here. AIR-814 owns Enrichment; this slice does not change those writers |
| Identity-evidence fence status | 5,096 | 10.33M | `src/identity-evidence-fence.js` `readFenceStatus`; previous SQL was two catalog scans | One scan of the matching table names, then the same LIKE counts. A ready answer is reused when a scope is already present. The historical Letterboxd claim operator refuses a `SUM`/`CASE` rewrite |
| Person object catalogue | 7,623 | 7.72M | `src/canonical-person-key.js` | Retain remaining. A complete answer is already reused; Person writes stay with AIR-964 |

Families named on the card but absent from the 18 Dec top-12 by rows read — residual archive count, state/runnable counts, `published_epg_show` full reads/deletes, bulk `film_external_id` lookups, health/monitor polls — were below 7.72M that day. Archive-count work already delivered in #1571/#1688 was not repeated. Disposition: not material on that window, or unknown beyond the top-12.

Open PRs at inspection: #1705 AIR-967, #1704 AIR-964 evidence, #1703 AIR-969 evidence, #1701 AIR-764 G8, #1700 AIR-951 docs, #1698 AIR-896, #1647 AIR-720, plus stale #1228/#1226/#1225/#1219. None of those diffs was the Discovery inventory, Watchlist wake catalogue or fence-status statement. #1702 AIR-965 merged to `main` as `53cc44d2` and was left untouched.

## What changed

The Discovery inventory `UNION ALL` and the fence-status pair of scalar `COUNT(*)` subqueries each scanned `sqlite_master` twice. Each now scans once and returns the same names or counts. The fence probe lists the matching table names; `readFenceStatus` applies the previous `LIKE` prefixes. A `SUM`/`CASE` one-row rewrite is not used: the historical Letterboxd claim operator audits SELECT lists and refused that statement as `read_unaudited_statement`.

A complete installed Discovery schema, a ready fence schema, a complete acknowledgement catalogue and an exact wake object set only move forward. Those positive answers are kept for the existing 5 s operation-scoped `gateReuse` TTL. Absent, partial, malformed and unreadable answers are not kept. Without a scope the behaviour stays a fresh probe, except for the local read/ack scopes above.

The Worker `fetch` and `scheduled` handlers, `advanceDiscovery` and `runDiscoveryWorkflow` do not attach `gateReuse`. `createGateReuse()` also enables Film/Person writer-gate reuse, and this slice does not change that fence. Marker, transfer, generation, wake mode and the Enrichment control row stay fresh reads. Write batches still assert their fences.

No new cache, registry, queue, flag or monitor.

## Tests

`tests/air-968-schema-probes.mjs` pins the previous two-scan plans, the new one-scan plans, identical Discovery inventory names, identical fence LIKE counts, acceptance of the fence name probe by the historical Letterboxd claim operator audit, reuse only with a scope, a Discovery film-admission read that inventories once, fresh marker/generation/hold, TTL expiry, absent and partial schemas, fence ready/absent/damaged, acknowledgement reuse with a fresh malformed wake mode, an acknowledgement operation that does not leak a scope onto the caller env, and wake catalogue reuse across promotions. `tests/letterboxd-claim-historical-production.mjs` remains the operator apply proof. `tests/discovery-authority.mjs` pins that a status walk inventories `sqlite_master` once and that expiry during the closing marker read starts no transfer read.

Offline statement plans are not billed rows. Production effect is for a later natural window after deploy.
