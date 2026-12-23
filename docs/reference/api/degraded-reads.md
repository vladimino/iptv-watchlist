# Failed reads of the programme and the Watchlist

[ADR 0177](../../adr/0177-read-only-mirror-fallback-for-film-and-programme.md) is retired in full ([AIR-649 amendment](../../adr/0177-read-only-mirror-fallback-for-film-and-programme.md#amendment-2026-12-23-air-649-no-saved-copy-anywhere-the-record-is-retired)): no route answers from the R2 compatibility mirrors, no response carries `source: "mirror"` or `X-Data-Origin`, and there is no degraded-origin or expected-run write fence.

When D1 cannot answer `GET /api/programme` or `GET /api/watchlist`, the route returns its typed refusal: `503` (`published_epg_unavailable`, `storage_unavailable` with a `reason`, or a Discovery code) or `409` with `retry: true` for a moved fence or Watchlist generation. A write is decided only by its handler's own authoritative read and checks.

On the page a failed first load shows a plain message with «Попробуй ещё раз»; a failed background refresh keeps what is on screen, says it could not refresh and offers the retry. No reason code is shown and no control is locked.
