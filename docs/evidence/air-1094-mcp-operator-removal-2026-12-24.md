# AIR-1094: removal condition of the two MCP migration operators (24 December 2026)

Card: [AIR-1094](https://trello.com/c/kLLo6i0Y). Contract: [ADR 0293](../adr/0293-three-mcp-publications-and-target-tool-contract.md#mcpops). Read through the owner-only MCP tools, `mode: status` only (`sideEffects: none`); no write mode was called. Read on 24 December 2026, about 15:03 UTC.

| Condition | Observed |
| --- | --- |
| Membership marker open | `watchlist_membership_operator` `status`: marker `sync`, generation 1, baseline version 4; Watchlist version 43, drained 43; Sync `cloudflare`, epoch 9; non-terminal chains 0 |
| No open producer chain | `producer_chain_operator` `status`: published generation 547; Film/Person open, generation 2; hold `false`; ledger schema `new`; `chains.items` empty, `truncated: false` |
| No restore or resume obligation in the runbooks | [watchlist authority](../runbooks/watchlist-authority-d1.md): the baseline and switch are done and roll-forward; the only other mention ([progress ledger migration](../runbooks/producer-progress-ledger-migration.md)) is the drained-state read of migration 0067, applied on 7 December 2026 with no repeat allowed |

An earlier read the same day (14:45 Madrid) found nine stopped chains; [AIR-1095](https://trello.com/c/g9fKu5ug) then let the hourly reconcile supersede them.

**Limit:** a D1 restore to before 23 November 2026 would bring the marker back to `producer`; no runbook describes such a restore, and re-running the switch would then need a code revert of the removal.
