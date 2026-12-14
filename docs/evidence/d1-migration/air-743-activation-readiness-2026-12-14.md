# AIR-743 activation readiness (offline, 14 Dec 2026)

Scratch sqlite on the active chain through 0076. No production read or write. Capture was not left on anywhere but the scratch copies this test creates.

## Envelope

`activateOnce` (`src/watchlist-discovery-activation.js`) is one call of `installWatermark`. A preflight reads the seven pins and changes no row. A pin mismatch or a missing `--confirm-go` changes no row. The successful call moves the wake `off` to `capture`, generation + 1, and inserts the watermark at the pointer version. A second call is `not_inert` and changes nothing. `scripts/watchlist-discovery-activation.mjs` accepts only a local `--file`. It has no production binding, so this package cannot write production.

## Paths that already exist

- Producer of receipts: `recordPendingReceipts`, called from the Discovery chunk (`src/discovery.js`). Capture `off` returns `off` and records nothing. One call records at most 25 changes and stops.
- Watermark advance: `advanceHandoff`, at most 5 versions, from the post-close intent path.
- Consumer: the settler (`watchlist-discovery-settle.js`) and the serving readout (`GET /api/watchlist`, delivered in #1508).
- Coverage (`watchlist-discovery-coverage.js`) returns `absentProven: false` on every result, including an empty one. Empty is not absence.

## Hot path on a populated scratch

One receipt page against 200 pending changes and 1,500 unrelated receipts: 25 receipts recorded, 307 `prepare` calls, then stop. The unacknowledged-page plan seeks `watchlist_effect_handoff`, the snapshot key, the change key and the receipt primary key `(snapshot_id, kind, lid)`. It does not scan `watchlist_discovery_ack`.

Proof: `tests/watchlist-discovery-activation.mjs`.
