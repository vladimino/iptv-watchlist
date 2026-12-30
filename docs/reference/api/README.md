# API reference

Current interface contracts, not a grant of production writer access:

- [MCP transport, tools and authorization](mcp.md)
- [Monitor status and synthetic test](monitor.md)
- [Enrichment endpoints, taste profile, EPG pipeline, and mood vocabulary](enrichment.md)
- [Events log objects](../domain/events.md) — stored activity events, including the taste-profile publication event
- [Catalog of available films outside the watchlist (read-only)](catalog.md)
- [«Программа»: the window index of shows and the Film cards (read-only, ADR 0284)](guide.md)
- [Continuous prediction runner](prediction-runner.md)
- [Run-step diagnostic provenance](run-diagnostics.md)
- [«Особо жду»: the owner's Film subscriptions, `GET`/`POST /api/anticipated` (ADR 0285)](anticipated.md)
- [Collections: `/api/collections`, `collection_*` on `/mcp/site` and the batch import (ADR 0321)](collections.md)
- [Favourite channels of «Программа», `GET`/`POST /api/channel-favourites` (ADR 0294)](channel-favourites.md)
- [Notification Center: feed, read state and type settings, `/api/notifications` and `/api/notification-settings` (ADR 0291 stage 1)](notifications.md)
- [Read-only prediction queue diagnostics](prediction-diagnostics.md)
- [Read-only per-film prediction, rating and Diary viewing history](film-history.md)
- `GET /api/enrichment/quality` is retired and answers `410` (AIR-996): the report read the frozen Letterboxd fact records.
- [Prediction assessment contract (Accepted architecture, ADR 0132; implemented in code, no caller)](prediction-assessment.md)
- [FilmAggregateV1: the unified read of one Film (internal, dormant; ADR 0216)](film-aggregate.md)
- [Read-only D1 catalog views: persons, filmographies, duplicate review, and one derived Person identity read](d1-catalog.md)
- [Failed reads of the programme and the Watchlist: typed refusals and the retry, no answer from R2 mirrors (ADR 0177 retired)](degraded-reads.md)
- [GET and HEAD read side effects: route inventory, MCP read tools, scenarios and the baseline of the reads that still write](read-side-effects.md)
- [Owner admin API: pinned programme snapshot, Film/Person search, quality queues, data health, limb, recovery reads and the guarded reconsideration of one discovery observation](admin.md)
- [Guarded owner actions: preview, explicit confirmation, idempotent CAS execution, receipt; contract, fixture exemplar and the one production capability `discovery_reconsider`](admin-actions.md)

See [runbooks](../../runbooks/README.md) for approved operator procedures, [domain](../domain/README.md) for identity/scoring and [integrations](../integrations/README.md) for Letterboxd. Runtime truth requires separately authorized verification.
