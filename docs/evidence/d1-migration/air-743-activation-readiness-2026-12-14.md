# AIR-743 activation readiness (offline, 14 Dec 2026)

Scratch sqlite on the active chain. No production read or write.

## Envelope

`installWatermark` binds the approved pins inside its one batch: schema version, open Watchlist authority generation, wake `off` and generation, pointer version, cloudflare epoch, and empty watermark, handoff and acknowledgement. A pointer move before the inner read or before the batch refuses and leaves the wake `off`. The same for a moved schema version, authority generation or epoch. A competing activation that lands before the batch is `already_installed`; this call does not write again. `landed` requires the batch response to have proved every statement (`committed: true`). An uncertain response plus a capture that a competing call could have written is `unknown` (`compatible_unattributed`), even when the wake generation and watermark match. A proven own commit stays `landed` when later promotions add handoffs, receipts and move the watermark forward, as long as it stays between the approved pointer and the current pointer. A failure before any write, with the wake still `off` and no watermark, is `not_landed`. An unreadable readback, including a response with no result array, is `unknown`. `writes` is true only for `landed`, false for `not_landed` and `rejected`, and null when attribution is unknown. None of these retries.

`scripts/watchlist-discovery-activation.mjs` is the operator. It targets the production database `iptv` through the existing D1 REST adapter. `--status` is read-only and prints the operator digest. `--activate` requires that digest, `--target iptv`, `--confirm activate`, an `https` GO link and the nine `--expect-*` pins. This evidence did not run it.

## What the existing integrated tests already cover

`tests/watchlist-discovery-wake.mjs` installs the watermark and then `publishSnapshot` writes a handoff the summary reports as ahead. A promotion while the wake is `off` inserts no handoff (`src/watchlist-d1.js`, the insert is conditional on `capture`). Receipt recording, settlement, a refused old version and a replayed handoff are `tests/watchlist-discovery-ack.mjs` and `tests/watchlist-discovery-settle.mjs`. Coverage returns `absentProven: false` in `tests/watchlist-discovery-coverage.mjs`.

## Page cost

`recordPendingReceipts` finds the oldest pending handoff, reads the last receipt key and the last change key of that snapshot, and pages with `UNACKNOWLEDGED_PAGE`: one seek of `(kind, lid)` strictly after the last receipt. The writer inserts in that order and stops at the first failure, so the receipts of one snapshot are a prefix. SQLite 3.45.1 virtual-machine steps for that page, 25 changes, on one valid snapshot: 287 with an empty cursor, 373 after a 1,500-receipt prefix, 24 when the prefix covers every change (empty tail). The plan is `SEARCH c USING COVERING INDEX sqlite_autoindex_watchlist_change_1`. It does not scan `watchlist_change`.

Proof: `tests/watchlist-discovery-activation.mjs`.
