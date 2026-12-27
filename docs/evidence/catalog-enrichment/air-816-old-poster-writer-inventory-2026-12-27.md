# AIR-816: inventory of the old poster writer (27 December 2026)

Scope: the readers and writers left after the [live canonical poster switch](air-816-d8a-live-poster-switch-2026-12-21.md). Code at `main` `18758b48d`; production read with bounded D1 `SELECT`s and Worker logs only, on 27 December 2026 UTC. No write, no R2 read, no TMDB call, no run.

## Observed in production

- `catalog_poster_weekly` log at the 03:24 UTC firing: `idle` (delivered 0) on 21-26 December; on 27 December the weekly sweep `completed` with scanned 25, due 0, checked 0, hydrated 0, noPoster 0, delivered 0, `deliveryFailed: false`. Days before 21 December were not read.
- `discovery_admission`: 15 344 `current` rows, 15 319 with an `https` poster. The other 25 each have a trusted, non-conflicting TMDB claim on a Film without a canonical `https` poster. Such a Film paints `film_metadata.poster` only, so a poster the old writer stored for one of these 25 rows would not be shown.
- `event_authority`: `mode=d1`, generation 1, switched 2026-12-20T11:44:26Z.
- The log query for calls of `POST /api/enrichment/catalog/posters` timed out (HTTP 504). Whether the manual route was called is **unknown**.

## Writers

| Path | Runs | Writes | Disposition |
| --- | --- | --- | --- |
| Daily cron `24 3 * * *` and the owner's run-now ([ADR 0307](../../adr/0307-owner-run-now-of-background-processes.md)) -> `src/catalog-poster-weekly.js` | yes (logs above) | checkpoint `epg/catalog-poster-weekly.json`, poster Events, through the core below | removed |
| `POST /api/enrichment/catalog/posters` -> `catalogPosterRun` -> `DiscoveryAuthority.applyPosters` | route deployed; calls unknown | `discovery_admission.poster`, `epg/catalog-poster-negatives.json` | removed |
| R2 branch of the same core (`catalogPosterApply`, `catalogPosterObject` sources) | no: the built Worker always has `DiscoveryAuthority` and fails closed without it | none in production | removed with the route and its tests |
| `catalogPosterSeedNegative` at Discovery admission | on a new admission whose TMDB detail has no poster (not measured) | negatives index | removed |

## Readers

| Reader | Reads | Why it is still there |
| --- | --- | --- |
| The sweep and the route | negatives index, checkpoint | their own control state; removed |
| Footer source `posters` (`/api/enrichment/footer/status`), the Admin dashboard tile and background page, MCP status component `posters` | checkpoint | they reported this writer; removed with it |
| Events-owed census (`poster_outbox`) and the pinned file list of the Events switch operator | checkpoint outbox | Events domain tooling |
| Unproven programme, Finds and Watchlist slots; the Finds fallback to the Letterboxd metadata cache | stored poster | an unproven slot has no canonical Film to read. Their count was not measured |
| `film-tmdb-replace` preview | `discovery_admission.poster` | presentation of the stored record |
| Admin health, Monitor stream `catalog_posters`, MCP `posters` view | canonical `film_metadata.poster` | not readers of the old writer; the Monitor stream stays correct if the writer is retired |

No old reader of the Events outbox exists apart from the writer's own delivery and the census: on the `d1` marker the delivery publishes to D1.

## Outcome

[ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) listed the hydration and both R2 objects for retirement, but its amendment of 25 December kept the sweep and the manual route, so the inventory alone removed nothing. On 27 December 2026 the owner chose to retire the writer completely; the dispositions above are in code ([amendment](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md#amendment-2026-12-27-the-old-poster-writer-is-retired)). Both R2 objects are kept. Deployment and the live cron removal are not verified here.

The accepted loss: the sweep asked TMDB again 90 days after a "no poster" answer. Catalog Enrichment has no time-based recheck of a typed-absent poster; it refetches a Film only on a source change signal. For a Film with a proven identity the old recheck already changed nothing visible.

Read-only checks before the removal: `background_pause` holds no row, `projection_run` holds one finished `owner_run:posters` row (inert), `monitor_incident` holds no `catalog_posters` row.
