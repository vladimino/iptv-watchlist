# AIR-704: activation of the fenced Discovery writers E2a and E2c

29 Nov 2026. Owner L3 GOs in the executor session, one stage at a time, recorded on [AIR-704](https://trello.com/c/uSYWjS5z). Production D1 `iptv` only, through `scripts/identity-evidence-writer-production.mjs`. No capture, import, flag, Scheduled Task, Access change or deployment. `claim_alias_bridge` (E2b) was not transitioned. Time Travel bookmarks are omitted from this record.

The fence procedure of [ADR 0227](../../adr/0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) was used. H2 did not try to prove that no older invocation was still running.

## Pins held for every transition

| Item | Value |
| --- | --- |
| Checkout | clean `e75981a27f8e169ad2e7f67a6afc81df0d4afb2a` (merge of PR #1139) |
| Operator digest | `de4e7efe06d3641f48474486f434534f7f35422154a32cd3a342ebaba0cd4171` |
| Schema | 56, `fence.ready` true, witness rows 0, `pinsOk` and `gate` true, `missing` and `altered` empty |
| Deployment | Worker `iptv` version `c1476f54-3fc6-4a0f-8923-cb23c20f6dcb` at 100% since 16:51:08 UTC (PR #1139). No later deployment or rollback through the E2c readback |
| Transfer | `discovery_transfer` stayed `committed` |

## E2a `discovery_decision`

| Stage | UTC | Result |
| --- | --- | --- |
| H1 activate | transition `2026-11-29T17:20:39.514Z`, readback `17:20:44.361Z` | `off` to `pending`, generation 1, `seq` 1, `coverage_from` empty. GO [comment](https://trello.com/c/uSYWjS5z#comment-6b0c5ed5385f8441ebebc0b8) |
| H2 | status `17:22:55Z` | Fence still exact and ready, witness 0, same deployment, schema unchanged, no other control transition. Discovery generation had moved from 349219 at the 17:01 UTC preflight to 349451 (the producer was not paused). [Comment](https://trello.com/c/uSYWjS5z#comment-6b0c5f7d479e83fc170f479c) |
| H3 drain_complete | transition `2026-11-29T17:23:48.887Z`, called `17:23:51.276Z`, readback `17:23:53.835Z` | `pending` to `on`, generation 2, `seq` 2. `coverage_from` equals `recorded_at`. GO [comment](https://trello.com/c/uSYWjS5z#comment-6b0c5f921e7f18f9b352b479) |

`bounds.readbackAt` for E2a is `2026-11-29T17:23:53.835Z`.

## E2c `discovery_owner`

| Stage | UTC | Result |
| --- | --- | --- |
| H1 activate | transition `2026-11-29T17:24:53.846Z`, readback `17:24:58.734Z` | `off` to `pending`, generation 1, `seq` 3, `coverage_from` empty. `discovery_decision` stayed `on`. GO [comment](https://trello.com/c/uSYWjS5z#comment-6b0c5fd2b0edebfd798e6794) |
| H2 | status `17:25:26Z` | Fence still exact and ready, witness 0, same deployment, schema unchanged. Discovery generation still 349451 (no new generation in that short window; this operation did not pause the producer). [Comment](https://trello.com/c/uSYWjS5z#comment-6b0c60156a09ca83a1e5de8c) |
| H3 drain_complete | transition `2026-11-29T17:26:22.560Z`, called `17:26:24.991Z`, readback `17:26:27.522Z` | `pending` to `on`, generation 2, `seq` 4. `coverage_from` equals `recorded_at`. GO [comment](https://trello.com/c/uSYWjS5z#comment-6b0c602c267a4893312d6bbc) |

`bounds.readbackAt` for E2c is `2026-11-29T17:26:27.522Z`. A fresh family (b) capture is not authorized by this record and, when separately approved, is not earlier than this later readback.

## Readback

Independent `--status` at 17:26:28 UTC: both Discovery writers `on`, generation 2, coverage from the H3 timestamps above, fence ready, witness 0. `claim_alias_bridge` still `off`, generation 0, no change row.

A `SELECT` of `film_identity_evidence` at 17:26 UTC counted 0 `live` rows with route `discovery_scan` recorded at or after the E2a coverage start, and 0 with route `owner_action` at or after the E2c coverage start. No natural eligible commit was observed. That is a limit of the observation window, not a failed writer. No production event was created to fill it.

This record does not authorize E2b, a capture, or an import.
