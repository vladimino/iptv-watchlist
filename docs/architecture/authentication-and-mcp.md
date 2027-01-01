# Authentication and MCP request boundary

**Scope:** owner-only remote MCP authentication and tool invocation. Sources: [MCP contract](../reference/api/mcp.md), [MCP implementation](../../src/mcp.js), [deployment runbook](../runbooks/deployment.md), [ADR-0004](../adr/0004-mcp-access-boundary.md), [ADR-0039](../adr/0039-allowlisted-feature-flag-readout.md).

```mermaid
sequenceDiagram
    autonumber
    actor Client as MCP client
    participant Access as Cloudflare Access: IPTV MCP Site or Ops
    participant Worker as Worker /mcp/site, /mcp/ops
    participant JWKS as Access JWKS
    participant Handler as Published tool handler
    Client->>Access: Connect without session
    Access-->>Client: Authentication challenge and OAuth discovery
    Client->>Access: Managed OAuth owner authentication
    Access-->>Client: Authorized Access credentials
    Client->>Access: POST with Access session
    Access->>Worker: Forward protected request and signed Access JWT
    Worker->>JWKS: Retrieve/cached public signing keys if needed
    JWKS-->>Worker: Signing keys
    Worker->>Worker: Verify signature, issuer, path audience, time, owner
    alt JWT invalid or identity rejected
        Worker-->>Client: Reject request
    else JWT valid
        Worker->>Worker: Validate protocol and the publication's tool list
        alt Read-only probe
            Worker-->>Client: Probe result (no storage access)
        else Published tool
            Worker->>Handler: Closed tool arguments and verified principal
            Handler-->>Client: MCP JSON-RPC response
        end
    end
```

Each publication is protected by its own Cloudflare Access application with Managed OAuth and an owner-only policy. The Worker independently verifies the Access JWT, including the application audience and the owner email. The remainder of the Worker stays behind `All Workers`. There is no `/mcp` route ([ADR 0335](../adr/0335-the-mcp-publication-of-the-retired-prediction-runner-is-removed.md)).

The AIR-648 activation PR adds, with the [owner decision of 28 Nov 2026, option A](https://trello.com/c/zh0cfDWK#comment-6b0b1f3630d487ac6ad7dc3f), relayed on [PR #1100](https://github.com/vladimino/iptv-watchlist/pull/1100#issuecomment-7243975121) (not live until the activation PR is merged under a separate activation GO), a second, Worker-side JWT check for the internal `/api/internal/film-aggregate` read: it reuses this same verifier with the `ADMIN_ACCESS_AUD` application and the owner email, behind the unchanged edge policy, and answers a refusal before any storage read. See the [Film aggregate reference](../reference/api/film-aggregate.md#route-registration-and-worker-side-authorization-air-648-activation-pr).

MCP uses stateless Streamable HTTP with JSON replies. `probe_read` does **not** access storage. No tool accepts arbitrary URLs, API paths or R2 keys. Neither GitHub deployment nor enabling a connection starts a prediction run.

An Access JWT must not be forwarded into an internal continuation hop or exposed in logs. Policy, application audience and live authorization are deployment settings, **not** a code-only test result. External ChatGPT Scheduled Tasks have separate state and approvals. See [MCP operations](../runbooks/mcp-connectivity.md) and [scheduled tasks ADR](../adr/0005-external-chatgpt-tasks.md).

## Two publications

[ADR 0293](../adr/0293-three-mcp-publications-and-target-tool-contract.md) (**Accepted**, superseded in part by [ADR 0335](../adr/0335-the-mcp-publication-of-the-retired-prediction-runner-is-removed.md)) splits MCP by audience. `/mcp/site` (site, status and admin tools) and `/mcp/ops` ([operators and diagnostics](../reference/api/mcp.md#mcpops-operators-and-diagnostics)) share the transport and verifier; each requires its own Access audience (`MCP_SITE_ACCESS_AUD`, `MCP_OPS_ACCESS_AUD`) **and** the `ADMIN_OWNER_EMAIL` identity, and has its own tool registry. A tool is callable only where it is published. The owner configured Access and the connectors ([AIR-1092](../evidence/air-1092-mcp-publications-enabled-2026-12-24.md)); see the [owner steps](../runbooks/mcp-connectivity.md#enabling-mcpsite-and-mcpops-air-1092) and [contract](../reference/api/mcp.md#publications).

`/api/collections` (AIR-1260) uses the same Worker-side owner check with `ADMIN_ACCESS_AUD`, for reads and writes, before any storage read; Collections writes on `/mcp/site` are admin actions ([API](../reference/api/collections.md)).

`POST /api/airing-correction` and `/api/airing-correction/tmdb` (AIR-1318, [ADR 0333](../adr/0333-the-owner-corrects-the-title-match-of-one-airing.md)) use the same owner check before anything is read: a choice can add a catalogue Film and its undo remove one ([API](../reference/api/guide.md#post-apiairing-correction)).

On `/mcp/site` the assistant may answer «Лимб» records, including a manual choice and adding a missing film when the call asks for it ([ADR 0320](../adr/0320-owner-assistant-may-choose-manually-and-add-a-film.md)). The trust boundary is unchanged: the owner-only Access audience; a confirmation is not proof of human approval. One confirmation may also cover a packet of up to 50 independent answers, each written whole or not at all by the same bulk core as a single action ([ADR 0326](../adr/0326-one-confirmation-may-answer-a-packet-of-limb-records.md), [ADR 0330](../adr/0330-one-bulk-core-writes-owner-decisions.md)).

## Owner-only routes of the EPG diagnostic canary (AIR-455)

`/api/epg/diagnostic/*` is not an MCP surface: no MCP tool is added. The routes sit behind the Worker-wide Cloudflare Access like the other `/api/` owner routes. Authorization is Cloudflare Access at the edge (owner decision of 12 Nov 2026): the Worker holds no second JWT validator, no second Access audience and no owner e-mail setting for these routes. The existing same-origin rule for POST and the confirmation strings are guards against accident, never a substitute for the edge policy; while the diagnostic bindings are absent every route fails closed (`503 diagnostic_bindings_absent`). That the actual edge Access policy protects `/api/epg/diagnostic/*` (and that unauthenticated requests are refused at the edge) is a mandatory AIR-456 preflight and provisioning acceptance check by the owner; this change makes no Access change.
