# AIR-722: a transient `discovery_unavailable` waited for the next hour (29 November 2026)

Scope: the card [AIR-722](https://trello.com/c/sjbdQBzr), the production notes recorded on that card, and the offline sqlite D1 stand-in in `tests/discovery-fence-collision.mjs`. No production access in this change. The mechanism reuses [AIR-687](https://trello.com/c/jrP0z56f) ([PR #1053](https://github.com/vladimino/iptv-watchlist/pull/1053)); it does not add a second retry loop.

## Production observation (from the card)

Workflow `iptv-discovery`, programme run `551d0b6e-af8a-41e5-8ef3-3e00336e0c7e`, instance `discovery_551d0b6eaf8a41e58ef33e00336e0c7e_12`, version `f32292af-5c3a-400e-849c-9c91766f1148`, 29 Nov 2026 Madrid (UTC = Madrid − 1 h).

- 18:03 chunk-2-1 saved useful progress (`checked=13`).
- 18:06 chunk-30-1 saved `stage=error`, `error=discovery_unavailable`, `failureKind=other`, `failedAt=null`, `failureConstraint=null`, `checked=0`, `remaining=null`, `retryAt=null`, `usefulProgress=false`, `threw=false`, `until=19:00`.
- plan-33-1 waited until 19:00. sleep-35-1 ran 18:06:54–19:00:00 (~53 minutes). chunk-38-1 then saved useful progress on the same instance.
- Observability for 18:06:30–18:07:10 Madrid on that trigger showed only `discovery_catalog_read` (`projected=false`, `rows=13140`, `ms=820`). That does not name the statement that failed.

## Established

On `main` before this change, `advanceDiscovery` applied `assessFenceRefusal` only to `discovery_fence`. Every other typed error, including `discovery_unavailable`, was stored as `stage: error` with `nextCatchUpAt` at the next hour and `retryAt: null`. `workflowPlan` then waited for that gate. That matches the saved step (`threw=false`, `saved=true`, `until=19:00`).

The failing operation is not identified. Reachable `discovery_unavailable` sources include an unreadable D1, a held or unready authority, a lost acknowledgement after a commit, and a payload that does not parse. None of those is shown by the retained log line.

## Change

The persisted `availabilityCollisions` count is what `discoveryQueueState` gives the monitor. A future retry gate does not hide that zero-work loop after the existing three-hour threshold; a fresh checkpoint does not recover an open incident; newer durable progress does.

The chunk path calls the existing read-only `assessFenceRefusal` for `discovery_unavailable` as well and waits with `fenceRevalidationDelayMs` (30 s, doubling, cap five minutes). The checkpoint is `paused` / `backoff` with `availabilityCollisions`, `availabilityCause` and `availabilityBasis`. It is not recorded as a fence. The next chunk reads committed decisions and slots back; those writes stay idempotent per key. A pointer that names another run as published, or an authority bound to another run, keeps `stage: error`. Other typed errors are unchanged. A held cutover that refuses the checkpoint write itself is still not retried behind that refusal.

## Not proven

Which call returned `discovery_unavailable` at 18:06:51. The catalog read in the same window is not that proof.
