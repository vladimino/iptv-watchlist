# Watchlist Discovery handoff, migration 0058: pinned apply procedure

**Status:** prepared, **not applied**. A deploy applies nothing and does not set `watchlist_discovery_wake.mode`. **This runbook authorizes no operation.** It is not executable until migration 0057 has been applied under [AIR-719](https://trello.com/c/ig75hudd) and a separate owner GO names the live Git blob and SHA-256 of `migrations/0058_watchlist_discovery_handoff.sql` on `main`, the production D1 `iptv`, and this path: one unchanged file, one atomic D1 batch, during a window with no Watchlist promotion in flight. Recheck the blob at that moment. Do not use a remembered hash. A second execution is refused offline; that refusal is not a production retry.

**On hold (AIR-770, 4 Dec 2026).** The file is not part of the active migration chain: it moved byte-for-byte to [`migrations/on-hold/`](../../migrations/on-hold/README.md) and reserves no number. The owner cancelled the schema-only apply, so **this procedure is historical and not executable**. Returning the file needs a new disposition, the next free number and the then-actual predecessor.

## What one apply does, and does not

- **Does:** one execution of the unchanged file as one atomic batch. It rebuilds `watchlist_effect` with `discovery_handoff` in the effect check, copies every existing effect row, recreates `watchlist_effect_monotonic`, creates `watchlist_discovery_wake` and inserts the singleton `off` at generation 0, and moves `schema_contract` from 57 to 58.
- **Does not:** set `capture`, write a handoff row, install schema 59, write an acknowledgement or a watermark, start Discovery, run Sync, or change a flag, a Task, or Access. Schema 59 is a later file and a later GO.

## Prerequisites, read immediately before a GO

1. `schema_contract` is exactly one row, `id` 1, `version` 57. Migration 0057 (`event_publication`) has its own apply gate, [AIR-719](https://trello.com/c/ig75hudd). This file does not apply 0057 and does not replace that gate.
2. The guard's predecessor objects are present and the new names are absent: the effect table's `CREATE` text contains `membership` and does not contain `discovery_handoff`; `watchlist_effect_monotonic` and `schema_contract_no_downgrade` exist; `watchlist_discovery_wake`, `watchlist_discovery_wake_forward` and `watchlist_discovery_wake_no_delete` do not.
3. No other migration or Watchlist cutover is in flight.

## Readback

- `schema_contract.version` is 58.
- `watchlist_discovery_wake` has one row, `id` 1, `mode` `off`, `generation` 0.
- Effect row counts equal the before-state. `PRAGMA foreign_key_check(watchlist_effect)` is empty. The mode is still `off`.
- The Git blob and SHA-256 of the executed file, and the exact batch executor, are recorded in the evidence of the apply GO. They are not chosen here. A second execution is refused by the offline test only; it is not a production readback and it is not a retry.

## Offline proof that stays with this procedure

`tests/watchlist-discovery-handoff.mjs` covers the rebuild, the absence pin and the read-to-commit race. `tests/watchlist-discovery-ack.mjs` covers the rebuilt effect foreign key, the bootstrap epoch pin, and a reorder that writes a handoff and no change row. None of those tests apply production D1. The exact production executor and file digest stay with the separate apply GO.

## Stop

After a failed or unclear execution, read the state back and do not re-run. The file refuses anything other than version 57. Setting `capture` is not part of this procedure.
