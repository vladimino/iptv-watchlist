# AIR-1092: `/mcp/site` and `/mcp/ops` enabled

**Observed 24 December 2026, 16:37 UTC**, after the owner configured Access, the variables and the connectors for [AIR-1092](https://trello.com/c/tzZDcvKC). Dated observation, not a statement about the current state.

| Check | Result |
| --- | --- |
| `probe_read` on `/mcp` | `ok`, server `iptv-watchlist-probe` |
| `probe_read` on `/mcp/site` | `ok` |
| `probe_read` on `/mcp/ops` | `ok` |
| Unauthenticated `POST` on each of the three paths | `401` with a `resource_metadata` specific to that path |
| Sample read tools on `/mcp/site` | answered |

No write action was called. Not verified here: write tools, admin actions, token refresh over time and the behaviour of the Prediction Scheduled Tasks after the AIR-1093 cut.
