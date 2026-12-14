# AIR-743 activation readiness (offline, 14 Dec 2026)

Scratch sqlite on the active chain. No production read or write.

## Envelope

`installWatermark` binds the approved pins inside its one batch: schema version, open Watchlist authority generation, wake `off` and generation, pointer version, cloudflare epoch, and empty watermark, handoff and acknowledgement. A pointer move before the inner read or before the batch refuses and leaves the wake `off`. The same for a moved schema version, authority generation or epoch. A competing activation that lands before the batch is `already_installed`; this call does not write again. A batch that committed and then lost its response reads back as `landed`. A batch that failed before writing reads back as `not_landed`. An unreadable readback is `unknown`. None of these retries.

`scripts/watchlist-discovery-activation.mjs` is the operator. It targets the production database `iptv` through the existing D1 REST adapter. `--status` is read-only and prints the operator digest. `--activate` requires that digest, `--target iptv`, `--confirm activate`, an `https` GO link and the nine `--expect-*` pins. This evidence did not run it.

## What the existing integrated tests already cover

`tests/watchlist-discovery-wake.mjs` installs the watermark and then `publishSnapshot` writes a handoff the summary reports as ahead. A promotion while the wake is `off` inserts no handoff (`src/watchlist-d1.js`, the insert is conditional on `capture`). Receipt recording, settlement, a refused old version and a replayed handoff are `tests/watchlist-discovery-ack.mjs` and `tests/watchlist-discovery-settle.mjs`. Coverage returns `absentProven: false` in `tests/watchlist-discovery-coverage.mjs`.

## Page cost

The unacknowledged-page statement, 25 pending changes, measured as SQLite virtual-machine steps: 683 with no other receipts and 683 after 1,500 unrelated receipts. The plan seeks the receipt primary key. It does not scan `watchlist_discovery_ack`.

Proof: `tests/watchlist-discovery-activation.mjs`.
