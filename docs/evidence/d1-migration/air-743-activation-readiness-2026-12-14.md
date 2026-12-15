# AIR-743 activation readiness (offline, 14 Dec 2026)

Scratch sqlite on the active chain. No production read or write.

## Envelope

`installWatermark` binds the approved pins inside its one batch: schema version, open Watchlist authority generation, wake `off` and generation, pointer version, cloudflare epoch, and empty watermark, handoff and acknowledgement. A pointer move before the inner read or before the batch refuses and leaves the wake `off`. The same for a moved schema version, authority generation or epoch. A competing activation that lands before the batch is `already_installed`; this call does not write again. `landed` requires the batch response to have proved every statement (`committed: true`). An uncertain response plus a capture that a competing call could have written is `unknown` (`compatible_unattributed`), even when the wake generation and watermark match. A proven own commit stays `landed` when later promotions add handoffs, receipts and move the watermark forward, as long as it stays between the approved pointer and the current pointer. A failure before any write, with the wake still `off` and no watermark, is `not_landed`. An unreadable readback, including a response with no result array, is `unknown`. `writes` is true only for `landed`, false for `not_landed` and `rejected`, and null when attribution is unknown. None of these retries.

`scripts/watchlist-discovery-activation.mjs` is the operator. It targets the production database `iptv` through the existing D1 REST adapter. `--status` is read-only and prints the operator digest. `--activate` requires that digest, `--target iptv`, `--confirm activate`, an `https` GO link and the nine `--expect-*` pins. This evidence did not run it.

## What the existing integrated tests already cover

`tests/watchlist-discovery-wake.mjs` installs the watermark and then `publishSnapshot` writes a handoff the summary reports as ahead. A promotion while the wake is `off` inserts no handoff (`src/watchlist-d1.js`, the insert is conditional on `capture`). Receipt recording, settlement, a refused old version and a replayed handoff are `tests/watchlist-discovery-ack.mjs` and `tests/watchlist-discovery-settle.mjs`. Coverage returns `absentProven: false` in `tests/watchlist-discovery-coverage.mjs`.

## Page cost

`recordPendingReceipts` takes the oldest pending snapshot by the unique version index, at most eight snapshots per call, and returns `resumeAfter` so the next call continues. A snapshot with no changes is covered. A later receipt is not treated as a prefix: the earliest change at or before the last receipt that has none is recorded, and a new receipt is refused while an earlier change of that snapshot has none. The keyset page remains the tail after a proved prefix. SQLite 3.45.1 virtual-machine steps for that page, 25 changes, on one valid snapshot: 287 with an empty cursor, 373 after a 1,500-receipt prefix, 24 when the prefix covers every change. The oldest-pending seek does not sort the pending handoffs (`EXPLAIN` has no temporary b-tree; under 500 steps with 1,000 pending snapshots).

Proof: `tests/watchlist-discovery-activation.mjs`.
