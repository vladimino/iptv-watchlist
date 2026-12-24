# Authentication and MCP request boundary

**Scope:** owner-only remote MCP authentication and tool invocation. Sources: [MCP contract](../reference/api/mcp.md), [MCP implementation](../../src/mcp.js), [deployment runbook](../runbooks/deployment.md), [ADR-0004](../adr/0004-mcp-access-boundary.md), [ADR-0039](../adr/0039-allowlisted-feature-flag-readout.md).

```mermaid
sequenceDiagram
    autonumber
    actor Client as ChatGPT MCP client
    participant Access as Cloudflare Access: IPTV MCP
    participant Worker as Worker /mcp
    participant JWKS as Access JWKS
    participant Handler as Allowlisted tool handler
    participant R2 as R2 bucket iptv
    Client->>Access: Connect /mcp without session
    Access-->>Client: Authentication challenge and OAuth discovery
    Client->>Access: Managed OAuth owner authentication
    Access-->>Client: Authorized Access credentials
    Client->>Access: POST /mcp with Access session
    Access->>Worker: Forward protected request and signed Access JWT
    Worker->>JWKS: Retrieve/cached public signing keys if needed
    JWKS-->>Worker: Signing keys
    Worker->>Worker: Verify signature, issuer, audience, time, identity
    alt JWT invalid or identity rejected
        Worker-->>Client: Reject request
    else JWT valid
        Worker->>Worker: Validate protocol and tool allowlist
        alt Read-only probe or feature flag readout
            Worker-->>Client: Probe result or registered flag values (no R2 access)
        else Authorized EPG or prediction tool
            Worker->>Handler: Narrow tool arguments only
            Handler->>R2: Read/write per tool contract
            R2-->>Handler: Result
            Handler-->>Client: MCP JSON-RPC response
        end
    end
```

Cloudflare Access protects the `/mcp` endpoint under the separate **IPTV MCP** application with Managed OAuth and owner-only policy. The Worker also independently verifies the Access JWT, including the application audience. The remainder of the Worker stays behind `All Workers`; `/mcp/` is not the exact MCP route.

The AIR-648 activation PR adds, with the [owner decision of 28 Nov 2026, option A](https://trello.com/c/zh0cfDWK#comment-6b0b1f3630d487ac6ad7dc3f), relayed on [PR #1100](https://github.com/vladimino/iptv-watchlist/pull/1100#issuecomment-7243975121) (not live until the activation PR is merged under a separate activation GO), a second, Worker-side JWT check for the internal `/api/internal/film-aggregate` read: it reuses this same verifier with the `ADMIN_ACCESS_AUD` application and the owner email, behind the unchanged edge policy, and answers a refusal before any storage read. See the [Film aggregate reference](../reference/api/film-aggregate.md#route-registration-and-worker-side-authorization-air-648-activation-pr).

MCP uses stateless Streamable HTTP with JSON replies. `probe_read` and `feature_flags` do **not** access storage. `feature_flags` reads only the registered feature flag bindings by name and echoes a value only when it consists of that flag's known tokens ([ADR 0039](../adr/0039-allowlisted-feature-flag-readout.md)). Other tools have explicitly defined side effects: some diagnostics read R2 and some status operations may perform recovery writes. EPG and prediction writer tools can change R2, **but only if invoked**. They cannot accept arbitrary URLs, API paths or R2 keys. Neither GitHub deployment nor enabling a connection starts a prediction run.

An Access JWT must not be forwarded into an internal continuation hop or exposed in logs. Policy, application audience and live authorization are deployment settings, **not** a code-only test result. External ChatGPT Scheduled Tasks have separate state and approvals. See [MCP operations](../runbooks/mcp-connectivity.md) and [scheduled tasks ADR](../adr/0005-external-chatgpt-tasks.md).

## Three publications (cut not delivered)

[ADR 0293](../adr/0293-three-mcp-publications-and-target-tool-contract.md) (**Accepted**) targets three owner-only endpoints. The diagram above and the text before this section describe `/mcp`, which is unchanged. `/mcp/site` and `/mcp/ops` are routed by the Worker over the same transport and verifier, but each requires its own Access audience (`MCP_SITE_ACCESS_AUD`, `MCP_OPS_ACCESS_AUD`) **and** the `ADMIN_OWNER_EMAIL` identity, has its own tool registry. `/mcp/ops` publishes `probe_read` and the [operators and diagnostics](../reference/api/mcp.md#mcpops-operators-and-diagnostics), which run the `/mcp` handlers; `/mcp/site` publishes only `probe_read` so far. Without that configuration they refuse every request. Their Access applications and connectors are not configured by this delivery ([owner steps](../runbooks/mcp-connectivity.md#enabling-mcpsite-and-mcpops-air-1092), [contract](../reference/api/mcp.md#publications)).

## Owner-only routes of the EPG diagnostic canary (AIR-455)

`/api/epg/diagnostic/*` is not an MCP surface: no MCP tool is added. The routes sit behind the Worker-wide Cloudflare Access like the other `/api/` owner routes. Authorization is Cloudflare Access at the edge (owner decision of 12 Nov 2026): the Worker holds no second JWT validator, no second Access audience and no owner e-mail setting for these routes. The existing same-origin rule for POST and the confirmation strings are guards against accident, never a substitute for the edge policy; while the diagnostic bindings are absent every route fails closed (`503 diagnostic_bindings_absent`). That the actual edge Access policy protects `/api/epg/diagnostic/*` (and that unauthenticated requests are refused at the edge) is a mandatory AIR-456 preflight and provisioning acceptance check by the owner; this change makes no Access change.
