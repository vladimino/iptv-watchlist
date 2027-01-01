# ADR 0335: `/mcp` is removed; MCP has the site and operations publications only

**Status:** Accepted
**Original decision date:** 2027-01-01
**Recorded at:** 2027-01-01
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2690#issuecomment-8286000210 (the PR comment recording the owner decision; to be filled before merge)
**Related work:** [AIR-1235](https://trello.com/c/cKxH562i)
**Supersedes:** in part [ADR 0293](0293-three-mcp-publications-and-target-tool-contract.md): the `/mcp` publication and its tool table. Its `/mcp/site` and `/mcp/ops` decisions stand.
**Superseded by:** None

## Context

ADR 0293 published `/mcp` for the external Prediction Runner. [ADR 0318](0318-the-worker-computes-predictions-on-workers-ai.md) moved prediction computation into the Worker and retired the external Scheduled Tasks. The first slice of AIR-1235 removed the seven runner tools, which left `/mcp` with `probe_read` and five `enrichment_*` reads and no runner to serve.

## Decision

1. The Worker serves no `/mcp` route. The publications are `/mcp/site` and `/mcp/ops`, each with its own Access audience and the owner check, unchanged.
2. The `enrichment_schema`, `enrichment_profile`, `enrichment_runner`, `enrichment_queue` and `enrichment_status` tools are removed without replacement tools. The HTTP reads they wrapped stay. `taste_profile` of `/mcp/site` reads the profile route directly.
3. The Access verifier has no default audience: every caller names the application whose assertion it accepts.
4. The batch v2 HTTP API and the prediction commit path are not changed by this record.

## Consequences

- A client still connected to `/mcp` stops working and cannot discover tools; it connects to `/mcp/site` or `/mcp/ops`.
- The Access application `IPTV MCP` and the variable `MCP_ACCESS_AUD` are no longer used by the code. Removing them is a separate, owner-approved configuration operation. `MCP_ACCESS_TEAM_DOMAIN` stays in use.
- Rollback is a code revert; no data, schema or configuration changes with this record.
