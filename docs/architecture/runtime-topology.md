# Worker runtime topology

**Scope:** request routing and trusted storage boundary of the current deployed Worker. Sources: [`src/worker.js`](../../src/worker.js), [`src/mcp.js`](../../src/mcp.js), [`src/continuation.js`](../../src/continuation.js), [Wrangler settings](../../wrangler.jsonc) and [runtime runbook](../runbooks/deployment.md).

```mermaid
flowchart TB
    web["Browser: UI and API"]
    mcpClient["ChatGPT MCP client"]
    webAccess["Access: All Workers"]
    mcpAccess["Access: IPTV MCP"]
    cron["Cloudflare cron trigger: 8 * * * *"]
    fastCron["Cloudflare cron trigger: 1-59/2 * * * * (recovery paths)"]
    subgraph worker["Single Worker: iptv"]
        route["src/worker.js HTTP router"]
        mcp["src/mcp.js: JWT and MCP protocol"]
        sync["Sync and EPG handlers"]
        prediction["Prediction runner handlers"]
        discovery["Discovery chunk engine, called only by the Workflow"]
        catalogD1["src/catalog-d1.js: read-only relational views"]
        persons["Person Enrichment Workflow, EU, one paced instance, sole owner of Person work (ADR 0290)"]
        monitor["Monitor tick (src/monitor.js)"]
        route --> sync
        route -->|GET /api/d1/*| catalogD1
        route --> prediction
        route -->|exact /mcp| mcp
        mcp -->|allowlisted tool call| sync
        mcp -->|allowlisted tool call| prediction
        workflow["Discovery Workflow class, no schedule"]
        sync -.->|"queues the intent and delegates when admission passes"| workflow
        workflow -->|"one chunk per durable step"| discovery
    end
    store[("R2 BUCKET: iptv")]
    d1[("D1 iptv: cache, predictions, EPG, owner reviews, ratings, discovery, canonical Film/Person")]
    web --> webAccess --> route
    mcpClient --> mcpAccess --> route
    sync <--> store
    prediction <--> store
    prediction -.->|current: mutable predictions in D1, schema v7 marker d1| d1
    discovery <--> store
    catalogD1 -->|SELECT only| d1
    cron15["Cloudflare cron trigger: 11-59/15 * * * *"] -.->|reconcile when no live lease| persons
    cron15 -.->|start a missed daily EPG run| epgwf["EPG Workflow"]
    persons -->|"guarded Person writes, own lease"| d1
    placed["Same Worker, fetch handler placed next to D1 (ADR 0331)"]
    cron -->|"SELF service binding"| placed
    placed -.->|reconcileDiscoveryWorkflow when admission passes| workflow
    fastCron -.->|reconcileDiscoveryRecovery: recover a stopped or dead Workflow, or a missed EPG handoff| workflow
    placed -.->|hourly tick| monitor
    fastCron -.->|"minutes 11, 23, 35: repeat a failed hourly run"| monitor
    monitor <-->|control state| d1
    sync -.->|"published EPG/watchlist (v8), d1; metadata cache tables unused by the Worker (AIR-821)"| d1
    sync -.->|canonical Film/Person at open: fenced adapters| d1
    classDef current fill:#edf8ef,stroke:#579266,color:#15361e
    classDef gated fill:#fff3de,stroke:#a56c2b,color:#42300e
    class store,d1 current
    class workflow gated
```

The **one-chunk continuation** is executed only by the Cloudflare Discovery Workflow, one chunk per durable step ([ADR 0083](../adr/0083-inert-discovery-workflow.md), selector retired by AIR-325). The Workflow class has no schedule, so a deploy does not create an instance; an EPG commit, a continuation or resolve request and the cron reconcile start or attach one only after the Workflow binding and D1 admission checks pass, and otherwise fail closed. No HTTP request runs a chunk any more. `DiscoveryContinuation` is an internal entrypoint, not an unauthenticated public endpoint, a second Worker, a cross-isolate guarantee, or a self-fetch with credentials. Only authorized operations invoke write handlers. Route names such as GET/status cannot universally be assumed read-only: consult [deployment safety notes](../runbooks/deployment.md).

`wrangler.jsonc` binds `BUCKET` to R2 `iptv` and `DB` to the D1 database `iptv`. Canonical Film/Person is D1-authoritative (`film_person_authority` `d1`/`open`, generation 2, 16 Nov 2026 UTC). Migration `0011` is applied. The ratings marker is `d1` / `open` at generation 12 ([manual run](../evidence/d1-migration/air-318-ratings-manual-run-2026-11-04.md)). The discovery marker is `d1` / `open` at generation 1 ([activation record](../evidence/d1-migration/air-320-discovery-activate-2026-11-04.md), [ADR 0085](../adr/0085-d1-authoritative-discovery.md), Accepted). D1 now owns the metadata cache, mutable predictions, published EPG/watchlist generation, owner reviews (`owner_review_authority.mode=d1`, generation 1, [activation record](../evidence/d1-migration/air-314-owner-review-activate-2026-11-03.md)), the mutable ratings documents, and the discovery ledger. The first successful post-cutover EPG commit was recorded on 3 November from a daily-task-created run completed by one owner-authorized manual step (`00ff34fa…`); the fenced generation-2 D1 member/show and R2 mirror comparison passed ([AIR-319 evidence](../evidence/d1-migration/air-319-production-cutover-2026-11-03.md)). Pages read D1 through the published programme/watchlist routes and [D1 catalog views](../reference/api/d1-catalog.md) under `/api/d1/`, behind the same Access policy as the rest of `/api/`. At Film/Person `open`, catalog freeze readers use bounded D1; canonical `titles.json` / `people.json` are frozen and are not a fallback. Metadata cache, mutable predictions, published EPG, owner reviews, ratings and discovery remain separately activated D1 domains ([D1 backfill runbook](../runbooks/d1-backfill.md)).

The hourly Worker cron trigger runs the EPG `ensure`, `reconcileDiscoveryWorkflow` ([ADR 0093](../adr/0093-discovery-workflow-cron-reconcile.md)) and the monitor. A second cron trigger ([ADR 0174](../adr/0174-discovery-only-fast-recovery-cron.md)) fires every two minutes for recovery paths: the Discovery recovery reconcile and the other domains that ride it (see [scheduling](scheduling-and-orchestration.md)). It runs no EPG `ensure` and no hourly report. At minutes 11, 23 and 35 it also repeats an hourly Monitor tick that did not complete ([ADR 0310](../adr/0310-monitor-repeats-a-failed-hourly-tick-within-the-hour.md), Accepted). The hourly trigger does not call the enrichment projector ([ADR 0155](../adr/0155-retire-enrichment-projector-cron.md)), which no longer exists in the repository (its runner and write arms were removed in AIR-537 slice 3 and its last read-only status function, which no route called since AIR-690, in AIR-1063; `/api/d1/status` reports the Film/Person status only); `D1_ENRICHMENT_WRITE` is ignored. It never runs a sync, EPG download, discovery chunk or prediction step. Without the Workflow binding or D1 admission the Discovery reconcile returns without `create()`; the retired `DISCOVERY_EXECUTOR` variable is ignored.

Canonical Film/Person writes are the fenced adapters. Sync clocks from schema version 5 onward ([ADR 0070](../adr/0070-metadatasync-freshness-clocks.md)) are written by those adapters at `open`. The 30 November 2026 readback is schema **56** ([re-audit](../evidence/d1-migration/air-546-mutable-r2-reaudit-2026-11-30.md)); schema 23 is the 16 November flip, not the current contract. The metadata-cache marker read `d1` that day, so the sync arrow writes the cache ([ADR 0073](../adr/0073-metadata-cache-d1-authority.md)). A deploy does not apply any database migration or switch authority markers. Migration `0007` is applied and `prediction_domain_authority.mode=d1` was activated on 3 November 2026. On 30 November 2026 that marker was still `d1` with writes `held`. Prediction handlers write mutable rows to D1 and keep immutable bodies in R2. With `PREDICTION_DB_REQUIRED=on`, a missing binding, a missing schema, missing tables or marker `r2` throws `prediction_domain_unavailable`. A recognized mutable key has no production R2 fallback ([ADR 0078](../adr/0078-d1-authoritative-prediction-domain.md)). Natural EPG runs after Film/Person `open` are in the [AIR-551 H5](../evidence/d1-migration/air-551-h5-natural-run-2026-11-22.md) and [AIR-579](../evidence/d1-migration/air-579-post-0036-natural-run-2026-11-24.md) records. The 16 November flip evidence did not observe one.

**Historical, removed in AIR-537 slice 3 (not drawn above): pre-AIR-308 projector.** With `dry`, the hourly projector read the enrichment objects from R2 and the change keys from D1, and logged the diff. With `on` while Film/Person was `open`, that projector was compare-only for canonical Film/Person and never wrote R2. When the metadata-cache marker was `d1`, it read those rows instead of `metadata.json`. It did not write the prediction domain. The cron no longer starts that run. Since AIR-1064 ([ADR 0289](../adr/0289-retire-the-exclusive-projector-window-fences.md)) Discovery does not read `projector_window`.

Runtime mode and configured Cloudflare Access policies must be rechecked for live-state claims.

See [one-chunk ADR](../adr/0006-one-chunk-discovery.md), [MCP security contract](../reference/api/mcp.md) and [D1 schema boundary](../reference/data/d1-schema.md).

## Hourly tick beside the database (ADR 0331)

Cloudflare starts a cron in any data centre and never places a `scheduled` handler. The `8 * * * *` cron therefore only calls this same Worker through the `SELF` service binding; `placement.region` in `wrangler.jsonc` runs that request next to the D1 primary, and the tick runs there. The call is recognised by the host `hourly-tick.internal`, which no route carries, so it cannot be started from outside; see [ADR 0331](../adr/0331-hourly-tick-runs-beside-the-database.md). Placement also applies to page and MCP requests. The other crons and the Workflows run where they start.

## EPG diagnostic canary (retired)

No diagnostic binding, route or Workflow class exists: removed by AIR-457 ([ADR 0159](../adr/0159-detach-epg-diagnostic-runtime.md)), code deleted by AIR-521 ([ADR 0161](../adr/0160-delete-epg-diagnostic-canary-code.md)). The Worker keeps the production D1 `DB`, R2 `BUCKET` and the Discovery, Ratings, EPG and Producer Workflows.

## Prediction start Workflow binding (ADR 0193)

`wrangler.jsonc` still declares Workflow `iptv-prediction-start` (`PREDICTION_START_WORKFLOW`, class `PredictionStartWorkflow`) but it is an inert tombstone since AIR-835 (P14, [ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 10): the [ADR 0193](../adr/0193-deferred-batch-start-with-server-issued-key.md) deferred start that created its instances is removed, nothing creates an instance, and the entry runs no step and touches no storage. The definition and binding stay only because deleting a Cloudflare Workflow definition is a separate owner-gated operation, after which the binding, the class and the build export are removed.

## Ratings Workflow (retired)

The Ratings Cloudflare Workflow (`iptv-ratings`, binding `RATINGS_WORKFLOW`, class `RatingsWorkflow`) is retired: `wrangler.jsonc` no longer declares it, the Worker no longer exports the class and no code creates or runs an instance. Ratings are written by the Letterboxd Sync Workflow. A Cloudflare registration `iptv-ratings` with its historical instances may still exist until a separate, owner-approved deletion; it is not bound to any code. `wrangler.jsonc` declares Workflow `iptv-epg` (`EPG_WORKFLOW`, class `EpgWorkflow`, [ADR 0100](../adr/0100-epg-cloudflare-workflow-executor.md)). **Current:** EPG mode is `cloudflare` (epoch 1); migration `0017` is applied; hourly `ensure` creates or attaches instances. A deploy still creates no instance by itself. **Historical:** before the owner switch the binding was inert, mode `external`, and a deploy did not apply `0017`.

## Monitor (AIR-349)

One more tick on the existing hourly cron, two D1 tables (`monitor_control`, `monitor_incident`) and, once the owner configures it, one outbound alert channel (the generic HTTPS webhook, or the fixed Telegram Bot API endpoint chosen by `MONITOR_TRANSPORT`) and one dead-man ping. No new Worker, Workflow, trigger or binding. See [ADR 0095](../adr/0095-cloudflare-native-production-monitor.md) and [ADR 0097](../adr/0097-monitor-telegram-bot-api-transport.md).

The Worker declares a fourth cron entry, `11-59/15 * * * *` UTC, that runs the Catalog Enrichment reconcile and, since AIR-993, a start-only retry of a missed daily EPG run ([ADR 0219](../adr/0219-discovery-film-enrichment-and-refresh.md), [reconcile in the contract](../reference/domain/catalog-enrichment.md), [activation runbook](../runbooks/catalog-enrichment-producer.md#activating-the-rated-scope-c2-air-607)); `src/worker.js` dispatches the exact expression first and the branch runs no other EPG work and none of the Ratings, Monitor or Discovery work. The Catalog Enrichment reconcile is idle while the producer's control is not `active`. The diagram above is not exhaustive and is unchanged.
