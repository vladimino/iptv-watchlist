# AIR-743 activation readiness (offline, 14 Dec 2026)

Scratch sqlite on the active chain. No production read or write.

## Envelope

`installWatermark` binds the approved pins inside its one batch: schema version, open Watchlist authority generation, wake `off` and generation, pointer version, cloudflare epoch, and empty watermark, handoff and acknowledgement. A pointer move before the inner read or before the batch refuses and leaves the wake `off`. The same for a moved schema version, authority generation or epoch. A competing activation that lands before the batch is `already_installed`; this call does not write again. `landed` requires the batch response to have proved every statement (`committed: true`). An uncertain response plus a capture that a competing call could have written is `unknown` (`compatible_unattributed`), even when the wake generation and watermark match. A proven own commit stays `landed` when later promotions add handoffs, receipts and move the watermark forward, as long as it stays between the approved pointer and the current pointer. A failure before any write, with the wake still `off` and no watermark, is `not_landed`. An unreadable readback, including a response with no result array, is `unknown`. `writes` is true only for `landed`, false for `not_landed` and `rejected`, and null when attribution is unknown. None of these retries.

`scripts/watchlist-discovery-activation.mjs` is the operator. It targets the production database `iptv` through the existing D1 REST adapter. `--status` is read-only and prints the operator digest. `--activate` requires that digest, `--target iptv`, `--confirm activate`, an `https` GO link and the nine `--expect-*` pins. This evidence did not run it.

## What the existing integrated tests already cover

`tests/watchlist-discovery-wake.mjs` installs the watermark and then `publishSnapshot` writes a handoff the summary reports as ahead. A promotion while the wake is `off` inserts no handoff (`src/watchlist-d1.js`, the insert is conditional on `capture`). Receipt recording, settlement, a refused old version and a replayed handoff are `tests/watchlist-discovery-ack.mjs` and `tests/watchlist-discovery-settle.mjs`. Coverage returns `absentProven: false` in `tests/watchlist-discovery-coverage.mjs`.

## Page cost

`recordPendingReceipts` seeks the next snapshot version on the unique version index, then reads one keyset page of change keys, including keys that already have a receipt. A key with a receipt is confirmed and the cursor `{version, kind, lid}` moves past it. A key without one is inserted, and the cursor moves only after that insert commits. A refused write or a stop returns the last confirmed cursor, so the next call repeats the uncommitted key. `resumeAfter` is that cursor, or null when no later snapshot remains. Discovery keeps the cursor on the same programme run and does not mark the chunk complete while it is set. A chunk whose budget is already gone writes no receipt and stores that cursor. While that cursor remains, a later call during a stored retry records and settles only the owed receipt; candidate admission and TMDB stay behind the original retry. A budget stop is not itself a provider backoff, so the continuation checkpoint keeps going. An identity conflict or a TMDB retry still waits. SQLite 3.45.1 virtual-machine steps for one 25-key page: 262 from an empty cursor, 348 after a 1,500-key prefix, 24 when that page is past the last key. The next-snapshot seek is one unique-index read (`EXPLAIN` has no temporary b-tree; under 500 steps with 1,000 snapshots).

Proof: `tests/watchlist-discovery-activation.mjs`.
