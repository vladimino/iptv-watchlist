# AIR-903: view GET remaining path is Finds page UNION current Watchlist lids

> Historical sample. See [evidence registry](../README.md) for context. Not a production authorization.

Independent review BLOCK on [#1780](https://github.com/vladimino/iptv-watchlist/pull/1780) HEAD `fff07e5e` (20 Dec 2026). Dump bound of `overlayFactView` / sealed programme members stays accepted. The BLOCK is the main-grid remaining path: watchlist cards read `enrichment.films` from `GET /api/enrichment/view` only; `GET /api/programme` does not overlay `viewItems`. Removing Watchlist from overlay dropped ratings with no remaining path. Tests that assigned a synthetic overlay into `renderCard` hid the hole.

## Fix (same PR)

Overlay `IN` = filtered `readFindsPage` (~16 catalog keys, current Finds filters, floor, `LIMIT`) UNION current Watchlist lids (indexed `SELECT lid FROM watchlist_member` when the Watchlist marker is `d1`; otherwise published `watchlist.json`) plus verified movie TMDB holders of those lids (AIR-697 alias copy). Not `ratings_view` dump, not ~768 sealed programme members. `started` / rewatch / minActual empty the Finds slice and still overlay current lids. GET writes nothing.

## Tests

`tests/watchlist-card-rating.mjs` renders the card from the live GET body (lid `1Vuo` / `tmdb_10750`) without a synthetic overlay hiding a missing remaining path. Bounded overlay tests cover page UNION lids, startedOnly lids-only, and no sealed programme extras.

## Production

No live probe in this note. Access token kept. No Worker write, no flag, no Stage flip.
