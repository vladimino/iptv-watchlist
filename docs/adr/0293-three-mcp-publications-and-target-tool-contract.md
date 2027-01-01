# ADR 0293: publish three MCP endpoints by audience, over shared Worker services

**Status:** Accepted  
**Original decision date:** 2026-12-24  
**Recorded at:** 2026-12-24  
**Approval source:** [Delivery Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2140#issuecomment-8034456058) (the record accepted as written, 2026-12-24)  
**Related work:** [AIR-972](https://trello.com/c/5RREDn8F), [AIR-971](https://trello.com/c/z5CFPMnS)  
**Supersedes:** When delivered, in part ADR 0004, 0039, 0164, 0176 and 0270, and every record that binds an admin write to its browser route (0061, 0068, 0165, 0181, 0207, 0211, 0214, 0273, 0292), as listed in [Amendments](#amendments-to-earlier-records)  
**Superseded by:** in part [ADR 0335](0335-the-mcp-publication-of-the-retired-prediction-runner-is-removed.md) (the `/mcp` publication and its tool table)

This record is a target. It delivers no code, endpoint, Access application or connector.

## Context

`/mcp` publishes 26 tools on `main` at `f36c97d` (`src/mcp.js`). AIR-971 removed seven and `person_search_index_operator` was added after the 20 December audit. One list serves four external Prediction Scheduled Tasks, interactive diagnostics and one-off operators. There is no tool that answers a user question about the catalogue, programme, people or Watchlist, and no tool for ordinary admin work.

## Decision

### Publications

| Path | Audience | Content |
| --- | --- | --- |
| `/mcp` | The external Prediction client | Predictions Runner only |
| `/mcp/site` | The owner's interactive assistant | Site, status and admin capabilities |
| `/mcp/ops` | The owner or coordinator during an operation | Rare and temporary operators and detailed diagnostics |

All three use the same Worker services and domain functions. MCP holds no second read model, query or writer. Each new path needs its own Cloudflare Access coverage (Managed OAuth, owner only) and the Worker verifies the audience of the path it serves; an Access change is a separate owner operation. Without that configuration a new path refuses every request.

The external Prediction client stays. The contract does not name a vendor. Batch v2 and the Runner tool names do not change, so this ADR alone requires no Scheduled Task change.

### `/mcp` Predictions Runner

`probe_read`, `enrichment_runner`, `enrichment_status`, `enrichment_queue`, `enrichment_schema`, `enrichment_profile`, `prediction_batch_start`, `prediction_batch_manifest`, `prediction_batch_validate`, `prediction_batch_hold`, `prediction_batch_submit`, `prediction_heartbeat`, `prediction_complete`.

### `/mcp/site`

Names are the target contract; a delivery card may refine arguments, not the boundary.

| Capability | Existing backend | Gap |
| --- | --- | --- |
| `system_info`, `system_status`, `automation_status` | feature flags, monitor, health, sync and pipeline status | one aggregate; unknown stays `unknown`; Worker observations are separate from the external Task registry |
| `events_search` | event pages | no text or type filter |
| `film_search`, `film_get`, `film_history`, `film_prediction` | catalogue search, Film page, history | prediction projection |
| `person_search`, `person_get`, `person_filmography` | Person catalogue and page | none known |
| `programme_search` | programme and guide routes | no server-side search or paging |
| `watchlist_get` | Watchlist | no paging or filter |
| `finds_search` | available catalogue | cursor paging to confirm |
| `taste_profile` | enrichment profile | none known |
| `prediction_quality` | none live | deferred; not part of the first delivery |
| `admin_inventory`, `admin_settings` | bounded admin reads ([ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md)) and settings | MCP projection |
| `admin_preview`, `admin_execute` | [guarded owner actions](../reference/api/admin-actions.md) and admin writes | see below |

Lists are filtered, sorted and paged on the server; each delivery card states the page and byte limits of its tools. Read tools write nothing ([ADR 0107](0107-get-head-read-side-effect-boundary.md)) and join the read baseline. The outbound TMDB status probe is not exposed.

### Admin writes over MCP

Every admin action (the `/api/admin/` writes) is in scope for preview and execute from `/mcp/site`; owner writes outside the admin API, such as the watched mark, are not decided here. An action is published only when it meets all of:

1. a typed, allowlisted capability with closed arguments; no arbitrary HTTP, SQL, key or path;
2. a preview that writes nothing;
3. a server-issued confirmation bound to that exact scope, with an expiry;
4. a fresh read and compare-and-swap at execution, with an idempotency key;
5. a receipt and a readback.

An action that does not yet meet them stays UI-only until its delivery card brings it to the contract. A file upload (for example the Letterboxd archive ZIP) stays in the UI, because a request body is capped at 64 KiB. The archive import remains the one press of [ADR 0292](0292-letterboxd-archive-import-is-one-server-side-job.md); this record adds no confirmation step to it.

`/mcp/site` and `/mcp/ops` accept a request only when the Worker has verified the signed Access JWT for that path's audience **and** that its identity is the configured owner (`ADMIN_OWNER_EMAIL`); a missing configuration refuses every request. MCP execution calls the domain function with that principal. It does not call the browser admin routes and does not weaken their Origin, header or audience checks. `admin_execute` is annotated as a destructive write so that clients can ask before calling it.

The confirmation does not prove that a human approved: the agent can send it itself, and titles, feeds and provider text returned by read tools are untrusted input that may try to make it do so. The owner chose full execution over read-and-preview with this stated. The remaining human gate is the client's own tool approval.

### `/mcp/ops`

| Tool | Retirement condition |
| --- | --- |
| `discovery_workflow_rollover`, `epg_workflow_rollover` | permanent while the Workflows exist |
| `person_search_index_operator` | the owner no longer needs index repair or rebuild |
| `prediction_queue_overview`, `prediction_pending` | replaced by computed diagnostics ([ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md)) |
| `prediction_film_diagnostics` | covered by `film_prediction` |
| `epg_status`, `epg_pipeline_status`, `ratings_sync_status`, `feature_flags` | covered by `automation_status` and `system_info`, runbooks updated |
| `film_localization_diagnose` | the dormant localization reconciler is removed |

`probe_read` is available on every path. `enrichment_queue` keeps its name on the Runner; where ADR 0245 replaces what it reads, only its answer is computed. `watchlist_membership_operator` and `producer_chain_operator` are not carried over: they are removed once a live read shows the membership marker open and no open producer chain, and their runbooks record no restore or resume obligation that needs them. If that is not shown, they move to `/mcp/ops` with that condition.

### Old and new contracts

| Today on `/mcp` | After the cut |
| --- | --- |
| the 13 Runner tools above | unchanged on `/mcp` (`probe_read` also on the two new paths) |
| `discovery_workflow_rollover`, `epg_workflow_rollover`, `person_search_index_operator`, `prediction_queue_overview`, `prediction_pending`, `prediction_film_diagnostics`, `epg_status`, `epg_pipeline_status`, `ratings_sync_status`, `feature_flags`, `film_localization_diagnose` | `/mcp/ops`, same names, until the condition above |
| `watchlist_membership_operator`, `producer_chain_operator` | removed, or `/mcp/ops` (see above) |

### Transition

A hard cut without aliases: one release removes the moved tools from `/mcp`. Until that release they are served both there and on their new path. The order is:

1. deliver `/mcp/site` and `/mcp/ops`, inert until Access covers them;
2. the owner configures Access and adds the connectors; verify with `probe_read`;
3. one cut release reduces `/mcp` to the Runner list and updates server instructions, runbooks and tests together.

Admin actions and query gaps are delivered in later slices; each adds tools without changing the boundary above.

## Amendments to earlier records

They take effect only when the corresponding delivery ships; until then the earlier text describes the system.

| Record | Change |
| --- | --- |
| [ADR 0004](0004-mcp-access-boundary.md) | the boundary of one exact `/mcp` path becomes three exact paths, each with Access coverage and a narrow allowlist |
| [ADR 0164](0164-controlled-discovery-workflow-rollover.md), [ADR 0176](0176-controlled-epg-workflow-rollover.md) | the rollover operators move to `/mcp/ops`; their guards are unchanged |
| [ADR 0039](0039-allowlisted-feature-flag-readout.md) | the flag readout moves to `/mcp/ops` and is covered by `system_info`; it is bound to that path's Access audience |
| [ADR 0211](0211-catalog-enrichment-producer.md) | the Catalog Enrichment owner write also has an MCP path |
| [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md) | "all writes go through the name-review route family, no new write API" now allows the same domain writer to be called from `/mcp/site`; there is still no second writer |
| [ADR 0214](0214-film-metadata-per-field-provenance.md) | `/mcp/site` is an owner route for film metadata commands: the same writer and `origin = owner_route`, no schema change |
| [ADR 0061](0061-discovery-observation-index-and-reconsider.md), [ADR 0068](0068-letterboxd-archive-confirmed-apply.md), [ADR 0165](0165-scoped-prediction-recovery-intent.md), [ADR 0181](0181-owner-confirmed-group-assign-of-selected-observations.md), [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md), [ADR 0292](0292-letterboxd-archive-import-is-one-server-side-job.md) | their admin writes also have an MCP path |

**General rule.** Any accepted record that says an admin write goes only through its browser route, or requires that route's `Origin`, `X-IPTV-Admin-Action` or content-type checks, keeps that rule for the browser. The same domain writer may also be called from `/mcp/site` after the Worker has verified the JWT and the configured owner, with the domain's own gates, compare-and-swap, receipts and the capability conditions above. Those browser checks guard against cross-site requests; the capability conditions replace them on MCP. The table lists the records found by a search of `docs/adr`; the rule also covers one the search missed. For ADR 0292 this covers only steps that need no file upload.

## Amendment (2026-12-25): taste-profile publication

**Accepted.** Decision date: 2026-12-25 (Europe/Madrid; 2026-12-24 UTC), AIR-1126. Selected option: Taste Profile publication through preview → confirm → run; it does not authorize publishing any profile in production. the taste-profile publication of [ADR 0031](0031-selective-prediction-profile-compatibility.md) is published on `/mcp/site` through `admin_preview` and `admin_execute`. It is not an `/api/admin/` write, so this record had not decided it. The five capability conditions above apply; the writer, its validation, the owner approval of a selective impact and the version compare-and-swap are unchanged. `/mcp` and the external Prediction client still cannot publish. No other write outside the admin API is decided by this amendment.

**Approval source:** [Delivery Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2211#issuecomment-8049333971)

## Alternatives considered

- **One endpoint with a smaller list.** Cheapest; the Prediction Tasks would see admin tools. Rejected by the owner.
- **Two endpoints** (Runner with operators, plus site). One Access application less; the Tasks keep seeing operator tools. Rejected by the owner.
- **Read and preview only, or a narrow reversible allowlist, for admin writes.** Smaller injection risk; not chosen by the owner.
- **Time-boxed aliases and overlap of old and new names.** Not chosen by the owner.
- **Move Predictions into the Worker.** Needs a paid model API, credentials and a new trust boundary; not chosen.

## Consequences

- The Runner client sees 13 tools and no admin or operator surface.
- Two new Access applications or destinations, audiences and connectors to maintain; Access behaviour for paths below `/mcp` must be verified before delivery.
- An interactive assistant connected to `/mcp/site` can change owner data. A mistaken or injected action is limited by the typed allowlist, CAS and receipts, not prevented; reversibility depends on each capability's compensation.
- Clients cache tool lists and must reconnect after the cut.

## Recovery and migration boundary

Before the cut, removing the new paths is a code revert. Reverting the cut release restores the old `/mcp` list; it reverts no Access, connector or data change. Access configuration, connectors, any Scheduled Task change and any data write need their own owner authorization.

## Evidence

- **Original decision:** owner direction of 20 December 2026 on [AIR-972](https://trello.com/c/5RREDn8F); four choices given by the owner on 24 December 2026.
- **Implementation:** not delivered.
- **Dated verification:** code and document reading at `f36c97d`; no live tool-list or usage read.
- **Uncertainty:** Access path matching and connector behaviour for `/mcp/site` and `/mcp/ops`; whether the retirement preconditions of the two migration operators hold live.

## Follow-ups

Delivery cards are created after acceptance. Acceptance checks of the site endpoint:

- what to watch after 21:00 Madrid: `programme_search` by time, with prediction and watched facts;
- unwatched films with a named actor predicted 4+: `person_search`, then `person_filmography` with filters;
- why an automation failed: `automation_status`, with `unknown` where the Worker has no observation;
- an identity correction applied: `admin_execute` receipt, then `admin_inventory` or `film_get` readback.

Found while checking docs against routes, to be fixed with the first delivery: `GET /api/catalog/search` is registered and documented in the catalogue reference, but the exact GET route list in [read side effects](../reference/api/read-side-effects.md) omits it and newer catalogue and guide routes.
