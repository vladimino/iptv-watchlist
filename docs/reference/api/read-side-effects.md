# GET and HEAD read side effects

The maintained inventory of the read routes of the Worker, of its pages and of its MCP read tools, and the **baseline of what a read may still do** (since AIR-416: nothing in storage). The decision is [ADR 0107](../../adr/0107-get-head-read-side-effect-boundary.md) (Accepted); the dated findings are in the [audit of 2026-11-10](../../evidence/api/air-412-get-head-audit-2026-11-10.md); the picture is [read paths and repair owners](../../architecture/read-side-effects.md). The contract is executable: `tests/get-write-audit.mjs` (inventory, scenarios, comparison), `tests/get-write-audit-lib.mjs` (instrumented R2 and D1, scenario builder), `tests/get-write-audit-harness.mjs` (proves the instruments see every kind of effect) and `tests/get-write-baseline.mjs` (registry and baseline). This page grants no production access: the audit never calls Cloudflare, TMDB or production.

## Contract

A GET or HEAD, and every helper it calls, performs no R2 `put` or `delete`, no D1 `INSERT`, `UPDATE`, `DELETE` or DDL, creates no Workflow instance, dispatches no continuation, schedules no `waitUntil` work and sends no outbound request except a registered read-only GET. The effects the audit reports for one request:

| Effect | Reported as |
| --- | --- |
| R2 write | `put:<key>`, `delete:<key>` (a conditional put is a put; reverse-timestamp prefixes of journal keys are written `<ts>`) |
| D1 write | `d1:<VERB> <table>`; the exact normalized statements are compared too. A statement that is neither a read nor a recognized write is `d1:UNCLASSIFIED ...`; a changed database file with no classified statement is `d1:UNREPORTED_FILE_CHANGE` |
| Outbound request | `fetch:<METHOD> <url without query>`; a body is `METHOD+body` |
| Background work | `background:<n>` (`waitUntil`), `dispatch:<n>` (`DiscoveryContinuation`), `workflow:<n>` (a Workflow `create`) |

## Inventory

The routes are derived from the production bundle by the audit, then checked against the registry in `tests/get-write-baseline.mjs`.

- **Exact GET routes (28):** `/api/catalog/available`, `/api/enrichment/{diagnostics/accuracy, diagnostics/export, diagnostics/snapshot, discovery/status, footer/status, history, moods/diagnostics, pipeline/status, profile, quality, queue/status, ratings/status, runner, runs, schema, status, view}`, `/api/events`, `/api/integrations/tmdb/status`, `/api/letterboxd/diary`, `/api/letterboxd/ratings/status`, `/api/monitor/status`, `/api/programme`, `/api/started`, `/api/status`, `/api/ui/filter-presets`, `/api/watchlist`. A route with a required query is requested with one (`history`, `diary`). The operational Discovery status (`pipeline/status?view=operational`, also through `discovery/status` and MCP `epg_pipeline_status` with `view`) is audited as two extra samples: one consistent batch of single-row SELECTs, no write, no ledger read ([ADR 0115](../../adr/0115-discovery-operational-status-view.md)).
- **Prefix and by-path routes**, each registered with the GET samples that stand for it: `/api/admin/` (overview, films, people, one film, one person), `/api/admin/health`, `/api/admin/limbo`, `/api/admin/identity-work`, `/api/admin/posters`, `/api/admin/prediction-recovery`, `/api/admin/prediction-recovery-intent/` (two previews and one cohort read; the confirm and cancel are POST only), `/api/admin/discovery-recovery` and `/api/admin/discovery-recovery/` (both receipt reads), `/api/d1/` (status, one identity, and the four retired views that answer a typed `410` without reading storage: persons, review, one film, one person), `/api/catalog/film/<id>` (four ids), `/api/catalog/watched` and `/api/admin/letterboxd-archive/` (POST only, asked with GET), `/api/letterboxd/baseline/`, `/api/ui/filter-presets/`. A prefix the dispatcher adds and the registry does not know fails the audit.
- **POST-only routes (25 extracted)** are asked with GET and must do nothing (they answer 404 or 405).
- **Pages (16):** `/`, `/admin`, `/admin/health`, `/admin/limb`, `/admin/limbo` (redirect), `/admin/identity`, `/admin/posters`, `/admin/letterboxd`, `/admin/actions`, `/events`, `/film/<id>` and the static scripts and styles; GET and HEAD, assets only.
- **HEAD:** every read route is also requested with HEAD in every scenario. An API route answers 404 or 405 to HEAD and must have no effect.
- **MCP:** `tools/list` is the inventory. Read tools (19) are called in every scenario: `probe_read`, `probe_echo`, `feature_flags`, `epg_status`, `epg_pipeline_status`, `enrichment_schema`, `enrichment_profile`, `enrichment_runner`, `enrichment_queue`, `enrichment_status`, `prediction_queue_overview`, `prediction_film_diagnostics`, `prediction_batch_validate`, `prediction_pending`, `prediction_hot_parity`, `film_localization_diagnose`, `prediction_batch_manifest`, `prediction_batch_key`, `ratings_sync_status`. Write tools (13) are registered and never called: `epg_sync_start`, `epg_sync_step`, `prediction_batch_start`, `prediction_batch_submit`, `prediction_batch_hold`, `prediction_heartbeat`, `prediction_complete`, `discovery_workflow_rollover`, `epg_workflow_rollover`, `letterboxd_claim_backfill`, `watchlist_membership_operator`, `producer_chain_operator`, `film_localization_repair` (AIR-664: `preflight` and `recover` read D1 and the private R2 prefix only, `apply` and `restore` write). A tool in neither list fails. `readOnlyHint: true` means no effect in any scenario.

## Scenarios

| Scenario | Storage |
| --- | --- |
| `r2` | R2 authority, healthy; no D1 binding |
| `r2-pending` | R2 authority; an undelivered stop event, a run whose lease expired, an expired runner and resolver lease, a personal-ratings seed not yet merged into the view index |
| `empty` | R2 authority, nothing seeded (missing seed) |
| `d1` | D1 authority for the published EPG, discovery and owner review; a real published generation; R2 mirrors current |
| `d1-mirror-missing` | D1 authority; the R2 compatibility mirrors are missing |
| `d1-mirror-stale` | D1 authority; the R2 mirrors belong to an older generation |
| `d1-held` | D1 published EPG with `cutover` held (the fence) |
| `d1-pending` | `d1` with the same pending work as `r2-pending`; the prediction domain on D1 intents |

Every probe starts from a copy of the scenario's database file and a fresh bucket, so a request never sees what an earlier one wrote and a repeat is a separate, equal probe. The `*-pending` scenarios run a build of the same bundle with a non-empty personal-ratings seed (the repository ships an empty one for a private build to replace). The ratings, metadata-cache and Film/Person authorities stay on R2 in every scenario.

## Baseline: what a read still does

No read writes storage in any scenario ([AIR-413](https://trello.com/c/orvuzDW5) to [AIR-416](https://trello.com/c/f7FX4Elk) removed the last writers). The only entry left in `tests/get-write-baseline.mjs` is the registered outbound read; the audit fails on any other effect.

| Baseline entry | Reads | Effects | Removed by |
| --- | --- | --- | --- |
| `tmdb-status-probe` | `GET /api/integrations/tmdb/status` | One outbound `GET https://api.themoviedb.org/3/movie/11` with the Worker secret; no storage write. AIR-604: it also reads the shared upstream cooldown (`peek`, a D1 `SELECT`; with an enforced active `tmdb` cooldown it answers `503 upstream_cooldown` without the request) and never writes it, a 429 included ([contract](../integrations/upstream-cooldown.md)) | none (registered outbound read) |

AIR-374 P4 adds only SELECTs of the Film/Person marker tables to `GET /api/d1/*` and, at `open`, SELECTs of `tmdb_retirement_decision`, `film_external_id`, `film_redirect` and `film_rated_admission` to `GET /api/catalog/film/<tmdbId>` (and at `open` that route no longer reads the two R2 objects of the archive fallback). No writing read is added; the baseline above is unchanged and `tests/get-write-audit.mjs` passes unmodified. AIR-690 narrows `GET /api/d1/status` to three `COUNT(*)` SELECTs and the version SELECT (fewer reads than before: no `actual_rating`, `prediction_current`, `candidate`, `import_receipt` or projector reads); it adds no write, and the six `/api/d1/` samples of the baseline are unchanged ([contract](d1-catalog.md#d1-status-contract)).

AIR-499 (catalog metadata slice) gates `GET /api/catalog/available`, `GET /api/catalog/film/<tmdbId>` optional context and `ratingsFilmLabels` the same way for frozen `metadata.json`: only the explicit local stand-in keeps the R2 object; at `open` bounded SELECTs of `film`, `film_metadata`, `film_dimension` and `film_external_id` (`catalogMetadataFromD1`, chunks of 1500 ids, cap 20000) replace it; the marker is re-read after `predictionFreshness` before a successful answer; `held` / `r2` / `prepared` / unreadable / generation move are typed `503` without R2 fallback. No writing read is added.

 AIR-499 (admin dictionaries slice) gates `GET /api/admin/overview` (and the other snapshot GETs that share `adminLoadSnapshot`), `GET /api/admin/health`, `GET /api/admin/limbo` and `POST /api/admin/letterboxd-archive/preview` the same way for frozen `titles.json` / `people.json` / archive `metadata.json`: only the explicit local stand-in keeps the R2 objects; at `open` bounded SELECTs replace them (`catalogTitlesFromD1`, `catalogPeopleFromD1`, `catalogMetadataFromD1` of ZIP/programme ids); the marker is captured once and re-read after the last awaited work before a successful answer; `held` / unreadable / generation move are typed `503` without R2 fallback. No writing read is added.

AIR-499 (footer/export slice) gates `GET /api/enrichment/footer/status` and `GET /api/enrichment/diagnostics/export?group=global` the same way for frozen `metadata.json` (and `titles.json` on the export): only the explicit local stand-in keeps the R2 objects; at `open` bounded `catalogMetadataFromD1` / `catalogTitlesFromD1` of ids already named by watchlist, programme, catalog and view-index replace them (cap 20000, typed STOP above it); the marker is captured once and re-read after the last awaited work (footer: after `predictionFreshness`) before a successful answer; `held` / unreadable / generation move are typed `503` without R2 fallback. No writing read is added.

AIR-593 adds to `GET /api/enrichment/footer/status` the canonical Producer source: three indexed D1 SELECTs (plus at most one conditional indexed SELECT of an earlier generation, AIR-692) through the Monitor's own reader (`readProducerMonitorFacts`; none while the delivery hold is on) and the stored Monitor clock from the `monitor/state.json` read the footer already made for the poster markers. Nothing is written: the clock is read, never stored, and `Monitor.run` is not called. Contract: [enrichment reference](enrichment.md#footer-source-for-the-canonical-producer).

The Discovery queue reads of `GET /api/enrichment/footer/status`, `GET /api/enrichment/pipeline/status` (both views, and the MCP tool `epg_pipeline_status`) and `GET /api/admin/health` go through one bounded reader ([Discovery queue state](enrichment.md#discovery-queue-state)): at D1 Discovery authority one batch of single-row SELECTs (`readOperationalSnapshot`, the lease row with its holder kind) and the read-only gate read of the EPG-priority pause (`readDiscoveryGates`); otherwise five small R2 GETs. The detailed status classifies the records it already read and adds only the Workflow record and the pause read. No lease is taken, no Workflow is created, nothing is written, and the classification is computed on each read, never stored.

AIR-374 P4b (slice 2) gates `GET /api/programme` and `GET /api/watchlist` by the Film/Person marker, read first on every request: only the explicit local stand-in reads `titles.json`; at `open` the frozen mirror is not read and the provisional titles come from bounded SELECTs of `film_dimension` (localization) and `film_external_id`, one per chunk of 1500 ids of a JSON id list (`json_each`; about 5 statements at the real catalogue size; more than 20000 Films is a `503`); `held`, an installed `r2` or `prepared` marker and an unreadable marker answer `503 {error:"storage_unavailable",reason}` before any R2 read; the marker is read again at the last async boundary, after every awaited read (titles, owner reviews, `sync.json`) and right before a successful answer, on both routes and every marker state, including the empty watchlist answer, so a move mid-read is a `503` (`film_person_generation_moved`). `programme.json` and `watchlist.json` stay independent EPG documents and are still read from the published generation. No writing read is added; the baseline above is unchanged and `tests/get-write-audit.mjs` passes unmodified.

`GET /api/catalog/available` and `GET /api/enrichment/view` remain query-only under a live Discovery Workflow: they do not write D1 or R2 when `routeRead` takes a catalog snapshot, and a `503` with `Retry-After` does not schedule work. The browser may repeat that GET once; the second request is still a GET. The compiled ratings seed on `GET /api/enrichment/view` and catalog reads is now a pure in-memory overlay; an explicit stored `actualRating: null` wins over the seed. With the ratings marker open, that GET also replaces personal fields from `ratings_view` in keyset pages; those statements are SELECTs. The published-generation pin is query-only: GET never repairs R2 compatibility mirrors ([ADR 0108](../../adr/0108-epg-mirror-reconciliation-writer.md)). `GET /api/events` reads the journal page and nothing else: delivery of an undelivered run event belongs to `prediction_batch_start` ([events](../domain/events.md), [AIR-416](https://trello.com/c/f7FX4Elk)).

## Degraded reads (ADR 0177)

`GET /api/programme`, `GET /api/watchlist` and `GET /api/catalog/film/<tmdbId>` may answer from the R2 compatibility mirrors after a typed temporary authoritative failure ([contract](degraded-reads.md)). That path performs R2 GETs (and one bounded `list` of `epg/generations/`) and **no write of any kind**: no R2 PUT or delete, no D1 statement, no reconcile. It is not a new writing read and adds no entry to the baseline below; `tests/mirror-fallback-routes.mjs` asserts the zero writes and `tests/mirror-read-write-fence.mjs` that no write route can reach the mirror reader.

## Changing a read route or a writer

- **A new read route, page or MCP tool:** it is found by the audit. Register a prefix in `PREFIX_ROUTES` (one GET sample per distinct read), a tool in `MCP_READ_TOOLS` or `MCP_WRITE_TOOLS`; it must have no effect.
- **Fixing a baseline writer:** delete its entry in the same PR that moves the write to its owner writer. The audit then fails on any effect of that read. An entry the audit cannot reproduce fails the test as stale.
- **A new writing read** is not added to the baseline: it needs an ADR change.
- **A scenario that a fix needs** (for example the ratings domain on D1) is added to `SCENARIOS` in `tests/get-write-audit-lib.mjs`; the harness test shows how the instruments are verified.

## Auxiliary prediction state reads (ADR 0194, dormant)

The manifest part readback and the outbox status read the auxiliary D1 tables only (pieces by run, rows by identity or by an index) and write nothing: no row, no object, no lease. The marker read is held for the request. They add no writing read to the baseline.

## FilmAggregateV1 (ADR 0216, dormant)

The internal `GET`/`HEAD /api/internal/film-aggregate` handler ([contract](film-aggregate.md), AIR-647) is not in the bundle, so the bundle audit does not see it. `tests/film-aggregate.mjs` audits it directly (ADR 0216 test 17): every verdict, GET and HEAD, leaves the database byte-identical, runs only single plain `SELECT` statements, touches no R2 and no network, and other methods are `405`. The sections' D1 binding refuses any other statement before it runs. `tests/film-aggregate-route-audit.mjs` runs the real built handler (with the readiness) through the bundle audit's own harness over the eight storage scenarios before registration and requires no effect. Activation (AIR-648) must register the route with the bundle audit (the dispatch, `tests/get-write-baseline.mjs`, this page), with no effect.

The dormant multi-alias history reader `readFilmHistory` ([film history](film-history.md#multi-alias-history-air-650-offline-not-live), AIR-650) has no route and is not in the bundle. `tests/film-history-aggregate.mjs` audits it the same way (ADR 0216 test 26): the database stays byte-identical, only single plain `SELECT` statements run through the counted binding, no R2 and no network. The injected sources are read-only readers. Activation (AIR-651) must register its route with `tests/get-write-audit.mjs`.

## Catalog Enrichment effective state

`GET /api/admin/films/<id>/metadata` (AIR-634, ADR 0214 decision 9) reads the Film's `film_metadata`, its per-field provenance, the Catalog Enrichment state rows, the redirect sources and one bounded page of `film_metadata_history`. It issues only `SELECT` statements, repairs nothing and writes nothing; the GET write audit holds it to no effect in every scenario (a sample path is registered in `tests/get-write-baseline.mjs`). `POST` on the same path is the owner-only command route. See the [admin API](admin.md#film-metadata-owner-api-apiadminfilmsidmetadata).

`GET /api/admin/settings` reads the producer's control row, scopes, newest outbox entry, inbox counts, due counts, active upstream cooldowns and the rows that need attention. It issues only `SELECT` statements, writes nothing, makes no outbound request and starts no run; the GET write audit holds it to no effect in every scenario. `POST /api/admin/settings/catalog-enrichment` is registered as POST-only: a GET on it is `405` with no effect. See the [admin API](admin.md#catalog-enrichment-control-apiadminsettings).
