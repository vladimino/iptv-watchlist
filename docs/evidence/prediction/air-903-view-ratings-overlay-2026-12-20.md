# AIR-903: GET `/api/enrichment/view` remaining cost is `overlayFactView` of all `ratings_view`

> Historical sample. See [evidence registry](../README.md) for context. Not a production authorization.

Read-only. After Worker **1554** / `57996e75` (#1773 sealed-programme bound). No Worker write, no flag, no Stage flip. Access token kept.

## Probe (Europe/Madrid)

| GET | When | Result |
| --- | --- | --- |
| `/api/monitor/status` | 17:12:30 Madrid (16:12:30Z) | HTTP **200**, **423 ms** |
| `/api/enrichment/view` | 17:12:31 Madrid (16:12:31Z) | HTTP **200**, **24882 ms**, **4547** films (prediction 387, actualRating 3904, watched 3936). Real JSON, not stubs. ~1.8 MB |
| `/api/catalog/available` | 17:12:56 Madrid (16:12:56Z) | HTTP **200**, **1295 ms**, films 0 / total 0 (generation 544 discovery replay; not this GET) |

Live Worker 1554 / SHA `57996e75` (deploy `cbae6711`, 100%). Prior 1553 timed the view out at ~20 s with no HTTP.

## Mechanism

#1773 stopped the completed programme `catalogFilms` dump (7180). Overlay of sealed members + watchlist + current lids is the ~387 predictions (on-screen). The remaining body is `RatingsD1.overlayFactView`: 16 pages of `RATINGS_OVERLAY_PAGE=300` over every fact-bearing `ratings_view` row (`watched=1 OR rating_known=1 OR watchlist IS NOT NULL`) — **4547** aliases live.

Finds `GET /api/catalog/available` already bounds overlay to the candidate page (`readFindsPage` then PK `IN` of those catalog keys). It does not page `overlayFactView`.

## Verdict

Stop `overlayFactView` on `GET /api/enrichment/view`. Keep PK `IN` of the current on-screen set (sealed programme, published watchlist, current lids, verified movie TMDB holders of those lids). On-screen ratings and predictions stay real, not stubs. The footer still pages `overlayFactView` for collection totals. GET `/api/programme` stays the completed read.
