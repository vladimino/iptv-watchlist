# System context

**Scope:** the deployed IPTV Watchlist system and external actors. This is a context diagram, not a deployment authorization. Verified against the [deployment runbook](../runbooks/deployment.md), the [authority per domain](persistence-and-migration.md#authority-per-domain), the original [Worker/R2 decision](../adr/0002-cloudflare-worker-r2-authority.md) and the [MCP contract](../reference/api/mcp.md).

```mermaid
flowchart LR
    viewer["Owner / browser"]
    agent["MCP client: owner assistant"]
    accessWeb["Cloudflare Access: All Workers"]
    accessMcp["Cloudflare Access: IPTV MCP Site and Ops, owner only"]
    worker["Cloudflare Worker: iptv"]
    d1[("Cloudflare D1: iptv, authoritative per domain")]
    r2[("Cloudflare R2: iptv, blobs, inputs and mirrors")]
    lb["Letterboxd"]
    epg["Configured EPG source"]
    tmdb["TMDB"]
    github["GitHub Actions deployment"]
    pages["Third-party author publications: untrusted pages"]
    kinopoisk["Unofficial Kinopoisk API: viewer reviews, untrusted"]
    legacy["Legacy ChatGPT Site: reserve only"]
    viewer --> accessWeb --> worker
    agent --> accessMcp --> worker
    worker <--> d1
    worker <--> r2
    worker -->|authorized sync requests| lb
    worker -->|authorized EPG requests| epg
    worker -->|authorized discovery requests| tmdb
    github -->|verified Worker build| worker
    worker -.->|named shadow run, arm D only; ADR 0329| pages
    worker -.->|named shadow run, arm E fallback; ADR 0332| kinopoisk
    legacy -.->|historical archive only; no live sync| r2
    classDef boundary fill:#eef5ff,stroke:#5279a9,color:#142c45
    class accessWeb,accessMcp boundary
```

## Reading this diagram

All browser and MCP HTTP routes use **one Worker**, but the exact `/mcp/site` and `/mcp/ops` paths each have their own Access application and in-Worker JWT verification. The normal site remains covered by `All Workers`. External Tasks are not Worker cron triggers; invocation and authorization are separate from deploying code. Source reads happen when an approved sync or discovery operation invokes the corresponding path, not on deployment.

The dotted legacy line signifies *historical transfer provenance*, **not** an active data replication process or an operational path. The historical Site remains a separate reserve and must not be used as a writer. Authority is per domain: D1 `iptv` is authoritative for canonical Film/Person, the metadata cache, mutable predictions, published EPG and watchlist, Discovery, ratings documents and owner reviews, and R2 holds immutable bodies, raw inputs, archive segments and compatibility mirrors. See [authority per domain](persistence-and-migration.md#authority-per-domain).

A named prediction shadow run of research arm `D` fetches third-party publication pages as untrusted input and stores none of their text ([reading a publication](prediction-pipeline.md#worker-executor-adr-0318-disabled), [ADR 0329](../adr/0329-a-shadow-arm-may-read-author-publications.md)). No other run does. Research arm `E` of such a run may ask an unofficial Kinopoisk API for viewer reviews when its search found none, with the secret `KINOPOISK_API_KEY`; their text is not stored ([ADR 0332](../adr/0332-a-shadow-arm-may-fall-back-to-kinopoisk-viewer-reviews.md)).

See [MCP security ADR](../adr/0004-mcp-access-boundary.md), [external tasks ADR](../adr/0005-external-chatgpt-tasks.md) and [migration boundary](../adr/0017-staged-d1-migration.md).
