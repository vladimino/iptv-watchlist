# Catalog poster hydration: scoped maintenance and authorization

Catalog-only films offered in the «Находки» section show the year placeholder when their catalog record has `poster: null` and the `metadata.json` fallback has nothing for them. The decisions are [ADR 0020](../adr/0020-owner-triggered-catalog-poster-hydration.md), [ADR 0048](../adr/0048-permanent-catalog-poster-maintenance-route.md) and [ADR 0063](../adr/0063-catalog-poster-negative-index.md); the route, outcomes and write rules are in the [catalog reference](../reference/api/catalog.md#poster-hydration). This page is the procedure. The route is a permanent owner-only maintenance tool for restoring posters, for example after a mass TMDB discovery failure; it has no switch of its own (the former `CATALOG_POSTER_HYDRATION` is retired and inert). Access is the Worker's owner-only Cloudflare Access. A bounded poster sweep is a **candidate for L2 remediation** under [authorization policy](../process/authorization-and-escalation.md), because the current route has generation, lease, budgets and receipts. AIR-358 does **not** authorize new autonomous sweeps: production writes still require a scoped owner-approved execution plan until an independent contract/runtime review explicitly enables an enforceable L2 standing authorization. A code deploy approves none. The route itself is a bounded manual operation; the separate [weekly automatic retry](#weekly-automatic-retry) is a different path with its own gate. The owner page `/admin/posters` is read-only and does not run these steps ([below](#the-admin-page)).

## Plan

1. **Read-only count.** `POST /api/enrichment/catalog/posters` with `{}` through the Access-protected site, from the same origin. Record `programmeRunId`, `catalogRecords`, `missingPoster`, `verifiedMissing`, `actionable`, `noPosterHeld`, `identityReview`, `unverifiedMissing` and the sampled `ids`. No TMDB request and no write happen. `ids` are the actionable queue, not every verified record without a poster. `unverifiedMissing` records are out of scope for this procedure. `noPosterHeld` waits until the date on the index; `identityReview` is not retried by this plan. A `503` `Poster negatives unreadable` means the queue is unknown: do not treat it as empty and do not continue.
2. **Bounded calls until `done`.** Under the execution approval, call `{"dryRun": false, "limit": 10}`, then repeat with `"cursor"` set to the returned `nextCursor` (an empty string means "start again at the first record"). Stop with success when a response has `done: true` (`nextCursor` is then `null`). `done` means the actionable queue was walked. Records TMDB has already refused are not in it, and `missingPoster` can stay above zero. Keep the per-film `outcomes` and `writes` of every call as the receipt. An outcome with `negativeSaved: false` was not stored; the next ordinary call from the start will ask for it again.
   - A `409` with `Resolver is writing the catalog`: wait for the discovery chunk to finish and repeat the same call; never override the lease.
   - `rate_limited` with `retryAt`: wait until `retryAt`, then repeat the same call.
   - `generationChanged: true` or `leaseLost: true`: repeat the same call later. Look at `writes`: a copy written before the stop already holds correct posters; the next call re-reads both copies and completes the other one.
   - To keep a sequence of calls on the generation recorded in step 1, add `"expectedProgrammeRunId": "<programmeRunId>"` to every call. Once another generation is published the route answers `409` `Programme generation changed` before any TMDB request and any write; start again from step 1 for the new generation.
   - **Attempt bound:** stop after at most 5 consecutive calls that hydrate nothing and return the same `nextCursor`, or after 30 calls in total. Report the `retryable` ids of the last response with their outcomes (`tmdb_failed` errors, `catalog_changed`, …) to the owner. Do not skip a retryable record by editing the cursor without a separate decision; `done` is only meaningful for a cursor chain that started without a cursor.
   - `no_poster_on_tmdb` is remembered for 90 days and then becomes actionable again if the poster is still missing. `tmdb_id_mismatch` is remembered until the verified id changes and is not retried by an ordinary call. It is stored only when TMDB returned a different valid numeric movie id. An HTTP 200 with a missing, null, zero or non-numeric id is `tmdb_failed` and stays in the ordinary queue. To ask one remembered id again before its date, under the same execution approval, send one call `{"dryRun": false, "recheck": ["<tmdbId>"], "expectedProgrammeRunId": "<programmeRunId>"}` with no cursor. Do not edit the sweep cursor to reach it.
3. **Read-only verification.** `GET /api/catalog/available`: `posterCoverage.catalog` grows by the hydrated films that are currently available and `missing` shrinks; for the films the owner reported, `films[].poster` is a URL. A repeated step 1 shows the new `actionable` and the remembered counts. Then the owner's visual smoke on desktop and mobile: at least some «Находки» cards show an image instead of the year. A film whose TMDB answer was `no_poster_on_tmdb` keeps the placeholder; that is not a failed run.

## D1 authority (AIR-515)

While Discovery is `d1`/`open` the steps above run against the `discovery_admission` rows: counts, the queue and the preview come from D1, one D1 batch writes the poster, and nothing in R2 that holds the catalog is read or written (only `epg/catalog-poster-negatives.json`). `writes` has the single entry `discovery_admission`; `generationChanged`/`leaseLost` mean the batch was not written and the same call can be repeated. A `503` with `storageUnavailable` is a D1 or authority fault (nothing was written, no R2 fallback); with `writeUncertain: true` the D1 batch failed and may have committed, so repeat the read-only count of step 1 before any repeat. The runner stops with `storage_unavailable` or `write_uncertain` (no automatic retry). The merge of this change authorizes no sweep and no copy of historical R2-only posters: that needs its own operation-specific owner GO, after the read-only inventory of R2 posters that D1 lacks.

## The admin page

`/admin/posters` ([reference](../reference/api/admin.md#poster-coverage)) is read-only since AIR-816: it shows the canonical poster coverage from D1 and offers no run and no recheck. It does not show this route's queue, whose count is step 1 of the plan. Before starting this procedure check that it can help: it writes `discovery_admission.poster`, and a Film with a proved canonical identity shows only `film_metadata.poster`, which Catalog Enrichment fills. A Film the page lists as «Ещё не обогащены» needs that enrichment, not this route.

## Failure recovery

The two catalog copies are separate R2 objects and are not written atomically together. A call that stops between them leaves the published generation's copy with the poster and the live catalog without it; the response reports it per copy (`writes`) and per record (`writtenTo`). Nothing has to be undone: the poster is the TMDB asset of the record's verified id. The next call re-reads both copies, writes the missing one or reports the record again. A call that stops before the first write wrote nothing.

## Rollback

To stop, make no further execution call; nothing runs by itself. Posters already written stay: each is the TMDB asset of the record's verified id, in the same form the discovery writer stores, and nothing else in the record changed. Removing them would be a separate approved write that sets `poster` back to `null` for the listed ids from the receipts; no deletion step is part of this procedure. The route never writes the generation pointer, identity, shows or decisions. A code revert leaves `epg/catalog-poster-negatives.json` in place. Older code ignores it and shows those records in the ordinary queue again; deleting the object is not part of this procedure.

A code revert to a release that reads the former switch needs `CATALOG_POSTER_HYDRATION=on` restored on Worker `iptv` (owner authorization) before any execution call there; without it that code answers `409 Catalog poster hydration is off`. The dry run works either way.

## When to use

When the read-only count shows actionable records that matter to the owner, typically after a mass TMDB discovery failure. Each run needs an approved bounded execution scope (not necessarily repeated approval of every within-scope call), then the owner's visual smoke with at least some posters visible. Films TMDB has no asset for keep the placeholder until the remembered answer expires or a recheck finds one. A mismatch waits for an identity change or an explicit recheck. The manual procedure above is never scheduled; the recurring path is the weekly automatic retry below, which does not use this route.

## Weekly automatic retry

The decision is [ADR 0179](../adr/0179-weekly-automatic-catalog-poster-retry.md); the contracts are in the [catalog reference](../reference/api/catalog.md#automatic-weekly-retry), the [monitor reference](../reference/api/monitor.md#catalog-poster-stream) and the [events reference](../reference/domain/events.md#catalog-poster-weekly-report-catalog_posters). The code, the Monitor stream and the cron entry `24 3 * * *` UTC in `wrangler.jsonc` exist and are tested offline. **Nothing is activated or verified in production by the documentation or by a merge:** the cron takes effect only on a deploy that carries it, and activation needs a separate explicit owner GO on the Cloudflare schedule. Positive hydration is unproven until a real `poster_path` appears on a natural weekly run.

**What runs.** The first firing of each week (weeks start Sunday 00:00 UTC, normally the Sunday firing) runs a sweep of the verified Films without a poster whose hold has expired or that have no index entry, through the same core as the owner route. Other days the firing only resumes a run that is `pending` with its retry time reached. A firing with nothing to do reads one R2 object and writes nothing.

**Read the status (read-only).** Use only reads that cannot write:

1. The footer source «Постеры» (`GET /api/enrichment/footer/status`), the only projection of the checkpoint.
2. The weekly report in the Events Log, type `catalog_posters` (`deferred` and `final`, with checked, hydrated and still-without-poster counts).

The Monitor stream `catalog_posters`, Admin health and `/admin/posters` show the canonical coverage, not this writer (AIR-816): a failed or overdue weekly run raises no Monitor alert.

**What each state means.**

| State | Meaning and what to do |
| --- | --- |
| `healthy_idle` | The week has its receipt. Zero due films and 90-day holds are normal. Nothing to do |
| `grace` | No checkpoint yet and the first firing is not overdue. Nothing to do |
| `waiting` | A run is pending with a scheduled retry, or in progress. Wait for the next daily firing |
| `overdue` | The week's sweep (or the first one) has not left a receipt 26 h after its due firing. Check that the cron entry is in the live schedule (read-only schedules readout) and that the deploy carried it |
| `stalled` | An undelivered event or a stuck run or retry. The next firing replays owed events without TMDB; if it persists, report it to the owner |
| `lost` | A checkpoint existed and is now absent. Report it; do not recreate it |
| `unknown` | The checkpoint is unreadable or invalid. Report it; never treat it as healthy |
| `failed` | The run failed, the retry cap of six was reached or the rate limit persisted over two due firings. Owner decision needed |

**D1 visibility adapter (AIR-788, wired).** The daily firing passes `src/catalog-poster-events-d1.js` as its delivery port, and the adapter follows the one Events authority marker, read fresh at every call: on `legacy` the unchanged R2 journal path delivers, on `d1` the report is published to D1. Do not call the adapter from a manual operation, and do not read an owed entry or a `deliveredAt` mark as evidence that it ran. On the `d1` route ([AIR-720](https://trello.com/c/yO6f8omz)) an owed report is published to D1 first and acknowledged by the same checkpoint compare-and-swap afterwards; a lost reply or a lost compare-and-swap leaves it owed and the next firing replays it without TMDB, so the states above keep their meaning and a persistent `stalled` is still reported to the owner, never repaired by editing the checkpoint. Details: [events reference](../reference/domain/events.md#delivered-inert-d1-visibility-adapter-of-the-catalog-poster-events-air-788-adr-0240-decision-5-and-follow-up-3-class-b-external-witness).

**Do not.** Run the cron by hand, trigger a firing, call TMDB or POST the owner route to "make the week green"; edit, delete or recreate `epg/catalog-poster-weekly.json` or the Monitor markers in `monitor/state.json`; reset a lease; or create a Scheduled Task for it. A deploy does not run the sweep and grants no permission for a data operation. Activating the cron needs the owner's explicit GO on the Cloudflare schedule, with a read-only readback of the live schedule afterwards.

**Rollback.** A pull request that removes `24 3 * * *` from `wrangler.jsonc` and its dispatch in `src/worker.js` (and the branch), with its own deploy and a readback that the live schedule no longer lists it. Stored posters, negative-index entries, the checkpoint and delivered events are not rolled back; the manual route and its procedure above are unaffected.

## Canonical poster readers (AIR-816 D8a live switch)

Finds, the Film page, programme and Watchlist paint canonical `film_metadata.poster` at an open Film/Person marker; Admin and Monitor count the same field. This procedure is still the owner hydration and weekly-retry path: it writes Discovery/`discovery_admission` and the R2 negatives index, not the canonical field. Do not treat this live switch as a retirement of `discovery_admission.poster`, a move of negatives off R2, or permission to delete `epg/catalog-poster-weekly.json` or `epg/catalog-poster-negatives.json`. TTL, canonical negatives and the ADR 0240 outbox disposition each need their own owner decision. Any R2 delete needs a separate owner GO.
