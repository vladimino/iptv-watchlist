# AIR-705: activation of the fenced claim writer E2b

29 Nov 2026. One owner L3 GO in the executor session, recorded on [AIR-705](https://trello.com/c/IXajQUN8#comment-6b0c7687e60d1f487095f757). Production D1 `iptv` only, through `scripts/identity-evidence-writer-production.mjs`. No capture, import, flag, Scheduled Task, Access change or deployment. `discovery_decision` and `discovery_owner` were not transitioned. Time Travel bookmarks are omitted from this record.

The fence procedure of [ADR 0227](../../adr/0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) was used. H2 re-read the fence invariant. Deploys were not held: the owner rejected a deployment freeze for this writer. The Worker version below is the receipt pin taken at the H1 read.

## Pins

| Item | Value |
| --- | --- |
| Checkout | clean `a7d33837d716b2f16ffc57878c803b7259de718f` |
| Operator digest | `de4e7efe06d3641f48474486f434534f7f35422154a32cd3a342ebaba0cd4171` |
| Schema | 56, `fence.ready` true, witness rows 0, `pinsOk` and `gate` true, `missing` and `altered` empty |
| Deployment pin | Worker `iptv` version `3bc7c7e9-e496-4a96-9e57-4be2cf1671ed` at 100% since 18:52:19 UTC (PR #1147). Not a hold |

## `claim_alias_bridge`

| Stage | UTC | Result |
| --- | --- | --- |
| H1 activate | transition `2026-11-29T19:01:39.194Z`, called `19:01:41.743Z`, readback `19:01:44.762Z` | `off` to `pending`, generation 1, `seq` 5, `coverage_from` empty |
| H2 | status `19:01:49.258Z` | Fence still exact and ready, witness 0, schema 56. `claim_alias_bridge` `pending` generation 1. `discovery_decision` and `discovery_owner` stayed `on`, generation 2, `seq` 2 and 4 |
| H3 drain_complete | transition `2026-11-29T19:01:59.853Z`, called `19:02:02.291Z`, readback `19:02:04.919Z` | `pending` to `on`, generation 2, `seq` 6. `coverage_from` equals `recorded_at` |

`bounds.readbackAt` for E2b is `2026-11-29T19:02:04.919Z`.

## Natural observation

A `SELECT` counted 0 `live` rows of route `ratings_alias_bridge` and method `alias_bridge` with `recorded_at` at or after the coverage start (`rows_read` 833, `rows_written` 0). No natural eligible commit was observed. The window is the seconds after the flip. That is a limit of the observation, not a failed writer. No production event was created to fill it.

This record does not authorize a capture or an import.
